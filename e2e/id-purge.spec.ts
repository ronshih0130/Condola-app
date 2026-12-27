import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { expect, test } from "@playwright/test";
import { disposableDbUrl } from "../src/server/test-disposable-db";

const DATABASE_URL = disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE).href;

function db() {
  return new Client({ connectionString: DATABASE_URL });
}

async function withClient<T>(fn: (client: Client) => Promise<T>) {
  const client = db();
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function seedPhoto(client: Client, orgId: string, documentId: string) {
  const path = `${orgId}/qa-pr9-e2e/${documentId}/front`;
  await client.query(
    `INSERT INTO identity_document_photos (
       org_id, document_id, slot, storage_bucket, storage_path, mime_type, size_bytes, sha256
     ) VALUES ($1, $2, 'front', 'id-documents-private', $3, 'image/jpeg', 1, $4)`,
    [orgId, documentId, path, "e".repeat(64)],
  );
  await client.query(
    `INSERT INTO id_document_objects (bucket, path, mime_type, byte_size, sha256, ciphertext)
     VALUES ('id-documents-private', $1, 'image/jpeg', 1, $2, $3)`,
    [path, "f".repeat(64), Buffer.from([2])],
  );
  return path;
}

async function insertDoc(
  client: Client,
  input: { orgId: string; label: string; leaseId: string | null; uploadedDaysAgo: number },
) {
  const contact = await client.query<{ id: string }>(
    `INSERT INTO contacts (org_id, is_tenant, display_name) VALUES ($1, true, $2) RETURNING id::text`,
    [input.orgId, `QA-PR9 ${input.label}`],
  );
  const document = await client.query<{ id: string; delete_after: string }>(
    `INSERT INTO identity_documents (
       org_id, contact_id, lease_id, doc_type, number_masked, storage_path, encryption_key_ref
     ) VALUES (
       $1, $2, $3, 'passport', 'A******789', $4, 'env:ID_DOC_ENCRYPTION_KEY'
     )
     RETURNING id::text, delete_after::text`,
    [
      input.orgId,
      contact.rows[0].id,
      input.leaseId,
      `${input.orgId}/qa-pr9-e2e/${input.label}/${randomUUID()}/doc`,
    ],
  );
  const documentId = document.rows[0].id;
  let deleteAfter = document.rows[0].delete_after;
  if (input.uploadedDaysAgo > 0) {
    const aged = await client.query<{ delete_after: string }>(
      `UPDATE identity_documents
          SET accepted_upload_at = accepted_upload_at - make_interval(days => $2::int)
        WHERE id = $1
        RETURNING delete_after::text`,
      [documentId, input.uploadedDaysAgo],
    );
    deleteAfter = aged.rows[0].delete_after;
  }
  const path = await seedPhoto(client, input.orgId, documentId);
  return { contactId: contact.rows[0].id, documentId, path, leaseId: input.leaseId, deleteAfter };
}

async function insertEndedLease(client: Client, orgId: string, endOffset: number) {
  const lease = await client.query<{ id: string }>(
    `INSERT INTO leases (
       org_id, property_id, unit_id, target_unit_id, target_room_id, status, esign_status,
       start_date, end_date, currency, rent_amount_minor, deposit_amount_minor, created_by
     )
     SELECT org_id, property_id, unit_id, target_unit_id, target_room_id, 'ended', 'fully_signed',
            current_date - 400, current_date + $2::int, currency, rent_amount_minor, 0, created_by
       FROM leases
      WHERE org_id = $1
      LIMIT 1
     RETURNING id::text`,
    [orgId, endOffset],
  );
  return lease.rows[0].id;
}

async function readDoc(documentId: string, path: string) {
  return withClient(async (client) => {
    const row = await client.query<{ gone: boolean; storage_path: string; photos: string; objects: string; delete_after: string }>(
      `SELECT d.deleted_at IS NOT NULL AS gone, d.storage_path, d.delete_after::text,
              (SELECT count(*) FROM identity_document_photos p WHERE p.document_id = d.id)::text AS photos,
              (SELECT count(*) FROM id_document_objects o WHERE o.path = $2)::text AS objects
         FROM identity_documents d WHERE d.id = $1`,
      [documentId, path],
    );
    return row.rows[0];
  });
}

test("preview purge drops expired lease-end and upload-date QA-PR9 photos and keeps the current ones", async ({ request }) => {
  const seeded = await withClient(async (client) => {
    const org = await client.query<{ id: string }>(`SELECT id::text FROM organizations WHERE name = '松信住宅管理' LIMIT 1`);
    const orgId = org.rows[0].id;
    const expiredLease = await insertEndedLease(client, orgId, 200);
    const keptLease = await insertEndedLease(client, orgId, 40);
    const leaseExpired = await insertDoc(client, {
      orgId,
      label: "lease expired",
      leaseId: expiredLease,
      uploadedDaysAgo: 0,
    });
    const futureEnd = await client.query<{ due: string }>(
      `SELECT (current_date + 200 + id_document_keep_days())::text AS due`,
    );
    expect(leaseExpired.deleteAfter).toBe(futureEnd.rows[0].due);
    await client.query(`UPDATE leases SET end_date = current_date - 120 WHERE id = $1`, [expiredLease]);
    const moved = await client.query<{ delete_after: string; expected: string }>(
      `SELECT delete_after::text,
              (current_date - 120 + id_document_keep_days())::text AS expected
         FROM identity_documents WHERE id = $1`,
      [leaseExpired.documentId],
    );
    expect(moved.rows[0].delete_after).toBe(moved.rows[0].expected);

    const leaseKept = await insertDoc(client, {
      orgId,
      label: "lease kept",
      leaseId: keptLease,
      uploadedDaysAgo: 0,
    });
    const keptEnd = await client.query<{ due: string }>(
      `SELECT (current_date + 40 + id_document_keep_days())::text AS due`,
    );
    expect(leaseKept.deleteAfter).toBe(keptEnd.rows[0].due);

    const uploadExpired = await insertDoc(client, {
      orgId,
      label: "upload expired",
      leaseId: null,
      uploadedDaysAgo: 120,
    });
    const uploadKept = await insertDoc(client, {
      orgId,
      label: "upload kept",
      leaseId: null,
      uploadedDaysAgo: 0,
    });
    const uploadDue = await client.query<{ id: string; due: boolean; expected: string }>(
      `SELECT id::text,
              delete_after <= (now() AT TIME ZONE 'Asia/Taipei')::date AS due,
              ((accepted_upload_at AT TIME ZONE 'Asia/Taipei')::date + id_document_keep_days())::text AS expected
         FROM identity_documents
        WHERE id = ANY($1::uuid[])`,
      [[uploadExpired.documentId, uploadKept.documentId]],
    );
    const uploadById = new Map(uploadDue.rows.map((row) => [row.id, row]));
    expect(uploadById.get(uploadExpired.documentId)?.expected).toBe(uploadExpired.deleteAfter);
    expect(uploadById.get(uploadExpired.documentId)?.due).toBe(true);
    expect(uploadById.get(uploadKept.documentId)?.expected).toBe(uploadKept.deleteAfter);
    expect(uploadById.get(uploadKept.documentId)?.due).toBe(false);
    return { leaseExpired, leaseKept, uploadExpired, uploadKept, leases: [expiredLease, keptLease] };
  });

  const originalMode = await withClient(async (client) => (await client.query(`SELECT value FROM platform_settings WHERE key='ID_PURGE_ENABLED'`)).rows[0]?.value);
  try {
    await withClient((client) => client.query(`INSERT INTO platform_settings(key,value) VALUES ('ID_PURGE_ENABLED','"off"'::jsonb) ON CONFLICT(key) DO UPDATE SET value=excluded.value`));
    const disabled = await request.post("/api/cron/purge-id-documents", { headers: { "x-cron-secret": "demo-cron" } });
    expect(disabled.status()).toBe(200);
    expect(((await disabled.json()) as {removed?:number}).removed ?? 0).toBe(0);
    for (const item of [seeded.leaseExpired,seeded.uploadExpired]) {
      const held = await readDoc(item.documentId,item.path);
      expect({gone:held.gone,photos:held.photos,objects:held.objects}).toEqual({gone:false,photos:"1",objects:"1"});
    }
    await withClient((client) => client.query(`UPDATE platform_settings SET value='"on"'::jsonb WHERE key='ID_PURGE_ENABLED'`));
    const response = await request.post("/api/cron/purge-id-documents", {
      headers: { "x-cron-secret": "demo-cron" },
    });
    expect(response.status()).toBe(200);
    const body = (await response.json()) as { removed?: number };
    expect(body.removed ?? 0).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(body)).not.toContain(seeded.leaseExpired.documentId);

    for (const expired of [seeded.leaseExpired, seeded.uploadExpired]) {
      const gone = await readDoc(expired.documentId, expired.path);
      expect(gone.gone).toBe(true);
      expect(gone.storage_path.startsWith("purged/")).toBe(true);
      expect(gone.photos).toBe("0");
      expect(gone.objects).toBe("0");
    }
    for (const kept of [seeded.leaseKept, seeded.uploadKept]) {
      const stays = await readDoc(kept.documentId, kept.path);
      expect(stays.gone).toBe(false);
      expect(stays.photos).toBe("1");
      expect(stays.objects).toBe("1");
    }
  } finally {
    await withClient(async (client) => {
      if (originalMode === undefined) await client.query(`DELETE FROM platform_settings WHERE key='ID_PURGE_ENABLED'`);
      else await client.query(`UPDATE platform_settings SET value=$1::jsonb WHERE key='ID_PURGE_ENABLED'`, [JSON.stringify(originalMode)]);
      const contacts = [
        seeded.leaseExpired.contactId,
        seeded.leaseKept.contactId,
        seeded.uploadExpired.contactId,
        seeded.uploadKept.contactId,
      ];
      await client.query(`DELETE FROM contacts WHERE id = ANY($1::uuid[])`, [contacts]);
      await client.query(`DELETE FROM leases WHERE id = ANY($1::uuid[])`, [seeded.leases]);
    });
  }
});
