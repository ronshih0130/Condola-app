import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { fullNoticeSha256, ID_NOTICE_PATH, ID_NOTICE_SHA256, uploadPageSha256 } from "../lib/id-notice";
import { SAMPLE_JPEG_BASE64 } from "../lib/idv";
import { embedIdWatermarkMark } from "../lib/jpeg-size";
import { query, svc, tx, withClient } from "./db";
import { sqlStateForLog } from "./errors";
import { finalizeTenantId, loadFirmNoticeContact, reviewIdCheck, runDueIdDocuments, storeIdPhoto, submitTenantId } from "./id-docs";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;

test.before(async () => {
  clone = await cloneTestDatabase();
  await resetAndSeed();
});
test.after(async () => { await clone?.cleanup(); });

function session(userId: string, orgId: string, role: Session["role"] = null): Session {
  return {
    userId, orgId, liveOrgId: orgId, role,
    kind: role ? "staff" : "tenant", sessionId: "f25-test", name: "F25 test", email: "",
    environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null,
  };
}

const photo = () => ({ mime: "image/jpeg", bytes: Buffer.from(SAMPLE_JPEG_BASE64, "base64") });
const slots = ["front", "back", "selfie"] as const;
const submission = (leaseId: string) => ({
  leaseId, docType: "tw_national_id", number: "A123456789", consent: true,
  photos: { front: photo(), back: photo(), selfie: photo() },
});

async function stagePhotos(actor: Session, leaseId: string) {
  const marked = embedIdWatermarkMark(photo().bytes);
  assert.ok(marked, "test photo accepts upload watermark mark");
  for (const slot of slots) {
    await storeIdPhoto(actor, { leaseId, slot, mime: "image/jpeg", bytes: Buffer.from(marked) });
  }
}

async function party(userId: string, orgId: string) {
  const result = await query<{ contact_id: string; lease_id: string }>(
    `SELECT c.id::text AS contact_id, lp.lease_id::text
       FROM contacts c JOIN lease_parties lp ON lp.contact_id = c.id AND lp.org_id = c.org_id
      WHERE c.user_id = $1 AND c.org_id = $2 AND lp.role = 'primary'`,
    [userId, orgId],
  );
  assert.equal(result.rows.length, 1);
  return result.rows[0];
}

async function document(leaseId: string) {
  const result = await query<{ id: string }>(
    `SELECT id::text FROM identity_documents WHERE lease_id = $1 AND deleted_at IS NULL`, [leaseId],
  );
  assert.equal(result.rows.length, 1);
  return result.rows[0].id;
}

type Evidence = {
  id: string;
  org_id: string;
  contact_id: string;
  lease_id: string;
  document_id: string;
  accepted_by: string;
  notice_sha256: string;
  full_notice_sha256: string;
  upload_page_sha256: string;
  accepted_at: string;
};

async function evidence(documentId: string) {
  return (await query<Evidence>(
    `SELECT id::text, org_id::text, contact_id::text, lease_id::text, document_id::text,
            accepted_by::text, notice_sha256, full_notice_sha256, upload_page_sha256, accepted_at::text
       FROM public.id_document_consents WHERE document_id = $1 ORDER BY accepted_at, id`, [documentId],
  )).rows;
}

async function assertProjection(row: Evidence, actor: Session, contactId: string, leaseId: string, documentId: string) {
  assert.ok(row.org_id === actor.orgId && row.accepted_by === actor.userId, "actor and organization snapshot");
  assert.ok(row.contact_id === contactId && row.lease_id === leaseId && row.document_id === documentId, "subject and document snapshot");
  const firm = await loadFirmNoticeContact(actor);
  const vars = { firmName: firm.name, firmContact: firm.contact, fullNoticeUrl: ID_NOTICE_PATH };
  assert.equal(row.notice_sha256, ID_NOTICE_SHA256);
  assert.equal(row.full_notice_sha256, fullNoticeSha256(vars));
  assert.equal(row.upload_page_sha256, uploadPageSha256(vars));
  const projection = await query<{ matches: boolean }>(
    `SELECT consent_notice_sha256 = $2 AND consent_notice_sha = $2
         AND consent_full_text_sha256 = $3 AND consent_upload_text_sha256 = $4
         AND consent_accepted_at = $5::timestamptz AND consented_at = $5::timestamptz AS matches
       FROM identity_documents WHERE id = $1`,
    [documentId, row.notice_sha256, row.full_notice_sha256, row.upload_page_sha256, row.accepted_at],
  );
  assert.equal(projection.rows[0]?.matches, true, "existing consent columns match accepted revision exactly");
}

const denied = (error: unknown) => sqlStateForLog(error) === "42501";

async function visibleCount(actor: Session, documentId: string) {
  return tx(actor.userId, async client => Number((await client.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM app.f25_id_consent_rows($1)`, [documentId],
  )).rows[0].count), { orgId: actor.orgId, environment: "live" }, { readOnly: true });
}

async function setPurgeMode(mode: "off" | "dry_run" | "on") {
  await query(`INSERT INTO platform_settings (key, value) VALUES ('ID_PURGE_ENABLED', to_jsonb($1::text))
               ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [mode]);
}

async function auditCount() {
  return Number((await query<{ count: string }>(`SELECT count(*)::text AS count FROM audit_log`)).rows[0].count);
}

test("F25 each ID upload writes one immutable consent row per accepted revision (F25-AC1/2)", async t => {
  const tenant = session(USERS.tenant2, ORG_ID);
  const own = await party(tenant.userId, tenant.orgId);
  const input = submission(own.lease_id);
  await stagePhotos(tenant, own.lease_id);
  await finalizeTenantId(tenant, input);
  const documentId = await document(own.lease_id);
  const table = await query<{ present: boolean }>(`SELECT to_regclass('public.id_document_consents') IS NOT NULL AS present`);
  assert.equal(table.rows[0].present, true, "F25 consent evidence table missing after ID upload");
  const first = await evidence(documentId);
  assert.equal(first.length, 1);
  await assertProjection(first[0], tenant, own.contact_id, own.lease_id, documentId);
  const sampleEvidence = await query<{ count: string }>(
    `SELECT count(*)::text AS count FROM public.id_document_consents e
       JOIN identity_documents d ON d.id = e.document_id WHERE d.is_sample`,
  );
  assert.equal(sampleEvidence.rows[0].count, "0");

  await reviewIdCheck(session(USERS.manager, ORG_ID, "manager"), documentId, "returned", "Resubmit test");
  await query(`UPDATE organizations SET name = 'F25 revised test firm' WHERE id = $1`, [ORG_ID]);
  await assert.rejects(() => submitTenantId(tenant, { ...input, consent: false }));
  await assert.rejects(() => submitTenantId(tenant, {
    ...input, photos: { ...input.photos, selfie: { mime: "image/jpeg", bytes: Buffer.from("invalid image") } },
  }));
  assert.ok(JSON.stringify(await evidence(documentId)) === JSON.stringify(first), "failed submission preserves prior evidence");
  await assert.rejects(() => finalizeTenantId(tenant, { leaseId: own.lease_id, docType: input.docType, number: input.number, consent: true }));
  assert.equal((await evidence(documentId)).length, 1);

  await stagePhotos(tenant, own.lease_id);
  assert.equal((await evidence(documentId)).length, 1, "staging does not record acceptance");
  await finalizeTenantId(tenant, input);
  await finalizeTenantId(tenant, input);
  assert.ok(await document(own.lease_id) === documentId, "resubmission reuses the document ID");
  const stagedRevisions = await evidence(documentId);
  assert.equal(stagedRevisions.length, 2, "each successful revision gets exactly one row; locked retry adds none");
  assert.ok(JSON.stringify(stagedRevisions.find(row => row.id === first[0].id)) === JSON.stringify(first[0]), "original evidence remains unchanged");
  const second = stagedRevisions.find(row => row.id !== first[0].id)!;
  assert.ok(second);
  assert.notEqual(second.upload_page_sha256, first[0].upload_page_sha256);
  await assertProjection(second, tenant, own.contact_id, own.lease_id, documentId);

  await reviewIdCheck(session(USERS.manager, ORG_ID, "manager"), documentId, "returned", "Direct resubmit test");
  await submitTenantId(tenant, input);
  const revisions = await evidence(documentId);
  assert.equal(revisions.length, 3, "single-request resubmission also appends exactly one revision");
  for (const prior of stagedRevisions) {
    assert.ok(JSON.stringify(revisions.find(row => row.id === prior.id)) === JSON.stringify(prior), "prior revision is immutable");
  }
  const third = revisions.find(row => !stagedRevisions.some(prior => prior.id === row.id))!;
  assert.ok(third);
  await assertProjection(third, tenant, own.contact_id, own.lease_id, documentId);

  await t.test("F25-AC3: original tenant and ID reviewers only, including co-tenant and cross-org denial", async () => {
    const coTenant = await party(USERS.tenant, ORG_ID);
    await query(`INSERT INTO lease_parties (org_id, lease_id, contact_id, role) VALUES ($1,$2,$3,'co_tenant')`,
      [ORG_ID, own.lease_id, coTenant.contact_id]);
    assert.equal(await visibleCount(tenant, documentId), revisions.length);
    assert.equal(await visibleCount(session(USERS.tenant, ORG_ID), documentId), 0);
    assert.equal(await visibleCount(session(USERS.admin, ORG_ID, "admin"), documentId), revisions.length);
    assert.equal(await visibleCount(session(USERS.manager, ORG_ID, "manager"), documentId), revisions.length);
    assert.equal(await visibleCount(session(USERS.accountant, ORG_ID, "accountant"), documentId), 0);
    assert.equal(await visibleCount(session(USERS.coastAdmin, ORG2_ID, "admin"), documentId), 0);
    const roleId = randomUUID();
    await withClient(async client => {
      await client.query("BEGIN");
      try {
        await client.query(`INSERT INTO app.b017_roles (org_id,id,current_revision) VALUES ($1,$2,1)`, [ORG_ID, roleId]);
        await client.query(`INSERT INTO app.b017_role_revisions (org_id,role_id,revision,grants,created_by)
                            VALUES ($1,$2,1,ARRAY['dash.view'],$3)`, [ORG_ID, roleId, USERS.admin]);
        await client.query(`INSERT INTO app.b017_assignments (org_id,user_id,role_id,revision) VALUES ($1,$2,$3,1)`, [ORG_ID, USERS.manager, roleId]);
        await client.query(`INSERT INTO platform_settings (key,value) VALUES ('custom_roles',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
                            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [ORG_ID]);
        await client.query(`UPDATE organizations SET feature_flags = feature_flags || '{"custom_roles":true}'::jsonb WHERE id = $1`, [ORG_ID]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    });
    assert.equal(await visibleCount(session(USERS.manager, ORG_ID, "manager"), documentId), 0, "custom role without leases.edit is denied");
    assert.equal(await visibleCount(session(USERS.admin, ORG_ID, "admin"), documentId), revisions.length);
  });

  await t.test("F25-AC4: authenticated and service_role cannot modify, delete or truncate evidence", async () => {
    const acl = await query<{ denied: boolean }>(
      `SELECT NOT has_table_privilege('anon','public.id_document_consents','SELECT')
          AND NOT has_function_privilege('anon','app.f25_id_consent_rows(uuid)','EXECUTE')
          AND NOT has_table_privilege('authenticated','public.id_document_consents','SELECT')
          AND NOT has_table_privilege('authenticated','public.id_document_consents','INSERT')
          AND (SELECT relrowsecurity FROM pg_class WHERE oid='public.id_document_consents'::regclass) AS denied`,
    );
    assert.equal(acl.rows[0].denied, true);
    const mutations = [
      `UPDATE public.id_document_consents SET accepted_at = now() WHERE document_id = $1`,
      `DELETE FROM public.id_document_consents WHERE document_id = $1`,
    ];
    for (const sql of mutations) {
      await assert.rejects(() => tx(USERS.admin, client => client.query(sql, [documentId]), { orgId: ORG_ID }), denied);
      await assert.rejects(() => svc(USERS.admin, client => client.query(sql, [documentId])), denied);
      // Exercise the trigger independently of API ACLs, using the clone's owner.
      await assert.rejects(() => query(sql, [documentId]), denied);
    }
    await assert.rejects(() => tx(USERS.admin, client => client.query(`TRUNCATE public.id_document_consents`)), denied);
    await assert.rejects(() => svc(USERS.admin, client => client.query(`TRUNCATE public.id_document_consents`)), denied);
    await assert.rejects(() => query(`TRUNCATE public.id_document_consents`), denied);
    assert.ok(JSON.stringify(await evidence(documentId)) === JSON.stringify(revisions), "all denied mutations leave the evidence intact");
  });

  const otherTenant = session(USERS.tenant, ORG2_ID);
  const otherParty = await party(otherTenant.userId, otherTenant.orgId);
  await t.test("F25-AC2: failed evidence insert rolls back a new document and photos", async () => {
    // Fail the actual evidence append after the upload has written its document and bytes.
    const photoCounts = async () => (await query(
      `SELECT (SELECT count(*) FROM identity_document_photos) AS photos,
              (SELECT count(*) FROM id_document_objects) AS originals,
              (SELECT count(*) FROM id_document_wm_objects) AS watermarks`,
    )).rows[0];
    const beforePhotos = await photoCounts();
    await query(`CREATE FUNCTION app.f25_test_reject_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
                 BEGIN RAISE EXCEPTION 'F25 test append failure' USING ERRCODE = '23514'; END $$`);
    try {
      await query(`CREATE TRIGGER f25_test_reject_evidence BEFORE INSERT ON public.id_document_consents
                   FOR EACH ROW EXECUTE FUNCTION app.f25_test_reject_evidence()`);
      try {
        await stagePhotos(otherTenant, otherParty.lease_id);
        await assert.rejects(() => finalizeTenantId(otherTenant, submission(otherParty.lease_id)),
          error => sqlStateForLog(error) === "23514");
      } finally {
        await query(`DROP TRIGGER f25_test_reject_evidence ON public.id_document_consents`);
      }
      const result = await query<{ empty: boolean }>(
        `SELECT NOT EXISTS (SELECT 1 FROM identity_documents WHERE lease_id = $1)
            AND NOT EXISTS (SELECT 1 FROM public.id_document_consents WHERE lease_id = $1)
            AND NOT EXISTS (SELECT 1 FROM id_upload_slots WHERE lease_id = $1) AS empty`, [otherParty.lease_id],
      );
      assert.equal(result.rows[0].empty, true);
      assert.deepEqual(await photoCounts(), beforePhotos);
    } finally {
      await query(`DROP FUNCTION app.f25_test_reject_evidence()`);
    }
  });

  await t.test("F25-AC5: flagged retention disposes only due revisions, with one audit per row; preview writes nothing", async () => {
    await submitTenantId(otherTenant, submission(otherParty.lease_id));
    const kept = await document(otherParty.lease_id);
    assert.equal((await evidence(kept)).length, 1);
    await query(`UPDATE leases SET status = 'ended', start_date = current_date - 800,
                 end_date = current_date - 400, terminated_on = current_date - 400, deposit_settled_at = NULL
                 WHERE id = $1`, [own.lease_id]);
    await setPurgeMode("off");
    const beforeAudit = await auditCount();
    assert.equal((await runDueIdDocuments()).disabled, true);
    await assert.rejects(() => svc(null, client => client.query(`SELECT * FROM public.purge_due_identity_documents(1000)`)), denied);
    assert.equal(await auditCount(), beforeAudit);
    assert.equal((await evidence(documentId)).length, revisions.length);

    await setPurgeMode("dry_run");
    const beforePreview = await auditCount();
    const preview = await runDueIdDocuments(1000);
    assert.equal(preview.dryRun, true);
    assert.ok(preview.wouldDelete >= 1);
    assert.equal(preview.consentRowsWouldDelete, revisions.length);
    await assert.rejects(() => svc(null, client => client.query(`SELECT * FROM public.purge_due_identity_documents(1000)`)), denied);
    assert.equal(await auditCount(), beforePreview);
    assert.equal((await evidence(documentId)).length, revisions.length);

    await setPurgeMode("on");
    const beforeExplicit = await auditCount();
    const explicitPreview = await runDueIdDocuments(1000, 1, true);
    assert.equal(explicitPreview.dryRun, true);
    assert.equal(explicitPreview.consentRowsWouldDelete, revisions.length);
    assert.equal(await auditCount(), beforeExplicit);
    await assert.rejects(() => query(`DELETE FROM public.id_document_consents WHERE document_id = $1`, [documentId]), denied);
    assert.equal((await evidence(documentId)).length, revisions.length);
    const purged = await runDueIdDocuments(1000);
    assert.ok(purged.documents >= 1);
    assert.equal((await evidence(documentId)).length, 0);
    assert.equal((await evidence(kept)).length, 1);
    const receipts = await query<{ count: string }>(
      `SELECT count(*)::text AS count FROM audit_log
        WHERE org_id = $1 AND table_name = 'id_document_consents' AND action = 'delete'
          AND event_type = 'id_document_consent_purged' AND row_id = ANY($2::text[])
          AND new_row = jsonb_build_object('documentId',$3::uuid,'purpose','retention_purge')`,
      [ORG_ID, revisions.map(row => row.id), documentId],
    );
    assert.equal(receipts.rows[0].count, String(revisions.length));
    await runDueIdDocuments(1000);
    const rerun = await query<{ count: string }>(
      `SELECT count(*)::text AS count FROM audit_log WHERE event_type = 'id_document_consent_purged' AND row_id = ANY($1::text[])`,
      [revisions.map(row => row.id)],
    );
    assert.equal(rerun.rows[0].count, String(revisions.length));
  });
});
