import { disposableDbUrl } from "./test-disposable-db";
import { cloneTestDatabase } from "./test-database-clone";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { encode as encodeJpeg } from "jpeg-js";
import { SAMPLE_JPEG_BASE64 } from "../lib/idv";
import { fullNoticeSha256, ID_NOTICE_PATH, ID_NOTICE_SHA256, resolveFirmContact, uploadPageSha256 } from "../lib/id-notice";
import { embedIdWatermarkMark, MAX_PHOTO_BYTES } from "../lib/jpeg-size";
import { FlowError, sqlStateForLog } from "./errors";
import { copySlotCiphertext, readCiphertext, writeUploadSlot } from "./id-bytes";
import { ENCRYPTION_KEY_REF, createIdNoticeAcceptance, decryptBytes, hashIdNumber } from "./id-crypto";
import { abandonIdUpload, acknowledgeIdUpload, attachSampleId, finalizeTenantId, issuePhotoUrls, loadFirmNoticeContact, openSignedPhoto, purgeDueIdDocuments, requireIdUploadAcknowledgement, reviewIdCheck, saveIdCheck, staffViewAuditReason, storeIdPhoto, submitTenantId } from "./id-docs";
import { query, svc, tx, withClient } from "./db";
import { identityCollectedFor } from "./id-sign-gate";
import { ORG_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import type { Session } from "./types";
import type { Client } from "pg";
import { asApiRole } from "./esign/line-source-guard.test";

const photo = () => ({ bytes: Buffer.from(SAMPLE_JPEG_BASE64, "base64"), mime: "image/jpeg" });

function markedPhoto() {
  const marked = embedIdWatermarkMark(Buffer.from(SAMPLE_JPEG_BASE64, "base64"));
  if (!marked) throw new Error("sample jpeg has no room for a watermark mark");
  return { mime: "image/jpeg", bytes: Buffer.from(marked) };
}

function session(userId: string, role: Session["role"], kind: Session["kind"] = "staff"): Session {
  return {
    userId,
    sessionId: "test",
    email: "test@songxin.demo",
    name: role === "manager" ? "黃志明" : "林雅婷",
    kind,
    role,
    orgId: ORG_ID,
    liveOrgId: ORG_ID,
    environment: "live",
    locale: "zh-TW",
    calendar: "gregorian",
    leaseId: null,
  };
}

async function renderAcceptance(actor: Session, leaseId: string, contactId: string) {
  const firm = await loadFirmNoticeContact(actor);
  return createIdNoticeAcceptance({ userId: actor.userId, orgId: actor.orgId, leaseId, contactId },
    { firmName: firm.name, firmContact: firm.contact, fullNoticeUrl: ID_NOTICE_PATH });
}

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;

test.before(async () => {
  clone = await cloneTestDatabase();
  // F02/F03, F06/F07, F09 and F25 run together. Replaying the October
  // migrations here would overwrite the current photo gate and purge clock.
  await resetAndSeed();
  await query(
    `INSERT INTO platform_settings (key, value) VALUES ('ID_PURGE_ENABLED', '"on"')
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
  );
});

test.after(async () => {
  if (!clone) return;
  try {
    await query("DELETE FROM platform_settings WHERE key = 'ID_PURGE_ENABLED'");
  } finally {
    await clone.cleanup();
  }
});

test("F02 ID upload requires a committed current acknowledgement for this tenant and lease", async () => {
  const tenant = session(USERS.tenant2, null, "tenant");
  const lease = await query<{ id: string }>(
    `SELECT l.id::text FROM leases l JOIN lease_parties lp ON lp.lease_id = l.id
       JOIN contacts c ON c.id = lp.contact_id
      WHERE lp.role = 'primary' AND c.user_id = $1 AND l.org_id = $2 LIMIT 1`,
    [tenant.userId, ORG_ID],
  );
  const leaseId = lease.rows[0].id;
  const input = { leaseId, slot: "front", ...markedPhoto() };
  const rejected = (error: unknown) => error instanceof FlowError && error.key === "errors.consentRequired";
  const slots = async () => Number((await query<{ n: string }>(
    `SELECT count(*)::text AS n FROM id_upload_slots WHERE lease_id = $1`, [leaseId],
  )).rows[0].n);
  const objects = async () => Number((await query<{ n: string }>(
    `SELECT count(*)::text AS n FROM id_document_objects`,
  )).rows[0].n);
  const before = await objects();
  await assert.rejects(() => storeIdPhoto(tenant, input), rejected, "F02 unacknowledged photo upload was accepted");
  assert.equal(await slots(), 0);
  assert.equal(await objects(), before);
  await assert.rejects(() => acknowledgeIdUpload(tenant, { leaseId, consent: false, noticeSha: ID_NOTICE_SHA256 }), rejected);
  await assert.rejects(
    () => acknowledgeIdUpload(tenant, { leaseId, consent: true, noticeSha: "0".repeat(64) }),
    (error: unknown) => error instanceof FlowError && error.key === "errors.idNoticeStale",
  );
  await assert.rejects(() => storeIdPhoto(tenant, input), rejected);
  // A mismatched user's persisted acknowledgement cannot satisfy the tenant's lookup.
  await svc(null, async (client) => {
    await client.query(
      `INSERT INTO id_upload_acknowledgements (user_id, lease_id, notice_sha256) VALUES ($1,$2,$3), ($4,$2,$5)`,
      [USERS.tenant, leaseId, ID_NOTICE_SHA256, tenant.userId, "0".repeat(64)],
    );
  });
  try {
    // Even a persisted acknowledgement of an obsolete notice is insufficient.
    await assert.rejects(() => storeIdPhoto(tenant, input), rejected);
    await abandonIdUpload(tenant, leaseId);
    // Now only the other user's current acknowledgement remains.
    await assert.rejects(() => storeIdPhoto(tenant, input), rejected);
    assert.equal(await slots(), 0);
    assert.equal(await objects(), before);
    await acknowledgeIdUpload(tenant, { leaseId, consent: true, noticeSha: ID_NOTICE_SHA256 });
    await storeIdPhoto(tenant, input);
    assert.equal(await slots(), 1);
    assert.equal(await objects(), before);
  } finally {
    await abandonIdUpload(tenant, leaseId);
    await abandonIdUpload(session(USERS.tenant, null, "tenant"), leaseId);
  }
  assert.equal(await slots(), 0);
});

test("MGT-199-AC1b photos off: every upload and send entry is refused and keeps nothing; the flag OFF, collect and malformed settings change nothing", async () => {
  const tenant = session(USERS.tenant2, null, "tenant");
  const leaseId = (await query<{ id: string }>(
    `SELECT l.id::text FROM leases l JOIN lease_parties lp ON lp.lease_id = l.id JOIN contacts c ON c.id = lp.contact_id
      WHERE lp.role = 'primary' AND c.user_id = $1 AND l.org_id = $2 LIMIT 1`, [tenant.userId, ORG_ID])).rows[0].id;
  const flags = (await query<{ value: unknown }>("SELECT value FROM platform_settings WHERE key = 'id_sign_gate_v2'")).rows[0].value;
  const org = (await query<{ feature_flags: unknown; settings: unknown }>("SELECT feature_flags, settings FROM organizations WHERE id = $1", [ORG_ID])).rows[0];
  const set = async (on: boolean, settings: Record<string, unknown>) => {
    await query("UPDATE platform_settings SET value = $1::jsonb WHERE key = 'id_sign_gate_v2'", [JSON.stringify({ enabled: on, allowed_org_ids: [ORG_ID] })]);
    await query(`UPDATE organizations SET feature_flags = feature_flags || jsonb_build_object('id_sign_gate_v2', $2::boolean),
      settings = (settings - 'collect_id' - 'require_id_before_sign') || $3::jsonb WHERE id = $1`, [ORG_ID, on, JSON.stringify(settings)]);
  };
  const stored = async () => (await query(`SELECT (SELECT count(*) FROM id_upload_slots) AS slots, (SELECT count(*) FROM id_upload_acknowledgements) AS acks,
    (SELECT count(*) FROM id_document_objects) AS objects, (SELECT count(*) FROM identity_documents) AS documents, (SELECT count(*) FROM identity_document_photos) AS photos`)).rows[0];
  const photo = markedPhoto(), refused = (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden";
  const acknowledge = () => acknowledgeIdUpload(tenant, { leaseId, consent: true, noticeSha: ID_NOTICE_SHA256 });
  const send = { leaseId, docType: "passport", number: "X1234567", consent: true, noticeSha: "", fullTextSha: "", uploadTextSha: "", noticeBinding: "" };
  try {
    await set(true, { collect_id: true });
    await acknowledge();
    const before = await stored();
    for (const settings of [{ collect_id: false }, { collect_id: false, require_id_before_sign: true }]) {
      await set(true, settings);
      for (const entry of [acknowledge, () => requireIdUploadAcknowledgement(tenant, leaseId), () => storeIdPhoto(tenant, { leaseId, slot: "front", ...photo }),
        () => submitTenantId(tenant, { ...send, photos: { front: photo, selfie: photo } })]) await assert.rejects(entry, refused);
      assert.deepEqual(await stored(), before);
    }
    // The last step is refused too, and it clears what was staged while photos were still on.
    await set(true, { collect_id: true }); await storeIdPhoto(tenant, { leaseId, slot: "front", ...photo });
    await set(true, { collect_id: false });
    await assert.rejects(() => finalizeTenantId(tenant, send), refused);
    const after = await stored();
    assert.deepEqual([after.documents, after.photos], [before.documents, before.photos]);
    assert.equal((await query("SELECT 1 FROM id_upload_slots WHERE lease_id = $1", [leaseId])).rowCount, 0);
    for (const [on, settings] of [[false, { collect_id: false }], [true, {}], [true, { collect_id: true, require_id_before_sign: true }], [true, { collect_id: "false" }]] as const) {
      await set(on, settings);
      await acknowledge(); await storeIdPhoto(tenant, { leaseId, slot: "front", ...photo });
      await abandonIdUpload(tenant, leaseId);
    }
  } finally {
    await abandonIdUpload(tenant, leaseId);
    await query("UPDATE platform_settings SET value = $1::jsonb WHERE key = 'id_sign_gate_v2'", [JSON.stringify(flags)]);
    await query("UPDATE organizations SET feature_flags = $2::jsonb, settings = $3::jsonb WHERE id = $1", [ORG_ID, JSON.stringify(org.feature_flags), JSON.stringify(org.settings)]);
  }
});

test("MGT-199-AC1b the photo setting can't be read: every upload and send entry asks to try again and keeps nothing; the page still shows; it is logged without personal data", async t => {
  const tenant = session(USERS.tenant2, null, "tenant");
  const leaseId = (await query<{ id: string }>(
    `SELECT l.id::text FROM leases l JOIN lease_parties lp ON lp.lease_id = l.id JOIN contacts c ON c.id = lp.contact_id
      WHERE lp.role = 'primary' AND c.user_id = $1 AND l.org_id = $2 LIMIT 1`, [tenant.userId, ORG_ID])).rows[0].id;
  const columns = (await query<{ names: string }>(`SELECT string_agg(quote_ident(attname), ',') AS names FROM pg_attribute
    WHERE attrelid = 'public.organizations'::regclass AND attnum > 0 AND NOT attisdropped AND attname <> 'settings'`)).rows[0].names;
  /** Only the column that holds the setting becomes unreadable for the app; everything else stays. */
  const readable = async (on: boolean) => {
    await query("REVOKE SELECT ON public.organizations FROM service_role");
    await query(`GRANT SELECT ${on ? "" : `(${columns})`} ON public.organizations TO service_role`);
  };
  const stored = async () => (await query(`SELECT (SELECT count(*) FROM id_upload_slots) AS slots, (SELECT json_agg(a ORDER BY a.user_id, a.lease_id) FROM id_upload_acknowledgements a) AS acks,
    (SELECT count(*) FROM id_document_objects) AS objects, (SELECT count(*) FROM identity_documents) AS documents, (SELECT count(*) FROM identity_document_photos) AS photos`)).rows[0];
  const photo = markedPhoto(), again = (error: unknown) => error instanceof FlowError && error.key === "errors.generic";
  const acknowledge = () => acknowledgeIdUpload(tenant, { leaseId, consent: true, noticeSha: ID_NOTICE_SHA256 });
  const send = { leaseId, docType: "passport", number: "X1234567", consent: true, noticeSha: "", fullTextSha: "", uploadTextSha: "", noticeBinding: "" };
  try {
    await acknowledge();
    const before = await stored();
    await readable(false);
    const lines: string[] = [];
    for (const method of ["error", "warn", "log"] as const) t.mock.method(console, method, (...args: unknown[]) => { lines.push(JSON.stringify(args)); });
    for (const entry of [acknowledge, () => requireIdUploadAcknowledgement(tenant, leaseId), () => storeIdPhoto(tenant, { leaseId, slot: "front", ...photo }),
      () => submitTenantId(tenant, { ...send, photos: { front: photo, selfie: photo } })]) await assert.rejects(entry, again);
    assert.deepEqual(await stored(), before);
    // The last step also clears the unfinished upload, as after any failure there. Nothing is saved.
    await assert.rejects(() => finalizeTenantId(tenant, send), again);
    assert.deepEqual(await stored(), { ...before, acks: null });
    assert.equal(await identityCollectedFor(tenant), true, "showing the page keeps its answer");
    t.mock.restoreAll();
    assert.equal(lines.filter(line => line.includes("id-collection.read")).length, 6, "one line for each read");
    assert.doesNotMatch(lines.join("\n"), new RegExp([tenant.userId, ORG_ID, leaseId, tenant.email, send.number].filter(Boolean).join("|")));
    await readable(true);
    await acknowledge(); await storeIdPhoto(tenant, { leaseId, slot: "front", ...photo });
  } finally {
    await readable(true);
    await abandonIdUpload(tenant, leaseId);
  }
});

test("F02 acknowledgement is lease-specific and expires after 24 hours", async () => {
  const tenant = session(USERS.tenant2, null, "tenant");
  const source = await query<{ id: string; contact_id: string }>(
    `SELECT l.id::text, c.id::text AS contact_id FROM leases l
       JOIN lease_parties lp ON lp.lease_id = l.id AND lp.role = 'primary'
       JOIN contacts c ON c.id = lp.contact_id
      WHERE c.user_id = $1 AND l.org_id = $2 LIMIT 1`,
    [tenant.userId, ORG_ID],
  );
  const leaseA = source.rows[0].id;
  const created = await query<{ id: string }>(
    `INSERT INTO leases (org_id, property_id, unit_id, target_unit_id, target_room_id, status,
       start_date, end_date, currency, rent_amount_minor, deposit_amount_minor, created_by)
     SELECT org_id, property_id, unit_id, target_unit_id, target_room_id, 'draft',
            current_date + 10000, current_date + 10300, currency, rent_amount_minor, 0, $2
       FROM leases WHERE id = $1 RETURNING id::text`,
    [leaseA, USERS.admin],
  );
  const leaseB = created.rows[0].id;
  const rejected = (error: unknown) => error instanceof FlowError && error.key === "errors.consentRequired";
  try {
    await query(`INSERT INTO lease_parties (org_id, lease_id, contact_id, role) VALUES ($1,$2,$3,'primary')`,
      [ORG_ID, leaseB, source.rows[0].contact_id]);
    await acknowledgeIdUpload(tenant, { leaseId: leaseA, consent: true, noticeSha: ID_NOTICE_SHA256 });
    await assert.rejects(() => storeIdPhoto(tenant, { leaseId: leaseB, slot: "front", ...markedPhoto() }), rejected);
    await svc(null, async (client) => {
      const expired = await client.query(`UPDATE id_upload_acknowledgements SET acknowledged_at = clock_timestamp() - interval '25 hours'
        WHERE user_id = $1 AND lease_id = $2`, [tenant.userId, leaseA]);
      assert.equal(expired.rowCount, 1);
    });
    await assert.rejects(() => storeIdPhoto(tenant, { leaseId: leaseA, slot: "front", ...markedPhoto() }), rejected);
  } finally {
    await abandonIdUpload(tenant, leaseA);
    await query(`DELETE FROM leases WHERE id = $1`, [leaseB]);
  }
});

async function assertPhotoAuditBeforeDisclosure(onReturn: () => void = () => {}) {
  const manager = session(USERS.manager, "manager");
  const document = await query<{ id: string }>(
    `SELECT d.id::text FROM identity_documents d JOIN contacts c ON c.id = d.contact_id
      WHERE c.user_id = $1 AND d.org_id = $2 AND d.deleted_at IS NULL LIMIT 1`,
    [USERS.tenant, ORG_ID],
  );
  const id = document.rows[0].id;
  const count = async (event: string) => Number((await query<{ n: string }>(
    `SELECT count(*)::text AS n FROM audit_log WHERE row_id = $1 AND event_type = $2`, [id, event],
  )).rows[0].n);
  const accessCount = async (purpose: string) => Number((await query<{ n: string }>(
    `SELECT count(*)::text AS n FROM identity_document_access_log WHERE document_id = $1 AND purpose = $2`, [id, purpose],
  )).rows[0].n);
  const accessViewBefore = await accessCount("staff_view");
  const accessDownloadBefore = await accessCount("download");
  const viewBefore = await count("id_document_view");
  const issued = await issuePhotoUrls(manager, id);
  onReturn();
  assert.equal(await count("id_document_view"), viewBefore + 1);
  assert.equal(await accessCount("staff_view"), accessViewBefore + 1);
  const token = new URL(issued.shots[0].url, "http://127.0.0.1").searchParams.get("token")!;
  const downloadBefore = await count("id_document_download");
  const photo = await openSignedPhoto(manager, token);
  onReturn();
  assert.ok(photo.bytes.length > 0);
  assert.equal(await count("id_document_download"), downloadBefore + 1);
  assert.equal(await accessCount("download"), accessDownloadBefore + 1);

  // Spec-Change: docs/id-photo-legal-audit.md F03 — svc wraps the database error;
  // the same SQLSTATEs must still prove that the service-role write is denied.
  await assert.rejects(
    () => svc(manager.userId, (client) => client.query(`UPDATE audit_log SET reason = 'changed' WHERE row_id = $1 AND event_type = 'id_document_view'`, [id])),
    (error: unknown) => ["55000", "42501"].includes(sqlStateForLog(error) ?? ""),
  );

  // The audit statement must abort both inserts if the audit_log write fails.
  await query(`CREATE FUNCTION public.test_id_photo_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'F03 injected audit failure'; END $$`);
  await query(`CREATE TRIGGER test_id_photo_audit_failure BEFORE INSERT ON audit_log FOR EACH ROW
    WHEN (NEW.event_type IN ('id_document_view', 'id_document_download'))
    EXECUTE FUNCTION public.test_id_photo_audit_failure()`);
  try {
    await assert.rejects(() => issuePhotoUrls(manager, id), /F03 injected audit failure/);
    await assert.rejects(() => openSignedPhoto(manager, token), /F03 injected audit failure/);
    onReturn();
    assert.equal(await count("id_document_view"), viewBefore + 1);
    assert.equal(await count("id_document_download"), downloadBefore + 1);
    assert.equal(await accessCount("staff_view"), accessViewBefore + 1);
    assert.equal(await accessCount("download"), accessDownloadBefore + 1);
  } finally {
    await query("DROP TRIGGER test_id_photo_audit_failure ON audit_log");
    await query("DROP FUNCTION public.test_id_photo_audit_failure()");
  }
}

test("F03 photo authorization and delivery commit one audit event and fail closed on audit failure", async () => {
  await assertPhotoAuditBeforeDisclosure();
});

test("F03 Worker dropped waitUntil cannot defer photo audit or disclose on failure", async (t) => {
  const key = Symbol.for("__cloudflare-context__");
  const previous = Object.getOwnPropertyDescriptor(globalThis, key);
  const waitUntil = t.mock.fn(() => {});
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: { ctx: { waitUntil } } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, key, previous);
    else delete (globalThis as Record<symbol, unknown>)[key];
  });
  await assertPhotoAuditBeforeDisclosure(() => {
    assert.equal(waitUntil.mock.callCount(), 0, "photo audit must commit before returning to the Worker");
  });
});

test("identity photos stay private, masked, audited, and are purged only after the clock", async () => {
  const zhang = await query<{ id: string; number_masked: string; number_hash: string; is_sample: boolean }>(
    `SELECT d.id::text, d.number_masked, d.number_hash, d.is_sample
       FROM identity_documents d
       JOIN contacts c ON c.id = d.contact_id
      WHERE c.user_id = $1 AND d.org_id = $2 AND d.deleted_at IS NULL`,
    [USERS.tenant, ORG_ID],
  );
  assert.equal(zhang.rows.length, 1);
  assert.equal(zhang.rows[0].number_masked, "A******001");
  assert.equal(zhang.rows[0].is_sample, true);
  assert.equal(zhang.rows[0].number_hash, hashIdNumber("A000000001", ORG_ID));
  assert.equal(zhang.rows[0].number_masked.includes("000000001"), false);

  const visible = async (userId: string) => {
    const rows = await tx(userId, (client) => client.query(`SELECT id FROM identity_documents`));
    return rows.rows.length;
  };
  assert.ok((await visible(USERS.admin)) >= 1);
  assert.ok((await visible(USERS.manager)) >= 1);
  assert.equal(await visible(USERS.accountant), 0);
  assert.equal(await visible(USERS.maintenance), 0);
  assert.equal(await visible(USERS.owner), 0);
  const tenantSeesOwn = await tx(USERS.tenant, (client) => client.query(`SELECT number_masked FROM identity_documents`));
  assert.equal(tenantSeesOwn.rows.length, 1);
  const photosHidden = await tx(USERS.accountant, (client) => client.query(`SELECT id FROM identity_document_photos`));
  assert.equal(photosHidden.rows.length, 0);
  await assert.rejects(
    () => tx(USERS.admin, (client) => client.query(`SELECT path FROM id_document_objects`)),
    (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden",
  );
  const objectsStored = await svc(null, (client) => client.query<{ n: string }>(`SELECT count(*)::text AS n FROM id_document_objects`));
  assert.ok(Number(objectsStored.rows[0].n) >= 3);

  const party = await query<{ contact_id: string; lease_id: string; org_id: string }>(
    `SELECT c.id::text AS contact_id, l.id::text AS lease_id, l.org_id::text
       FROM contacts c
       JOIN lease_parties lp ON lp.contact_id = c.id AND lp.role = 'primary'
       JOIN leases l ON l.id = lp.lease_id
      WHERE c.user_id = $1 AND l.org_id = $2`,
    [USERS.tenant2, ORG_ID],
  );
  const wang = party.rows[0];
  assert.ok(wang);
  await assert.rejects(
    () =>
      tx(USERS.tenant2, (client) =>
        client.query(
          `INSERT INTO identity_documents (
             org_id, contact_id, lease_id, doc_type, number_masked, number_hash,
             storage_path, encryption_key_ref, review_status, reviewed_by, reviewed_at, is_sample, created_by
           ) VALUES ($1,$2,$3,'tw_national_id','A******789','hash',$4,'env:test','checked',$5,now(),false,$5)`,
          [wang.org_id, wang.contact_id, wang.lease_id, `${wang.org_id}/blocked/front`, USERS.tenant2],
        ),
      ),
    (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden",
  );

  await assert.rejects(
    () =>
      query(
        `INSERT INTO identity_documents (
           org_id, contact_id, doc_type, number_masked, storage_path, encryption_key_ref, created_by
         ) VALUES ($1,$2,'tw_national_id','A123456789',$3,'env:test',$4)`,
        [ORG_ID, wang.contact_id, `${ORG_ID}/plain/front`, USERS.admin],
      ),
    (error: unknown) => error instanceof Error && /masked/i.test(error.message),
  );
  await assert.rejects(
    () =>
      query(
        `INSERT INTO identity_documents (
           org_id, contact_id, doc_type, number_masked, storage_path, encryption_key_ref, created_by
         ) VALUES ($1,$2,'passport','AB***CD7',$3,'env:test',$4)`,
        [ORG_ID, wang.contact_id, `${ORG_ID}/wide/front`, USERS.admin],
      ),
    (error: unknown) => error instanceof Error && /masked/i.test(error.message),
  );
  await assert.rejects(
    () =>
      query(
        `INSERT INTO identity_documents (
           org_id, contact_id, doc_type, number_masked, storage_path, encryption_key_ref, created_by
         ) VALUES ($1,$2,'passport','A**1234',$3,'env:test',$4)`,
        [ORG_ID, wang.contact_id, `${ORG_ID}/tail/front`, USERS.admin],
      ),
    (error: unknown) => error instanceof Error && /masked/i.test(error.message),
  );

  await assert.rejects(
    () =>
      query(
        `INSERT INTO export_jobs (org_id, requested_by, include_identity_documents) VALUES ($1,$2,true)`,
        [ORG_ID, USERS.admin],
      ),
    (error: unknown) => error instanceof Error && /include_identity_documents|identity/i.test(error.message),
  );

  const issued = await issuePhotoUrls(session(USERS.manager, "manager"), zhang.rows[0].id);
  const reason = staffViewAuditReason("張雅文");
  assert.equal(reason, "查看租客 張雅文 的身分證件照片");
  assert.equal(issued.logged, reason);
  assert.equal(issued.shots.length, 3);
  // F09 keeps the document reference. Resolve the subject without storing PII on the receipt.
  const audit = await query<{ reason: string | null; new_row: unknown; linked: boolean }>(
    `SELECT a.reason, a.new_row,
            a.actor_user_id = $2 AND a.org_id = $3 AND EXISTS (
              SELECT 1 FROM identity_documents d JOIN contacts c ON c.id = d.contact_id AND c.org_id = d.org_id
               WHERE d.org_id = a.org_id AND d.id::text = a.row_id AND c.user_id = $4
            ) AS linked
       FROM audit_log a WHERE a.event_type = 'id_document_view' AND a.row_id = $1`,
    [zhang.rows[0].id, USERS.manager, ORG_ID, USERS.tenant],
  );
  assert.ok(audit.rows.length >= 1);
  assert.ok(audit.rows.every((row) => row.reason === null && row.new_row === null));
  assert.ok(audit.rows.some((row) => row.linked));
  await issuePhotoUrls(session(USERS.tenant, null, "tenant"), zhang.rows[0].id);
  await assert.rejects(
    () => issuePhotoUrls(session(USERS.tenant2, null, "tenant"), zhang.rows[0].id),
    (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden",
  );
  const access = await query<{ purpose: string }>(
    `SELECT purpose FROM identity_document_access_log WHERE document_id = $1`,
    [zhang.rows[0].id],
  );
  assert.ok(access.rows.some((row) => row.purpose === "staff_view"));

  const documentId = await svc(USERS.admin, (client) =>
    saveIdCheck(client, {
      orgId: wang.org_id,
      contactId: wang.contact_id,
      leaseId: wang.lease_id,
      createdBy: USERS.tenant2,
      docType: "tw_national_id",
      number: "A123456789",
      photos: [
        { slot: "front", ...photo() },
        { slot: "back", ...photo() },
        { slot: "selfie", ...photo() },
      ],
    }),
  );
  const manager = session(USERS.manager, "manager");
  await reviewIdCheck(manager, documentId, "returned", "反光看不清");
  const tenant = { ...session(USERS.tenant2, "manager"), kind: "tenant" as const, name: "王小美" };
  await acknowledgeIdUpload(tenant, { leaseId: wang.lease_id, consent: true, noticeSha: ID_NOTICE_SHA256 });
  const acceptance = await renderAcceptance(tenant, wang.lease_id, wang.contact_id);
  const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");
  await assert.rejects(
    () =>
      submitTenantId(
        tenant,
        {
          leaseId: wang.lease_id,
          ...acceptance,
          docType: "tw_national_id",
          number: "A123456789",
          consent: true,
          photos: {
            front: { mime: "image/jpeg", bytes: gif },
            back: { mime: "image/jpeg", bytes: gif },
            selfie: { mime: "image/jpeg", bytes: gif },
          },
        },
      ),
    (error: unknown) => error instanceof FlowError && error.key === "errors.idPhotoType",
  );
  await assert.rejects(
    () =>
      finalizeTenantId(tenant, {
        leaseId: wang.lease_id,
        ...acceptance,
        docType: "tw_national_id",
        number: "A123456789",
        consent: true,
      }),
    (error: unknown) => error instanceof FlowError && error.key === "errors.idPhoto",
  );
  const stillReturned = await query<{ review_status: string }>(
    `SELECT review_status::text FROM identity_documents WHERE id = $1`,
    [documentId],
  );
  assert.equal(stillReturned.rows[0]?.review_status, "returned");
  const marked = markedPhoto();
  await acknowledgeIdUpload(tenant, { leaseId: wang.lease_id, consent: true, noticeSha: ID_NOTICE_SHA256 });
  for (const slot of ["front", "back", "selfie"] as const) {
    await storeIdPhoto(tenant, { leaseId: wang.lease_id, slot, ...marked });
  }
  await finalizeTenantId(tenant, {
    leaseId: wang.lease_id,
    ...acceptance,
    docType: "tw_national_id",
    number: "A123456789",
    consent: true,
  });
  await finalizeTenantId(tenant, {
    leaseId: wang.lease_id,
    ...acceptance,
    docType: "tw_national_id",
    number: "A123456789",
    consent: true,
  });
  const liveDocs = await query<{ n: string }>(
    `SELECT count(*)::text AS n FROM identity_documents WHERE lease_id = $1 AND deleted_at IS NULL`,
    [wang.lease_id],
  );
  assert.equal(liveDocs.rows[0]?.n, "1");
  const staged = await query<{ n: string }>(`SELECT count(*)::text AS n FROM id_upload_slots WHERE lease_id = $1`, [wang.lease_id]);
  assert.equal(staged.rows[0]?.n, "0");
  const storedObjects = await query<{ n: string }>(
    `SELECT count(*)::text AS n FROM id_document_objects WHERE path LIKE $1`,
    [`%/${documentId}/%`],
  );
  assert.equal(storedObjects.rows[0]?.n, "3");
  const submitted = await query<{ table_name: string; row_id: string }>(
    `SELECT table_name, row_id::text
       FROM audit_log
      WHERE event_type = 'id_document_submitted' AND row_id = $1`,
    [documentId],
  );
  assert.equal(submitted.rows[0]?.table_name, "identity_documents");
  assert.equal(submitted.rows[0]?.row_id, documentId);
  const submitLog = await query(
    `SELECT purpose FROM identity_document_access_log WHERE document_id = $1 AND purpose = 'submit'`,
    [documentId],
  );
  assert.equal(submitLog.rows.length, 1);
  const opened = await issuePhotoUrls(manager, documentId);
  const token = new URL(opened.shots[0].url, "http://127.0.0.1").searchParams.get("token");
  assert.ok(token);
  await openSignedPhoto(manager, token);
  const downloaded = await query<{ table_name: string }>(
    `SELECT table_name FROM audit_log WHERE event_type = 'id_document_download' AND row_id = $1`,
    [documentId],
  );
  assert.equal(downloaded.rows[0]?.table_name, "identity_documents");
  const downloadLog = await query(
    `SELECT purpose FROM identity_document_access_log WHERE document_id = $1 AND purpose = 'download'`,
    [documentId],
  );
  assert.equal(downloadLog.rows.length, 1);
  await reviewIdCheck(manager, documentId, "checked");

  const firm = await query<{
    name: string;
    contact_phone: string | null;
    contact_email: string | null;
    billing_phone: string | null;
    billing_email: string | null;
  }>(
    `SELECT o.name,
            o.contact_phone,
            o.contact_email::text AS contact_email,
            p.phone_e164 AS billing_phone,
            p.email::text AS billing_email
       FROM organizations o
       LEFT JOIN org_members m ON m.org_id = o.id AND m.is_billing_owner AND m.status = 'active'
       LEFT JOIN profiles p ON p.id = m.user_id
      WHERE o.id = $1`,
    [ORG_ID],
  );
  const noticeVars = {
    firmName: firm.rows[0].name,
    firmContact: resolveFirmContact({
      orgPhone: firm.rows[0].contact_phone,
      orgEmail: firm.rows[0].contact_email,
      billingPhone: firm.rows[0].billing_phone,
      billingEmail: firm.rows[0].billing_email,
    }),
    fullNoticeUrl: ID_NOTICE_PATH,
  };
  const stored = await query<{
    number_masked: string;
    review_status: string;
    consent_notice_sha256: string | null;
    consent_full_text_sha256: string | null;
    consent_upload_text_sha256: string | null;
    consent_notice_sha: string | null;
    consented_at: string | null;
  }>(
    `SELECT number_masked, review_status::text, consent_notice_sha256, consent_full_text_sha256,
            consent_upload_text_sha256, consent_notice_sha, consented_at::text
       FROM identity_documents WHERE id = $1`,
    [documentId],
  );
  assert.equal(stored.rows[0].number_masked, "A******789");
  assert.equal(stored.rows[0].review_status, "checked");
  assert.equal(stored.rows[0].consent_notice_sha256, ID_NOTICE_SHA256);
  assert.equal(stored.rows[0].consent_notice_sha, ID_NOTICE_SHA256);
  assert.match(stored.rows[0].consented_at ?? "", /^\d{4}-\d{2}-\d{2}/);
  assert.equal(stored.rows[0].consent_full_text_sha256, fullNoticeSha256(noticeVars));
  assert.equal(stored.rows[0].consent_upload_text_sha256, uploadPageSha256(noticeVars));
  const leaked = await query(
    `SELECT id FROM identity_documents WHERE number_masked = 'A123456789' OR number_hash = 'A123456789'`,
  );
  assert.equal(leaked.rows.length, 0);
  const notices = await query<{ event_type: string; payload: string; body: string | null; status: string; provider: string }>(
    `SELECT n.event_type, n.payload::text, m.body, d.status, d.provider
       FROM notifications n
       LEFT JOIN deliveries d ON d.notification_id = n.id
       LEFT JOIN messages m ON m.body IN (
         '管理公司已核對您的證件。',
         '管理公司請您重新上傳證件。原因：反光看不清'
       ) AND m.org_id = n.org_id
      WHERE n.lease_id = $1 AND n.event_type IN ('id_document_checked', 'id_document_returned')
      ORDER BY n.created_at`,
    [wang.lease_id],
  );
  const events = new Set(notices.rows.map((row) => row.event_type));
  assert.ok(events.has("id_document_returned"));
  assert.ok(events.has("id_document_checked"));
  assert.ok(notices.rows.every((row) => row.status === "skipped" && row.provider === null));
  const deliveryErrors = await query<{ error: string | null; sent_at: Date | null }>(
    `SELECT d.error, d.sent_at
       FROM deliveries d
       JOIN notifications n ON n.id = d.notification_id
      WHERE n.lease_id = $1 AND n.event_type IN ('id_document_checked', 'id_document_returned')`,
    [wang.lease_id],
  );
  assert.ok(deliveryErrors.rows.every((row) => row.error === "line_not_connected" && row.sent_at === null));
  assert.ok(notices.rows.every((row) => !row.payload.includes("A123456789")));
  const bodies = await query<{ body: string; inbound_channel: string }>(
    `SELECT body, inbound_channel::text FROM messages WHERE org_id = $1 AND body LIKE '管理公司%' ORDER BY created_at`,
    [ORG_ID],
  );
  assert.ok(bodies.rows.some((row) => row.body === "管理公司請您重新上傳證件。原因：反光看不清" && row.inbound_channel === "in_app"));
  assert.ok(bodies.rows.some((row) => row.body === "管理公司已核對您的證件。" && row.inbound_channel === "in_app"));

  const contactId = randomUUID();
  await query(
    `INSERT INTO contacts (id, org_id, is_tenant, display_name) VALUES ($1,$2,true,'無人租約')`,
    [contactId, ORG_ID],
  );
  const orphanId = await svc(USERS.admin, (client) =>
    saveIdCheck(client, {
      orgId: ORG_ID,
      contactId,
      leaseId: null,
      createdBy: USERS.admin,
      docType: "passport",
      number: "AB12CD7",
      photos: [
        { slot: "front", ...photo() },
        { slot: "selfie", ...photo() },
      ],
    }),
  );
  const seven = await query<{ number_masked: string; delete_after: string }>(
    `SELECT number_masked, delete_after::text FROM identity_documents WHERE id = $1`,
    [orphanId],
  );
  assert.equal(seven.rows[0].number_masked, "A****D7");
  const expectedOrphan = await query<{ due: string }>(
    `SELECT ((d.created_at AT TIME ZONE 'Asia/Taipei')::date + id_document_keep_days())::text AS due
       FROM identity_documents d
      WHERE d.id = $1`,
    [orphanId],
  );
  assert.equal(seven.rows[0].delete_after, expectedOrphan.rows[0].due);
  // F06: simulate an old document with a freshly accepted photo revision.
  // Recompute the deadline without aging the current accepted upload.
  const revisedOrphan = await query<{ delete_after: string }>(
    `UPDATE identity_documents
        SET created_at = now() - interval '400 days', accepted_upload_at = accepted_upload_at
      WHERE id = $1
      RETURNING delete_after::text`,
    [orphanId],
  );
  assert.equal(revisedOrphan.rows[0].delete_after, expectedOrphan.rows[0].due);
  await query(
    `UPDATE leases
        SET deposit_settled_at = now() - interval '400 days',
            start_date = current_date - 20,
            end_date = current_date - 10,
            terminated_on = NULL
      WHERE id = $1`,
    [wang.lease_id],
  );
  const recent = await query<{ delete_after: string }>(
    `SELECT delete_after::text FROM identity_documents WHERE id = $1`,
    [documentId],
  );
  const expectedRecent = await query<{ due: string }>(
    `SELECT (current_date - 10 + id_document_keep_days())::text AS due`,
  );
  assert.equal(recent.rows[0].delete_after, expectedRecent.rows[0].due);
  assert.equal(await purgeDueIdDocuments(), 0);
  const stillThere = await query<{ deleted_at: Date | null }>(
    `SELECT deleted_at FROM identity_documents WHERE id = $1 OR id = $2`,
    [documentId, orphanId],
  );
  assert.ok(stillThere.rows.every((row) => row.deleted_at === null));

  await query(
    `UPDATE leases
        SET status = 'ended',
            start_date = current_date - 800,
            end_date = current_date - 400,
            terminated_on = current_date - 400,
            deposit_settled_at = NULL
      WHERE id = $1`,
    [wang.lease_id],
  );
  const due = await query<{ delete_after: string }>(
    `SELECT delete_after::text FROM identity_documents WHERE id = $1`,
    [documentId],
  );
  const expectedDue = await query<{ due: string }>(
    `SELECT (current_date - 400 + id_document_keep_days())::text AS due`,
  );
  assert.equal(due.rows[0].delete_after, expectedDue.rows[0].due);
  // F07: an ended, signed lease cannot lose its last origin on a new revision.
  await assert.rejects(
    query("UPDATE leases SET end_date = NULL, terminated_on = NULL WHERE id = $1", [wang.lease_id]),
    { code: "23514" },
  );
  const unchanged = await query<{ due: string }>(
    "SELECT delete_after::text AS due FROM identity_documents WHERE id = $1", [documentId],
  );
  assert.equal(unchanged.rows[0].due, expectedDue.rows[0].due);
  const removed = await purgeDueIdDocuments();
  assert.ok(removed >= 1);
  const purged = await query<{ deleted_at: Date | null; storage_path: string }>(
    `SELECT deleted_at, storage_path FROM identity_documents WHERE id = $1`,
    [documentId],
  );
  assert.ok(purged.rows[0].deleted_at);
  assert.match(purged.rows[0].storage_path, /^purged\//);
  const shredded = await query(`SELECT path FROM id_document_objects WHERE path LIKE $1`, [`%/${documentId}/%`]);
  assert.equal(shredded.rows.length, 0);
  const orphan = await query<{ deleted_at: Date | null }>(
    `SELECT deleted_at FROM identity_documents WHERE id = $1`,
    [orphanId],
  );
  assert.equal(orphan.rows[0].deleted_at, null);

  // The B-002 deadline for the linked document requires a formed lease.
  const linked = await query<{ id: string }>(
    `INSERT INTO leases (
       org_id, property_id, unit_id, target_unit_id, target_room_id, status, signed_at,
       start_date, end_date, currency, rent_amount_minor, deposit_amount_minor, created_by
     )
     SELECT org_id, property_id, unit_id, target_unit_id, target_room_id, 'ended', now() - interval '40 days',
            current_date - 40, current_date - 10, currency, rent_amount_minor, 0, $2
       FROM leases WHERE id = $1
     RETURNING id::text`,
    [wang.lease_id, USERS.admin],
  );
  await query(
    `INSERT INTO lease_parties (org_id, lease_id, contact_id, role) VALUES ($1,$2,$3,'primary')`,
    [ORG_ID, linked.rows[0].id, contactId],
  );
  const linkedDoc = await query<{ lease_id: string; delete_after: string }>(
    `SELECT lease_id::text, delete_after::text FROM identity_documents WHERE id = $1`,
    [orphanId],
  );
  const expectedLinked = await query<{ due: string }>(
    `SELECT (current_date - 10 + id_document_keep_days())::text AS due`,
  );
  assert.equal(linkedDoc.rows[0].lease_id, linked.rows[0].id);
  assert.equal(linkedDoc.rows[0].delete_after, expectedLinked.rows[0].due);
  assert.equal(await purgeDueIdDocuments(), 0);
  const stillKept = await query<{ deleted_at: Date | null }>(
    `SELECT deleted_at FROM identity_documents WHERE id = $1`,
    [orphanId],
  );
  assert.equal(stillKept.rows[0].deleted_at, null);
});

test("ciphertext is removed with the photo, the document, and the lease", async () => {
  const contactId = randomUUID();
  await query(`INSERT INTO contacts (id, org_id, is_tenant, display_name) VALUES ($1,$2,true,'級聯')`, [contactId, ORG_ID]);
  const documentId = await svc(USERS.admin, (client) =>
    saveIdCheck(client, {
      orgId: ORG_ID,
      contactId,
      leaseId: null,
      createdBy: USERS.admin,
      docType: "passport",
      number: "AB12CD78",
      photos: [
        { slot: "front", ...photo() },
        { slot: "selfie", ...photo() },
      ],
    }),
  );
  const paths = await query<{ path: string }>(
    `SELECT storage_path AS path FROM identity_document_photos WHERE document_id = $1 ORDER BY slot`,
    [documentId],
  );
  assert.equal(paths.rows.length, 2);
  await query(`DELETE FROM identity_document_photos WHERE document_id = $1 AND slot = 'selfie'`, [documentId]);
  const afterPhoto = await query(`SELECT path FROM id_document_objects WHERE path = $1`, [paths.rows.find((row) => row.path.endsWith("/selfie"))?.path]);
  assert.equal(afterPhoto.rows.length, 0);
  const frontLeft = await query(`SELECT path FROM id_document_objects WHERE path = $1`, [paths.rows.find((row) => row.path.endsWith("/front"))?.path]);
  assert.equal(frontLeft.rows.length, 1);
  await query(
    `INSERT INTO identity_document_access_log (org_id, document_id, accessed_by, purpose)
     VALUES ($1, $2, $3, 'download')`,
    [ORG_ID, documentId, USERS.manager],
  );
  await assert.rejects(
    () => query(`DELETE FROM identity_document_access_log WHERE document_id = $1`, [documentId]),
    /append-only/,
  );
  await query(`DELETE FROM identity_documents WHERE id = $1`, [documentId]);
  const logsAfterDoc = await query(`SELECT id FROM identity_document_access_log WHERE document_id = $1`, [documentId]);
  assert.equal(logsAfterDoc.rows.length, 0);
  const afterDoc = await query(`SELECT path FROM id_document_objects WHERE path LIKE $1`, [`%/${documentId}/%`]);
  assert.equal(afterDoc.rows.length, 0);

  const lease = await query<{ id: string }>(
    `INSERT INTO leases (
       org_id, property_id, unit_id, target_unit_id, target_room_id, status,
       start_date, end_date, currency, rent_amount_minor, deposit_amount_minor, created_by
     )
     SELECT org_id, property_id, unit_id, target_unit_id, target_room_id, 'ended',
            current_date - 2000, current_date - 1900, currency, rent_amount_minor, 0, $2
       FROM leases WHERE org_id = $1
      LIMIT 1
     RETURNING id::text`,
    [ORG_ID, USERS.admin],
  );
  const leasedContact = randomUUID();
  await query(`INSERT INTO contacts (id, org_id, is_tenant, display_name) VALUES ($1,$2,true,'級聯租約')`, [leasedContact, ORG_ID]);
  await query(`INSERT INTO lease_parties (org_id, lease_id, contact_id, role) VALUES ($1,$2,$3,'primary')`, [
    ORG_ID,
    lease.rows[0].id,
    leasedContact,
  ]);
  const leasedDoc = await svc(USERS.admin, (client) =>
    saveIdCheck(client, {
      orgId: ORG_ID,
      contactId: leasedContact,
      leaseId: lease.rows[0].id,
      createdBy: USERS.admin,
      docType: "passport",
      number: "CD12EF78",
      photos: [
        { slot: "front", ...photo() },
        { slot: "selfie", ...photo() },
      ],
    }),
  );
  await query(
    `INSERT INTO identity_document_access_log (org_id, document_id, accessed_by, purpose)
     VALUES ($1, $2, $3, 'download')`,
    [ORG_ID, leasedDoc, USERS.manager],
  );
  await query(`DELETE FROM leases WHERE id = $1`, [lease.rows[0].id]);
  const afterLease = await query(`SELECT id FROM identity_documents WHERE id = $1`, [leasedDoc]);
  assert.equal(afterLease.rows.length, 0);
  const logsAfterLease = await query(`SELECT id FROM identity_document_access_log WHERE document_id = $1`, [leasedDoc]);
  assert.equal(logsAfterLease.rows.length, 0);
  const leasedObjects = await query(`SELECT path FROM id_document_objects WHERE path LIKE $1`, [`%/${leasedDoc}/%`]);
  assert.equal(leasedObjects.rows.length, 0);
});

test("one statement can erase several identity documents, and a live access log stays append-only", async () => {
  const liveContact = randomUUID();
  await query(`INSERT INTO contacts (id, org_id, is_tenant, display_name) VALUES ($1,$2,true,'仍在日誌')`, [liveContact, ORG_ID]);
  const liveId = await svc(USERS.admin, (client) =>
    saveIdCheck(client, {
      orgId: ORG_ID,
      contactId: liveContact,
      leaseId: null,
      createdBy: USERS.admin,
      docType: "passport",
      number: "UV12WX78",
      photos: [
        { slot: "front", ...photo() },
        { slot: "selfie", ...photo() },
      ],
    }),
  );
  await query(
    `INSERT INTO identity_document_access_log (org_id, document_id, accessed_by, purpose) VALUES ($1,$2,$3,'download')`,
    [ORG_ID, liveId, USERS.manager],
  );
  await assert.rejects(
    () => query(`DELETE FROM identity_document_access_log WHERE document_id = $1`, [liveId]),
    /append-only/,
  );
  await withClient(async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SAVEPOINT spoof_guc");
      await client.query(`SELECT set_config('app.allow_id_access_log_delete', $1, true)`, [liveId]);
      await assert.rejects(
        () => client.query(`DELETE FROM identity_document_access_log WHERE document_id = $1`, [liveId]),
        /append-only/,
      );
      await client.query("ROLLBACK TO SAVEPOINT spoof_guc");
      await client.query("SAVEPOINT spoof_role");
      await asApiRole(client, "service_role");
      await client.query(`SELECT set_config('app.allow_id_access_log_delete', $1, true)`, [liveId]);
      await assert.rejects(
        () => client.query(`DELETE FROM identity_document_access_log WHERE document_id = $1`, [liveId]),
        /append-only/,
      );
      await client.query("ROLLBACK TO SAVEPOINT spoof_role");
      const still = await client.query(`SELECT id FROM identity_document_access_log WHERE document_id = $1`, [liveId]);
      assert.equal(still.rows.length, 1);
    } finally {
      await client.query("ROLLBACK");
    }
  });
  const liveLog = await query(`SELECT id FROM identity_document_access_log WHERE document_id = $1`, [liveId]);
  assert.equal(liveLog.rows.length, 1);

  const make = async (number: string) => {
    const contactId = randomUUID();
    await query(`INSERT INTO contacts (id, org_id, is_tenant, display_name) VALUES ($1,$2,true,'批次')`, [contactId, ORG_ID]);
    const documentId = await svc(USERS.admin, (client) =>
      saveIdCheck(client, {
        orgId: ORG_ID,
        contactId,
        leaseId: null,
        createdBy: USERS.admin,
        docType: "passport",
        number,
        photos: [
          { slot: "front", ...photo() },
          { slot: "selfie", ...photo() },
        ],
      }),
    );
    await query(
      `INSERT INTO identity_document_access_log (org_id, document_id, accessed_by, purpose) VALUES ($1,$2,$3,'download')`,
      [ORG_ID, documentId, USERS.manager],
    );
    return documentId;
  };
  const batchA = await make("AA11BB22");
  const batchB = await make("CC33DD44");
  await query(`DELETE FROM identity_documents WHERE id IN ($1, $2)`, [batchA, batchB]);
  const batchLeft = await query(`SELECT id FROM identity_documents WHERE id IN ($1, $2)`, [batchA, batchB]);
  assert.equal(batchLeft.rows.length, 0);
  const batchLogs = await query(`SELECT id FROM identity_document_access_log WHERE document_id IN ($1, $2)`, [batchA, batchB]);
  assert.equal(batchLogs.rows.length, 0);

  const lease = await query<{ id: string }>(
    `INSERT INTO leases (
       org_id, property_id, unit_id, target_unit_id, target_room_id, status,
       start_date, end_date, currency, rent_amount_minor, deposit_amount_minor, created_by
     )
     SELECT org_id, property_id, unit_id, target_unit_id, target_room_id, 'ended',
            current_date - 3000, current_date - 2900, currency, rent_amount_minor, 0, $2
       FROM leases WHERE org_id = $1
      LIMIT 1
     RETURNING id::text`,
    [ORG_ID, USERS.admin],
  );
  const first = randomUUID();
  const second = randomUUID();
  await query(
    `INSERT INTO contacts (id, org_id, is_tenant, display_name) VALUES ($1,$3,true,'租約甲'), ($2,$3,true,'租約乙')`,
    [first, second, ORG_ID],
  );
  await query(
    `INSERT INTO lease_parties (org_id, lease_id, contact_id, role) VALUES ($1,$2,$3,'primary'), ($1,$2,$4,'co_tenant')`,
    [ORG_ID, lease.rows[0].id, first, second],
  );
  const saveOnLease = (contactId: string, number: string) =>
    svc(USERS.admin, (client) =>
      saveIdCheck(client, {
        orgId: ORG_ID,
        contactId,
        leaseId: lease.rows[0].id,
        createdBy: USERS.admin,
        docType: "passport",
        number,
        photos: [
          { slot: "front", ...photo() },
          { slot: "selfie", ...photo() },
        ],
      }),
    );
  const docA = await saveOnLease(first, "MN12OP78");
  const docB = await saveOnLease(second, "QR12ST78");
  await query(
    `INSERT INTO identity_document_access_log (org_id, document_id, accessed_by, purpose)
     VALUES ($1,$2,$4,'download'), ($1,$3,$4,'submit')`,
    [ORG_ID, docA, docB, USERS.manager],
  );
  await query(`DELETE FROM leases WHERE id = $1`, [lease.rows[0].id]);
  const docs = await query(`SELECT id FROM identity_documents WHERE id IN ($1, $2)`, [docA, docB]);
  assert.equal(docs.rows.length, 0);
  const logs = await query(`SELECT id FROM identity_document_access_log WHERE document_id IN ($1, $2)`, [docA, docB]);
  assert.equal(logs.rows.length, 0);
  const objects = await query(`SELECT path FROM id_document_objects WHERE path LIKE $1 OR path LIKE $2`, [`%/${docA}/%`, `%/${docB}/%`]);
  assert.equal(objects.rows.length, 0);
  const liveStill = await query(`SELECT id FROM identity_document_access_log WHERE document_id = $1`, [liveId]);
  assert.equal(liveStill.rows.length, 1);
});

test("a document with no move-out date becomes due from the upload date", async () => {
  const contactId = randomUUID();
  await query(`INSERT INTO contacts (id, org_id, is_tenant, display_name) VALUES ($1,$2,true,'無到期')`, [contactId, ORG_ID]);
  const documentId = await svc(USERS.admin, (client) =>
    saveIdCheck(client, {
      orgId: ORG_ID,
      contactId,
      leaseId: null,
      createdBy: USERS.admin,
      docType: "passport",
      number: "ZZ98YY76",
      photos: [
        { slot: "front", ...photo() },
        { slot: "selfie", ...photo() },
      ],
    }),
  );
  await query(`UPDATE identity_documents SET created_at = now() - interval '400 days', accepted_upload_at = now() - interval '400 days' WHERE id = $1`, [documentId]);
  await query(`UPDATE identity_documents SET lease_id = NULL WHERE id = $1`, [documentId]);
  const due = await query<{ delete_after: string; expected: string }>(
    `SELECT d.delete_after::text,
            ((d.created_at AT TIME ZONE 'Asia/Taipei')::date + id_document_keep_days())::text AS expected
       FROM identity_documents d
      WHERE d.id = $1`,
    [documentId],
  );
  assert.equal(due.rows[0].delete_after, due.rows[0].expected);
  assert.ok(due.rows[0].delete_after < new Date().toISOString().slice(0, 10));
  const removed = await purgeDueIdDocuments();
  assert.ok(removed >= 1);
  const gone = await query<{ deleted_at: Date | null }>(`SELECT deleted_at FROM identity_documents WHERE id = $1`, [documentId]);
  assert.ok(gone.rows[0].deleted_at);
  const objects = await query(`SELECT path FROM id_document_objects WHERE path LIKE $1`, [`%/${documentId}/%`]);
  assert.equal(objects.rows.length, 0);
  const purgeLog = await query<{ accessed_by: string | null }>(
    `SELECT accessed_by::text FROM identity_document_access_log
      WHERE document_id = $1 AND purpose = 'retention_purge'`,
    [documentId],
  );
  assert.equal(purgeLog.rows.length, 1);
  assert.equal(purgeLog.rows[0].accessed_by, null);
  const purgeAudit = await query<{ actor_user_id: string | null; actor_role: string; event_type: string }>(
    `SELECT actor_user_id::text, actor_role, event_type
       FROM audit_log
      WHERE row_id = $1 AND event_type = 'id_document_purged'`,
    [documentId],
  );
  assert.equal(purgeAudit.rows.length, 1);
  assert.equal(purgeAudit.rows[0].actor_user_id, null);
  assert.equal(purgeAudit.rows[0].actor_role, "system");
  assert.equal(purgeAudit.rows[0].event_type, "id_document_purged");
});

test("clearing a formed lease end date is refused, a later end date is kept, and duplicate live rows collapse to the newest", async () => {
  const base = await query<{ id: string }>(
    `INSERT INTO leases (
       org_id, property_id, unit_id, target_unit_id, target_room_id, status,signed_at,
       start_date, end_date, currency, rent_amount_minor, deposit_amount_minor, created_by
     )
     SELECT org_id, property_id, unit_id, target_unit_id, target_room_id, 'active', now(),
            current_date + 5000, current_date + 5030, currency, rent_amount_minor, 0, $2
       FROM leases WHERE org_id = $1
      LIMIT 1
     RETURNING id::text`,
    [ORG_ID, USERS.admin],
  );
  const contactId = randomUUID();
  await query(`INSERT INTO contacts (id, org_id, is_tenant, display_name) VALUES ($1,$2,true,'改期')`, [contactId, ORG_ID]);
  await query(`INSERT INTO lease_parties (org_id, lease_id, contact_id, role) VALUES ($1,$2,$3,'primary')`, [
    ORG_ID,
    base.rows[0].id,
    contactId,
  ]);
  const documentId = await svc(USERS.admin, (client) =>
    saveIdCheck(client, {
      orgId: ORG_ID,
      contactId,
      leaseId: base.rows[0].id,
      createdBy: USERS.admin,
      docType: "passport",
      number: "LM12NO78",
      photos: [
        { slot: "front", ...photo() },
        { slot: "selfie", ...photo() },
      ],
    }),
  );
  const scheduled = await query<{ delete_after: string }>(
    `SELECT delete_after::text FROM identity_documents WHERE id = $1`,
    [documentId],
  );
  const plusYear = await query<{ due: string }>(`SELECT (current_date + 5030 + id_document_keep_days())::text AS due`);
  assert.equal(scheduled.rows[0].delete_after, plusYear.rows[0].due);
  await svc(USERS.admin, async (client) => {
    await asApiRole(client, "service_role");
    await client.query("SAVEPOINT unresolved");
    await assert.rejects(client.query(`UPDATE leases SET end_date = NULL, terminated_on = NULL WHERE id = $1`, [base.rows[0].id]), { code: "23514" });
    await client.query("ROLLBACK TO SAVEPOINT unresolved");
  });
  const stillOpen = await query<{ delete_after: string }>(
    `SELECT delete_after::text FROM identity_documents WHERE id = $1`,
    [documentId],
  );
  assert.equal(stillOpen.rows[0].delete_after, plusYear.rows[0].due);
  await query(`UPDATE leases SET end_date = current_date + 5020 WHERE id = $1`, [base.rows[0].id]);
  const moved = await query<{ delete_after: string; expected: string }>(
    `SELECT d.delete_after::text,
            (current_date + 5020 + id_document_keep_days())::text AS expected
       FROM identity_documents d
      WHERE d.id = $1`,
    [documentId],
  );
  assert.equal(moved.rows[0].delete_after, moved.rows[0].expected);

  const masked = await query<{ long: string; short: string }>(
    `SELECT id_number_stored_mask('A123456789') AS long, id_number_stored_mask('AB12CD7') AS short`,
  );
  assert.equal(masked.rows[0].long, "A******789");
  assert.equal(masked.rows[0].short, "A****D7");

  await withClient(async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("DROP INDEX identity_documents_current_idx");
      const older = randomUUID();
      const newer = randomUUID();
      await client.query(
        `INSERT INTO identity_documents (
           id, org_id, contact_id, doc_type, number_masked, storage_path, encryption_key_ref, created_by, created_at
         ) VALUES
           ($1,$2,$3,'passport','A***CD7',$4,'env:ID_DOC_ENCRYPTION_KEY',$5, now() - interval '2 days'),
           ($6,$2,$3,'passport','A***CD7',$7,'env:ID_DOC_ENCRYPTION_KEY',$5, now())`,
        [older, ORG_ID, contactId, `${ORG_ID}/${older}/front`, USERS.admin, newer, `${ORG_ID}/${newer}/front`],
      );
      const removed = await client.query<{ n: number }>(`SELECT dedupe_live_identity_documents() AS n`);
      assert.ok(Number(removed.rows[0].n) >= 1);
      const live = await client.query<{ id: string }>(
        `SELECT id::text FROM identity_documents
          WHERE contact_id = $1 AND lease_id IS NULL AND deleted_at IS NULL`,
        [contactId],
      );
      assert.deepEqual(live.rows.map((row) => row.id), [newer]);
    } finally {
      await client.query("ROLLBACK");
    }
  });
});

function noisyJpeg(width: number, height: number) {
  const data = new Uint8Array(width * height * 4);
  let state = 0x12345678;
  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
  for (let index = 0; index < data.length; index += 4) {
    const sample = next();
    data[index] = sample & 255;
    data[index + 1] = (sample >>> 8) & 255;
    data[index + 2] = (sample >>> 16) & 255;
    data[index + 3] = 255;
  }
  return Buffer.from(encodeJpeg({ data, width, height }, 90).data);
}

test("photos larger than a 64KiB Bind round-trip through the chunked bytea path", async () => {
  const medium = noisyJpeg(480, 360);
  const large = noisyJpeg(720, 540);
  assert.ok(medium.length > 64 * 1024);
  assert.ok(large.length > 64 * 1024);
  assert.ok(large.length <= MAX_PHOTO_BYTES);
  const contactId = randomUUID();
  await query(`INSERT INTO contacts (id, org_id, is_tenant, display_name) VALUES ($1,$2,true,'大圖')`, [contactId, ORG_ID]);
  const documentId = await svc(USERS.admin, (client) =>
    saveIdCheck(client, {
      orgId: ORG_ID,
      contactId,
      leaseId: null,
      createdBy: USERS.admin,
      docType: "passport",
      number: "PQ12RS78",
      photos: [
        { slot: "front", mime: "image/jpeg", bytes: large },
        { slot: "selfie", mime: "image/jpeg", bytes: medium },
      ],
    }),
  );
  const stored = await query<{ slot: string; plain: number; cipher: number }>(
    `SELECT p.slot, p.size_bytes::int AS plain, octet_length(o.ciphertext)::int AS cipher
       FROM identity_document_photos p
       JOIN id_document_objects o ON o.bucket = p.storage_bucket AND o.path = p.storage_path
      WHERE p.document_id = $1`,
    [documentId],
  );
  const front = stored.rows.find((row) => row.slot === "front");
  const selfie = stored.rows.find((row) => row.slot === "selfie");
  assert.ok(front && selfie);
  assert.ok(front.cipher > 64 * 1024);
  assert.ok(selfie.cipher > 64 * 1024);
  assert.equal(front.plain, large.length);
  const issued = await issuePhotoUrls(session(USERS.manager, "manager"), documentId);
  for (const [slot, plain] of [
    ["front", large],
    ["selfie", medium],
  ] as const) {
    const shot = issued.shots.find((item) => item.slot === slot);
    assert.ok(shot);
    const token = new URL(shot.url, "http://127.0.0.1").searchParams.get("token");
    assert.ok(token);
    const opened = await openSignedPhoto(session(USERS.manager, "manager"), token);
    assert.equal(opened.bytes[0], 0xff);
    assert.equal(opened.bytes[1], 0xd8);
    assert.equal(opened.mime, "image/jpeg");
    assert.equal(opened.bytes.equals(plain), false);
    const path = `${ORG_ID}/${documentId}/${slot}`;
    const original = await svc(USERS.admin, (client) => readCiphertext(client, "id-documents-private", path));
    assert.ok(original);
    const unmarked = await decryptBytes(original, { orgId: ORG_ID, documentId, slot }, ENCRYPTION_KEY_REF);
    assert.equal(unmarked.equals(plain), true);
    const watermark = await svc(USERS.admin, (client) => readCiphertext(client, "id-documents-private", `${path}.wm`, "watermark"));
    assert.ok(watermark);
    const burned = await decryptBytes(watermark, { orgId: ORG_ID, documentId, slot: `${slot}#wm` }, ENCRYPTION_KEY_REF);
    assert.equal(burned.equals(opened.bytes), true);
    assert.equal(burned.equals(plain), false);
    assert.ok(opened.timing.total >= opened.timing.db);
    assert.ok(opened.timing.decrypt >= 0);
    assert.ok(opened.timing.watermark >= 0);
    console.log("photo-timing", slot, opened.timing);
  }
});

test("a soft-deleted document is purged while a future live document stays", async () => {
  const liveContact = randomUUID();
  const deadContact = randomUUID();
  await query(`INSERT INTO contacts (id, org_id, is_tenant, display_name) VALUES ($1,$2,true,'仍在'), ($3,$2,true,'已取代')`, [
    liveContact,
    ORG_ID,
    deadContact,
  ]);
  const save = (contactId: string, number: string) =>
    svc(USERS.admin, (client) =>
      saveIdCheck(client, {
        orgId: ORG_ID,
        contactId,
        leaseId: null,
        createdBy: USERS.admin,
        docType: "passport",
        number,
        photos: [
          { slot: "front", ...photo() },
          { slot: "selfie", ...photo() },
        ],
      }),
    );
  const liveId = await save(liveContact, "EE44FF22");
  const deadId = await save(deadContact, "GG55HH33");
  const before = await query<{ n: string; due: string }>(
    `SELECT (SELECT count(*) FROM identity_document_photos p WHERE p.document_id = d.id)::text AS n,
            d.delete_after::text AS due
       FROM identity_documents d WHERE d.id = $1`,
    [deadId],
  );
  assert.equal(before.rows[0].n, "2");
  assert.ok(before.rows[0].due > new Date().toISOString().slice(0, 10));
  await query(`UPDATE identity_documents SET deleted_at = now() WHERE id = $1`, [deadId]);
  const removed = await purgeDueIdDocuments();
  assert.ok(removed >= 1);
  const dead = await query<{ storage_path: string; photos: string; objects: string }>(
    `SELECT d.storage_path,
            (SELECT count(*) FROM identity_document_photos p WHERE p.document_id = d.id)::text AS photos,
            (SELECT count(*) FROM id_document_objects o WHERE o.path LIKE $2)::text AS objects
       FROM identity_documents d WHERE d.id = $1`,
    [deadId, `%/${deadId}/%`],
  );
  assert.match(dead.rows[0].storage_path, /^purged\//);
  assert.equal(dead.rows[0].photos, "0");
  assert.equal(dead.rows[0].objects, "0");
  const live = await query<{ deleted_at: Date | null; photos: string }>(
    `SELECT d.deleted_at, (SELECT count(*) FROM identity_document_photos p WHERE p.document_id = d.id)::text AS photos
       FROM identity_documents d WHERE d.id = $1`,
    [liveId],
  );
  assert.equal(live.rows[0].deleted_at, null);
  assert.equal(live.rows[0].photos, "2");
});

test("deleting one document does not open another document's access log", async () => {
  const make = async (number: string) => {
    const contactId = randomUUID();
    await query(`INSERT INTO contacts (id, org_id, is_tenant, display_name) VALUES ($1,$2,true,'日誌')`, [contactId, ORG_ID]);
    const documentId = await svc(USERS.admin, (client) =>
      saveIdCheck(client, {
        orgId: ORG_ID,
        contactId,
        leaseId: null,
        createdBy: USERS.admin,
        docType: "passport",
        number,
        photos: [
          { slot: "front", ...photo() },
          { slot: "selfie", ...photo() },
        ],
      }),
    );
    await query(
      `INSERT INTO identity_document_access_log (org_id, document_id, accessed_by, purpose) VALUES ($1,$2,$3,'download')`,
      [ORG_ID, documentId, USERS.manager],
    );
    return documentId;
  };
  const docA = await make("JJ66KK44");
  const docB = await make("LL77MM55");
  await withClient(async (client) => {
    await client.query("BEGIN");
    try {
      await client.query(`DELETE FROM identity_documents WHERE id = $1`, [docA]);
      const gone = await client.query(`SELECT id FROM identity_document_access_log WHERE document_id = $1`, [docA]);
      assert.equal(gone.rows.length, 0);
      await client.query("SAVEPOINT log_delete");
      await assert.rejects(
        () => client.query(`DELETE FROM identity_document_access_log WHERE document_id = $1`, [docB]),
        /append-only/,
      );
      await client.query("ROLLBACK TO SAVEPOINT log_delete");
      const kept = await client.query(`SELECT id FROM identity_document_access_log WHERE document_id = $1`, [docB]);
      assert.equal(kept.rows.length, 1);
    } finally {
      await client.query("ROLLBACK");
    }
  });
});

test("an activated or signed lease keeps 90 days after move-out, and a draft or cancelled lease uses the upload window", async () => {
  const makeLease = async (status: string, esign: string, start: number, end: number, signed: boolean) => {
    const row = await query<{ id: string }>(
      `INSERT INTO leases (
         org_id, property_id, unit_id, target_unit_id, target_room_id, status, esign_status,
         start_date, end_date, currency, rent_amount_minor, deposit_amount_minor, created_by, signed_at
       )
       SELECT org_id, property_id, unit_id, target_unit_id, target_room_id,
              $3::lease_status, $4::esign_status,
              current_date + $5::int, current_date + $6::int, currency, rent_amount_minor, 0, $2,
              CASE WHEN $7::bool THEN now() ELSE NULL END
         FROM leases
        WHERE org_id = $1
          AND target_room_id IS NOT NULL
          AND target_room_id NOT IN (
            SELECT open_lease.target_room_id
              FROM leases open_lease
             WHERE open_lease.status IN ('pending_signature', 'active')
               AND open_lease.end_date IS NULL
               AND open_lease.target_room_id IS NOT NULL
          )
        LIMIT 1
       RETURNING id::text`,
      [ORG_ID, USERS.admin, status, esign, start, end, signed],
    );
    return row.rows[0].id;
  };
  const save = async (leaseId: string, number: string) => {
    const contactId = randomUUID();
    await query(`INSERT INTO contacts (id, org_id, is_tenant, display_name) VALUES ($1,$2,true,'期限')`, [contactId, ORG_ID]);
    await query(`INSERT INTO lease_parties (org_id, lease_id, contact_id, role) VALUES ($1,$2,$3,'primary')`, [
      ORG_ID,
      leaseId,
      contactId,
    ]);
    return svc(USERS.admin, (client) =>
      saveIdCheck(client, {
        orgId: ORG_ID,
        contactId,
        leaseId,
        createdBy: USERS.admin,
        docType: "passport",
        number,
        photos: [
          { slot: "front", ...photo() },
          { slot: "selfie", ...photo() },
        ],
      }),
    );
  };
  const dueOn = async (documentId: string) => {
    const row = await query<{ delete_after: string }>(
      `SELECT delete_after::text FROM identity_documents WHERE id = $1`,
      [documentId],
    );
    return row.rows[0].delete_after;
  };
  const moveOut = async (offset: number) => {
    const row = await query<{ due: string }>(
      `SELECT (current_date + $1::int + id_document_keep_days())::text AS due`,
      [offset],
    );
    return row.rows[0].due;
  };
  const assertUploadWindow = async (documentId: string, plannedEnd: number) => {
    const row = await query<{ delete_after: string; expected: string }>(
      `SELECT d.delete_after::text,
              ((d.created_at AT TIME ZONE 'Asia/Taipei')::date + id_document_keep_days())::text AS expected
         FROM identity_documents d
        WHERE d.id = $1`,
      [documentId],
    );
    assert.equal(row.rows[0].delete_after, row.rows[0].expected);
    assert.notEqual(row.rows[0].delete_after, await moveOut(plannedEnd));
  };

  const activeId = await makeLease("active", "fully_signed", 400, 430, true);
  const activeDoc = await save(activeId, "AC12TI78");
  assert.equal(await dueOn(activeDoc), await moveOut(430));
  await query(`UPDATE leases SET status = 'terminated', terminated_on = current_date + 410 WHERE id = $1`, [activeId]);
  assert.equal(await dueOn(activeDoc), await moveOut(410));

  const signedId = await makeLease("pending_signature", "fully_signed", 500, 530, true);
  const signedDoc = await save(signedId, "SI12GN78");
  assert.equal(await dueOn(signedDoc), await moveOut(530));

  const draftId = await makeLease("draft", "not_sent", 600, 630, false);
  const draftDoc = await save(draftId, "DR12AF78");
  await assertUploadWindow(draftDoc, 630);

  const cancelledId = await makeLease("cancelled", "voided", 700, 730, true);
  const cancelledDoc = await save(cancelledId, "CA12NC78");
  await assertUploadWindow(cancelledDoc, 730);

  const voidedId = await makeLease("pending_signature", "voided", 800, 830, false);
  const voidedDoc = await save(voidedId, "VO12ID78");
  await assertUploadWindow(voidedDoc, 830);

  const waitingId = await makeLease("pending_signature", "not_sent", 900, 930, false);
  const waitingDoc = await save(waitingId, "PE12ND78");
  await assertUploadWindow(waitingDoc, 930);

  await query(
    `UPDATE leases SET status = 'active', esign_status = 'fully_signed', signed_at = now() WHERE id = $1`,
    [draftId],
  );
  assert.equal(await dueOn(draftDoc), await moveOut(630));
  await query(`UPDATE leases SET status = 'cancelled', esign_status = 'voided' WHERE id = $1`, [draftId]);
  await assertUploadWindow(draftDoc, 630);
});

test("a sample id cannot be attached to another firm's lease", async () => {
  const lease = await query<{ id: string }>(`SELECT id::text FROM leases WHERE org_id = $1 LIMIT 1`, [ORG_ID]);
  await assert.rejects(
    () => attachSampleId(USERS.coastAdmin, lease.rows[0].id),
    (error: unknown) => error instanceof FlowError && error.key === "errors.notFound",
  );
});

test("a failed finalize deletes staged ciphertext and leaves the saved document", async () => {
  const leaseId = randomUUID();
  const documentId = randomUUID();
  const ciphertext = Buffer.alloc(70 * 1024, 7);
  const before = await query<{ n: string }>(`SELECT count(*)::text AS n FROM id_document_objects`);
  const beforeDocs = await query<{ n: string }>(`SELECT count(*)::text AS n FROM identity_documents`);
  await svc(USERS.tenant2, async (client) => {
    for (const slot of ["front", "back", "selfie"] as const) {
      await writeUploadSlot(client, {
        userId: USERS.tenant2,
        leaseId,
        documentId,
        slot,
        mime: "image/jpeg",
        plainSize: ciphertext.length,
        sha256: "ab".repeat(32),
        ciphertext,
      });
    }
  });
  const tenant = { ...session(USERS.tenant2, "manager"), kind: "tenant" as const, name: "王小美" };
  await assert.rejects(
    () =>
      finalizeTenantId(tenant, {
        leaseId,
        noticeSha: "", fullTextSha: "", uploadTextSha: "", noticeBinding: "",
        docType: "tw_national_id",
        number: "A123456789",
        consent: true,
      }),
    (error: unknown) => error instanceof FlowError && error.key === "errors.notFound",
  );
  const slots = await query<{ n: string }>(`SELECT count(*)::text AS n FROM id_upload_slots WHERE lease_id = $1`, [leaseId]);
  assert.equal(slots.rows[0]?.n, "0");
  const orphans = await query<{ n: string }>(`SELECT count(*)::text AS n FROM id_document_objects WHERE path LIKE $1`, [
    `%/${documentId}/%`,
  ]);
  assert.equal(orphans.rows[0]?.n, "0");
  const after = await query<{ n: string }>(`SELECT count(*)::text AS n FROM id_document_objects`);
  const afterDocs = await query<{ n: string }>(`SELECT count(*)::text AS n FROM identity_documents`);
  assert.equal(after.rows[0]?.n, before.rows[0]?.n);
  assert.equal(afterDocs.rows[0]?.n, beforeDocs.rows[0]?.n);
});

test("ciphertext over 64KiB is copied in slices and a later submit stores one document", async () => {
  const contactId = randomUUID();
  await query(`INSERT INTO contacts (id, org_id, is_tenant, display_name) VALUES ($1,$2,true,'切片')`, [contactId, ORG_ID]);
  const seeded = await svc(USERS.admin, (client) =>
    saveIdCheck(client, {
      orgId: ORG_ID,
      contactId,
      leaseId: null,
      createdBy: USERS.admin,
      docType: "passport",
      number: "SL12CE78",
      photos: [
        { slot: "front", ...photo() },
        { slot: "selfie", ...photo() },
      ],
    }),
  );
  const blob = Buffer.alloc(70 * 1024, 9);
  const scratchLease = randomUUID();
  const path = `${ORG_ID}/${seeded}/front`;
  await svc(USERS.admin, async (client) => {
    await client.query(`DELETE FROM id_document_objects WHERE path = $1`, [path]);
    await writeUploadSlot(client, {
      userId: USERS.tenant2,
      leaseId: scratchLease,
      documentId: seeded,
      slot: "front",
      mime: "image/jpeg",
      plainSize: blob.length,
      sha256: "cd".repeat(32),
      ciphertext: blob,
    });
    await copySlotCiphertext(client, {
      bucket: "id-documents-private",
      userId: USERS.tenant2,
      leaseId: scratchLease,
      orgId: ORG_ID,
      documentId: seeded,
      slot: "front",
    });
    const stored = await readCiphertext(client, "id-documents-private", path);
    assert.ok(stored);
    assert.equal(stored.length > 64 * 1024, true);
    assert.equal(stored.equals(blob), true);
    await client.query(`DELETE FROM id_upload_slots WHERE lease_id = $1`, [scratchLease]);
  });

  const source = await query<{ id: string }>(`SELECT id::text FROM leases WHERE org_id = $1 LIMIT 1`, [ORG_ID]);
  const contact = await query<{ id: string }>(`SELECT id::text FROM contacts WHERE user_id = $1`, [USERS.tenant2]);
  const created = await query<{ id: string }>(
    `INSERT INTO leases (
       org_id, property_id, unit_id, target_unit_id, target_room_id, status,
       start_date, end_date, currency, rent_amount_minor, deposit_amount_minor, created_by
     )
     SELECT org_id, property_id, unit_id, target_unit_id, target_room_id, 'draft',
            current_date + 9000, current_date + 9300, currency, rent_amount_minor, 0, $2
       FROM leases WHERE id = $1
     RETURNING id::text`,
    [source.rows[0].id, USERS.admin],
  );
  const leaseId = created.rows[0].id;
  await query(`INSERT INTO lease_parties (org_id, lease_id, contact_id, role) VALUES ($1,$2,$3,'primary')`, [
    ORG_ID,
    leaseId,
    contact.rows[0].id,
  ]);
  const tenant = { ...session(USERS.tenant2, "manager"), kind: "tenant" as const, name: "王小美" };
  const acceptance = await renderAcceptance(tenant, leaseId, contact.rows[0].id);
  const failedId = randomUUID();
  await svc(USERS.tenant2, async (client) => {
    for (const slot of ["front", "back", "selfie"] as const) {
      await writeUploadSlot(client, {
        userId: USERS.tenant2,
        leaseId,
        documentId: failedId,
        slot,
        mime: "image/jpeg",
        plainSize: blob.length,
        sha256: "ef".repeat(32),
        ciphertext: blob,
      });
    }
  });
  await assert.rejects(
    () =>
      finalizeTenantId(tenant, {
        leaseId,
        ...acceptance,
        docType: "tw_national_id",
        number: "not-an-id",
        consent: true,
      }),
    (error: unknown) => error instanceof FlowError && error.key === "errors.idNumber",
  );
  const cleaned = await query<{ n: string }>(`SELECT count(*)::text AS n FROM id_upload_slots WHERE lease_id = $1`, [leaseId]);
  assert.equal(cleaned.rows[0]?.n, "0");
  const failedObjects = await query<{ n: string }>(`SELECT count(*)::text AS n FROM id_document_objects WHERE path LIKE $1`, [
    `%/${failedId}/%`,
  ]);
  assert.equal(failedObjects.rows[0]?.n, "0");
  const marked = markedPhoto();
  await acknowledgeIdUpload(tenant, { leaseId, consent: true, noticeSha: ID_NOTICE_SHA256 });
  for (const slot of ["front", "back", "selfie"] as const) {
    await storeIdPhoto(tenant, { leaseId, slot, ...marked });
  }
  await finalizeTenantId(tenant, {
    leaseId,
    ...acceptance,
    docType: "tw_national_id",
    number: "A123456789",
    consent: true,
  });
  await assert.rejects(
    () => storeIdPhoto(tenant, { leaseId, slot: "front", ...marked }),
    (error: unknown) => error instanceof FlowError && error.key === "errors.consentRequired",
  );
  await acknowledgeIdUpload(tenant, { leaseId, consent: true, noticeSha: ID_NOTICE_SHA256 });
  for (const slot of ["front", "back", "selfie"] as const) {
    await storeIdPhoto(tenant, { leaseId, slot, ...marked });
  }
  await finalizeTenantId(tenant, {
    leaseId,
    ...acceptance,
    docType: "tw_national_id",
    number: "A123456789",
    consent: true,
  });
  const docs = await query<{ id: string }>(
    `SELECT id::text FROM identity_documents WHERE lease_id = $1 AND deleted_at IS NULL`,
    [leaseId],
  );
  assert.equal(docs.rows.length, 1);
  const objects = await query<{ n: string }>(`SELECT count(*)::text AS n FROM id_document_objects WHERE path LIKE $1`, [
    `%/${docs.rows[0].id}/%`,
  ]);
  assert.equal(objects.rows[0]?.n, "3");
  const slots = await query<{ n: string }>(`SELECT count(*)::text AS n FROM id_upload_slots WHERE lease_id = $1`, [leaseId]);
  assert.equal(slots.rows[0]?.n, "0");
});

test("a manager cannot update or delete identity rows as authenticated", async () => {
  const doc = await query<{ id: string }>(
    `SELECT id::text FROM identity_documents WHERE org_id = $1 AND deleted_at IS NULL LIMIT 1`,
    [ORG_ID],
  );
  assert.ok(doc.rows[0]);
  const denied = (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden";
  await assert.rejects(
    () =>
      tx(
        USERS.manager,
        (client) => client.query(`UPDATE identity_documents SET return_reason = 'no' WHERE id = $1`, [doc.rows[0].id]),
        { orgId: ORG_ID, environment: "live" },
      ),
    denied,
  );
  await assert.rejects(
    () =>
      tx(
        USERS.manager,
        (client) => client.query(`DELETE FROM identity_documents WHERE id = $1`, [doc.rows[0].id]),
        { orgId: ORG_ID, environment: "live" },
      ),
    denied,
  );
});

test("a missing display name watermarks the email local part", async () => {
  const doc = await query<{ id: string; firm: string }>(
    `SELECT d.id::text, o.name AS firm
       FROM identity_documents d
       JOIN organizations o ON o.id = d.org_id
      WHERE d.org_id = $1 AND d.deleted_at IS NULL
      LIMIT 1`,
    [ORG_ID],
  );
  const profile = await query<{ display_name: string | null; email: string }>(
    `SELECT p.display_name, coalesce(p.email::text, u.email::text) AS email
       FROM auth.users u
       LEFT JOIN profiles p ON p.id = u.id
      WHERE u.id = $1`,
    [USERS.manager],
  );
  const email = profile.rows[0]?.email ?? "";
  const local = email.split("@")[0] ?? "";
  assert.ok(local);
  const cleared = await query(`UPDATE profiles SET display_name = NULL WHERE id = $1`, [USERS.manager]);
  assert.equal(cleared.rowCount, 1);
  try {
    const issued = await issuePhotoUrls(session(USERS.manager, "manager"), doc.rows[0].id);
    assert.match(issued.watermark, new RegExp(`^僅供${doc.rows[0].firm}核對租約身分使用・${local}・\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}$`));
    assert.equal(issued.watermark.includes("黃志明"), false);
    assert.equal(issued.watermark.includes("驗證"), false);
    assert.equal(issued.watermark.includes("已認證"), false);
  } finally {
    await query(`UPDATE profiles SET display_name = $2 WHERE id = $1`, [USERS.manager, profile.rows[0]?.display_name]);
  }
});

test("terminating or cancelling a lease fills a null end date and leaves one that is already set", async () => {
  const room = await query<{ property_id: string; unit_id: string }>(
    `SELECT property_id::text, unit_id::text
       FROM leases
      WHERE org_id = $1
        AND target_room_id IS NOT NULL
      LIMIT 1`,
    [ORG_ID],
  );
  const base = room.rows[0];
  assert.ok(base);
  const freshRoom = await query<{ id: string }>(
    `INSERT INTO rooms (org_id, unit_id, label)
     VALUES ($1, $2, 'end-date-' || substr(gen_random_uuid()::text, 1, 8))
     RETURNING id::text`,
    [ORG_ID, base.unit_id],
  );
  const taipei = async () => {
    const row = await query<{ day: string }>(`SELECT (timezone('Asia/Taipei', now()))::date::text AS day`);
    return row.rows[0].day;
  };
  const insertLease = async (status: string, esign: string, start: string, end: string | null) => {
    const row = await query<{ id: string; end_date: string | null }>(
      `INSERT INTO leases (
         org_id, property_id, unit_id, target_unit_id, target_room_id, status, esign_status,
         start_date, end_date, currency, rent_amount_minor, deposit_amount_minor, created_by
       ) VALUES (
         $1, $2, $3, $4, $5, $6::lease_status, $7::esign_status, $8::date, $9::date, 'TWD', 1, 0, $10
       )
       RETURNING id::text, end_date::text`,
      [ORG_ID, base.property_id, base.unit_id, null, freshRoom.rows[0].id, status, esign, start, end, USERS.admin],
    );
    return row.rows[0];
  };
  const save = async (leaseId: string, number: string) => {
    const contactId = randomUUID();
    await query(`INSERT INTO contacts (id, org_id, is_tenant, display_name) VALUES ($1,$2,true,'終止日')`, [contactId, ORG_ID]);
    await query(`INSERT INTO lease_parties (org_id, lease_id, contact_id, role) VALUES ($1,$2,$3,'primary')`, [ORG_ID, leaseId, contactId]);
    const documentId = await svc(USERS.admin, (client) =>
      saveIdCheck(client, {
        orgId: ORG_ID,
        contactId,
        leaseId,
        createdBy: USERS.admin,
        docType: "passport",
        number,
        photos: [
          { slot: "front", ...photo() },
          { slot: "selfie", ...photo() },
        ],
      }),
    );
    return documentId;
  };
  const due = async (documentId: string) => {
    const row = await query<{ delete_after: string; upload: string }>(
      `SELECT d.delete_after::text,
              ((d.accepted_upload_at AT TIME ZONE 'Asia/Taipei')::date + id_document_keep_days())::text AS upload
         FROM identity_documents d WHERE d.id = $1`,
      [documentId],
    );
    return row.rows[0];
  };
  const today = await taipei();
  const openDraft = await insertLease("draft", "not_sent", "2020-01-01", null);
  assert.equal(openDraft.end_date, null);
  const openDoc = await save(openDraft.id, "EN12DD78");
  const openDue = await due(openDoc);
  assert.equal(openDue.delete_after, openDue.upload);
  await query(`UPDATE leases SET status = 'terminated' WHERE id = $1`, [openDraft.id]);
  const closed = await query<{ end_date: string; terminated_on: string | null; delete_after: string }>(
    `SELECT l.end_date::text, l.terminated_on::text,
            (l.end_date + id_document_keep_days())::text AS delete_after
       FROM leases l
       JOIN identity_documents d ON d.lease_id = l.id
      WHERE l.id = $1`,
    [openDraft.id],
  );
  assert.equal(closed.rows[0].end_date, today);
  assert.equal(closed.rows[0].terminated_on, null);
  const afterClose = await due(openDoc);
  // The legacy normalizer still fills end_date, but an automatic date is not
  // evidence of actual termination/move-out under the current retention policy.
  assert.equal(afterClose.delete_after, afterClose.upload);
  const origin = await query<{ id_retention_auto_end: boolean }>(
    `SELECT id_retention_auto_end FROM leases WHERE id=$1`, [openDraft.id],
  );
  assert.equal(origin.rows[0].id_retention_auto_end, true);
  await query(`UPDATE leases SET terminated_on=$2::date WHERE id=$1`, [openDraft.id, today]);
  assert.equal((await due(openDoc)).delete_after, closed.rows[0].delete_after);

  const futureEnd = await query<{ day: string }>(`SELECT ((timezone('Asia/Taipei', now()))::date + 100)::text AS day`);
  const keptEnd = futureEnd.rows[0].day;
  const unsignedPreset = await insertLease("draft", "not_sent", "2026-01-01", keptEnd);
  const unsignedDoc = await save(unsignedPreset.id, "UN12SG78");
  const unsignedBeforeClose = await due(unsignedDoc);
  assert.equal(unsignedBeforeClose.delete_after, unsignedBeforeClose.upload);
  const unsignedClosed = await query<{ end_date: string }>(
    `UPDATE leases SET status = 'terminated' WHERE id = $1 RETURNING end_date::text`,
    [unsignedPreset.id],
  );
  assert.equal(unsignedClosed.rows[0].end_date, keptEnd);
  assert.equal((await due(unsignedDoc)).delete_after, unsignedBeforeClose.upload);

  // A formed fixed-term lease keeps the B-002 contractual-end clock on close.
  const preset = await insertLease("active", "fully_signed", "2026-01-01", keptEnd);
  assert.equal(preset.end_date, keptEnd);
  const presetDoc = await save(preset.id, "PR12ES78");
  await query(`UPDATE leases SET status = 'terminated' WHERE id = $1`, [preset.id]);
  const presetRow = await query<{ end_date: string; terminated_on: string | null }>(
    `SELECT end_date::text, terminated_on::text FROM leases WHERE id = $1`,
    [preset.id],
  );
  assert.equal(presetRow.rows[0].end_date, keptEnd);
  assert.equal(presetRow.rows[0].terminated_on, null);
  const presetDue = await due(presetDoc);
  const expectedPreset = await query<{ due: string }>(
    `SELECT ($1::date + id_document_keep_days())::text AS due`,
    [keptEnd],
  );
  assert.equal(presetDue.delete_after, expectedPreset.rows[0].due);

  const cancelled = await insertLease("draft", "not_sent", "2020-06-01", null);
  const cancelledDoc = await save(cancelled.id, "CA12EL78");
  await query(`UPDATE leases SET status = 'cancelled', esign_status = 'voided' WHERE id = $1`, [cancelled.id]);
  const cancelledRow = await query<{ end_date: string }>(`SELECT end_date::text FROM leases WHERE id = $1`, [cancelled.id]);
  assert.equal(cancelledRow.rows[0].end_date, today);
  const cancelledDue = await due(cancelledDoc);
  assert.equal(cancelledDue.delete_after, cancelledDue.upload);

  const dated = await insertLease("draft", "not_sent", "2020-03-01", null);
  await query(`UPDATE leases SET status = 'terminated', terminated_on = current_date - 4 WHERE id = $1`, [dated.id]);
  const datedRow = await query<{ end_date: string; terminated_on: string }>(
    `SELECT end_date::text, terminated_on::text FROM leases WHERE id = $1`,
    [dated.id],
  );
  assert.equal(datedRow.rows[0].terminated_on, datedRow.rows[0].end_date);
  const expectedTerm = await query<{ day: string }>(`SELECT (current_date - 4)::text AS day`);
  assert.equal(datedRow.rows[0].end_date, expectedTerm.rows[0].day);

  const futureStart = await query<{ day: string }>(`SELECT (current_date + 40)::text AS day`);
  const future = await insertLease("cancelled", "voided", futureStart.rows[0].day, null);
  assert.equal(future.end_date, futureStart.rows[0].day);

  const stillOpen = await insertLease("draft", "not_sent", "2021-01-01", null);
  assert.equal(stillOpen.end_date, null);
  const activeStart = await query<{ day: string }>(`SELECT (current_date + 2000)::text AS day`);
  const active = await query<{ end_date: string | null }>(
    `INSERT INTO leases (
       org_id, property_id, unit_id, target_unit_id, target_room_id, status, esign_status,
       start_date, end_date, currency, rent_amount_minor, deposit_amount_minor, created_by
     )
     SELECT org_id, property_id, unit_id, NULL, $2, 'active', 'fully_signed', $3::date, NULL, currency, rent_amount_minor, 0, $4
       FROM leases
      WHERE org_id = $1 AND target_room_id IS NOT NULL
      LIMIT 1
     RETURNING end_date::text`,
    [ORG_ID, freshRoom.rows[0].id, activeStart.rows[0].day, USERS.admin],
  );
  assert.equal(active.rows[0].end_date, null);
});

test("F06 replaces legacy photos on an unsigned active lease through both accepted-upload writers", async () => {
  for (const writer of ["staff", "tenant"] as const) {
    const fixture = await withClient(async (client) => {
      await client.query("BEGIN");
      try {
        const unit = (await client.query(`INSERT INTO units(org_id,property_id,label,rental_mode)
          SELECT org_id,id,$2,'whole_unit' FROM properties WHERE org_id=$1 LIMIT 1 RETURNING id`,
          [ORG_ID, "Clock " + writer])).rows[0].id;
        const leaseId = (await client.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor,created_by)
          SELECT u.org_id,u.property_id,u.id,u.id,'active','not_sent',current_date,p.currency,0,$3
          FROM units u JOIN properties p ON p.id=u.property_id WHERE u.org_id=$1 AND u.id=$2 RETURNING id`,
          [ORG_ID, unit, USERS.admin])).rows[0].id;
        const contactId = (await client.query(`SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 LIMIT 1`,
          [ORG_ID, USERS.tenant2])).rows[0].id;
        await client.query(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES ($1,$2,$3,'primary')`,
          [ORG_ID, leaseId, contactId]);
        // The cloned DB has already applied migrations and resetAndSeed runs
        // afterwards. Only fixture insertion bypasses the admission trigger.
        await client.query("ALTER TABLE identity_documents DISABLE TRIGGER trg_id_document_delete_after");
        const documentId = (await client.query(`INSERT INTO identity_documents
          (org_id,contact_id,lease_id,doc_type,storage_path,encryption_key_ref,review_status,return_reason,created_at,delete_after,retention_legacy_row)
          VALUES ($1,$2,$3,'passport',$4,$5,'returned','fixture',now()-interval '200 days',DATE '9999-12-31',true) RETURNING id`,
          [ORG_ID, contactId, leaseId, ORG_ID + "/clock-" + writer, ENCRYPTION_KEY_REF])).rows[0].id;
        await client.query("ALTER TABLE identity_documents ENABLE TRIGGER trg_id_document_delete_after");
        await client.query("COMMIT");
        return { contactId, leaseId, documentId };
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    });
    const { contactId, leaseId, documentId } = fixture;
    const asService = async (fn: (client: Client) => Promise<void>) => {
      await withClient(async (client) => {
        await client.query("BEGIN");
        try {
          await client.query("SELECT set_config('request.jwt.claim.role','service_role',true), set_config('request.jwt.claim.sub',$1,true)", [USERS.admin]);
          await asApiRole(client, "service_role");
          await fn(client);
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        }
      });
    };
    await asService(async (client) => {
      const before = (await client.query(`SELECT retention_legacy_row AS legacy,
        app.id_revision_delete_after(d)=DATE '9999-12-31' AS open
        FROM identity_documents d WHERE id=$1`, [documentId])).rows[0];
      assert.deepEqual(before, { legacy: true, open: true });
      await client.query("UPDATE leases SET end_date=current_date+60 WHERE id=$1", [leaseId]);
      await client.query("UPDATE leases SET end_date=NULL WHERE id=$1", [leaseId]);
      assert.equal((await client.query("SELECT delete_after::text AS due FROM identity_documents WHERE id=$1", [documentId])).rows[0].due, "9999-12-31");
      for (const assignment of ["retention_legacy_row=false", "retention_legacy_row=false, accepted_upload_at=NULL"]) {
        await client.query("SAVEPOINT marker");
        await assert.rejects(client.query(`UPDATE identity_documents SET ${assignment} WHERE id=$1`, [documentId]), { code: "23514" });
        await client.query("ROLLBACK TO SAVEPOINT marker");
      }
      if (writer === "staff") {
        const resubmitted = await saveIdCheck(client, {
          orgId: ORG_ID, contactId, leaseId, createdBy: USERS.admin,
          docType: "passport", number: "AB12CD7", photos: [{ slot: "front", ...photo() }, { slot: "selfie", ...photo() }],
        });
        assert.equal(resubmitted, documentId);
      }
    });
    if (writer === "tenant") {
      const tenant = session(USERS.tenant2, null, "tenant");
      const acceptance = await renderAcceptance(tenant, leaseId, contactId);
      // F02 (la-idphoto): a tenant upload needs a current acknowledgement for this lease.
      await acknowledgeIdUpload(tenant, { leaseId, consent: true, noticeSha: acceptance.noticeSha });
      for (const slot of ["front", "selfie"] as const) {
        await storeIdPhoto(tenant, { leaseId, slot, ...markedPhoto() });
      }
      await finalizeTenantId(tenant, { ...acceptance, leaseId, docType: "passport", number: "AB12CD7", consent: true });
    }
    await asService(async (client) => {
      const after = (await client.query(`SELECT NOT retention_legacy_row AS replaced,
        accepted_upload_at IS NOT NULL AS accepted,
        delete_after = timezone('Asia/Taipei',accepted_upload_at)::date+90 AS revised_deadline,
        review_status = 'pending_review' AS pending
        FROM identity_documents d WHERE id=$1`, [documentId])).rows[0];
      assert.deepEqual(after, { replaced: true, accepted: true, revised_deadline: true, pending: true });
      await client.query("SAVEPOINT marker");
      await assert.rejects(client.query("UPDATE identity_documents SET retention_legacy_row=true, accepted_upload_at=now() WHERE id=$1", [documentId]), { code: "23514" });
      await client.query("ROLLBACK TO SAVEPOINT marker");
    });
  }
});
