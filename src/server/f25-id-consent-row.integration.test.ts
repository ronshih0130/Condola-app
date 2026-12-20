import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { fullNoticeSha256, ID_NOTICE_PATH, ID_NOTICE_SHA256, uploadPageSha256 } from "../lib/id-notice";
import { SAMPLE_JPEG_BASE64 } from "../lib/idv";
import { embedIdWatermarkMark } from "../lib/jpeg-size";
import { query, svc, tx, withClient } from "./db";
import { FlowError, sqlStateForLog } from "./errors";
import { asApiRole } from "./esign/line-source-guard.test";
import { createIdNoticeAcceptance } from "./id-crypto";
import { acknowledgeIdUpload, finalizeTenantId, loadFirmNoticeContact, requireIdUploadAcknowledgement, reviewIdCheck, runDueIdDocuments, saveIdCheck, storeIdPhoto, submitTenantId } from "./id-docs";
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
async function submission(actor: Session, own: { lease_id: string; contact_id: string }) {
  const firm = await loadFirmNoticeContact(actor);
  const notice = await createIdNoticeAcceptance({
    userId: actor.userId, orgId: actor.orgId, contactId: own.contact_id, leaseId: own.lease_id,
  }, { firmName: firm.name, firmContact: firm.contact, fullNoticeUrl: ID_NOTICE_PATH });
  return {
    leaseId: own.lease_id, docType: "tw_national_id", number: "A123456789", consent: true, ...notice,
    photos: { front: photo(), back: photo(), selfie: photo() },
  };
}

function acknowledge(actor: Session, leaseId: string) {
  return acknowledgeIdUpload(actor, { leaseId, consent: true, noticeSha: ID_NOTICE_SHA256 });
}

async function stagePhotos(actor: Session, leaseId: string) {
  await acknowledge(actor, leaseId);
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
  document_sha256: string;
  accepted_by: string;
  notice_sha256: string;
  full_notice_sha256: string;
  upload_page_sha256: string;
  accepted_at: string;
};

async function evidence(documentId: string) {
  return (await query<Evidence>(
    `SELECT id::text, org_id::text, contact_id::text, lease_id::text, document_id::text, document_sha256,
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
         AND consent_accepted_at = $5::timestamptz AND consented_at = $5::timestamptz
         AND accepted_upload_at = $5::timestamptz AND NOT retention_legacy_row
         AND sha256_ciphertext = $6 AS matches
       FROM identity_documents WHERE id = $1`,
    [documentId, row.notice_sha256, row.full_notice_sha256, row.upload_page_sha256, row.accepted_at, row.document_sha256],
  );
  assert.equal(projection.rows[0]?.matches, true, "existing consent columns match accepted revision exactly");
}

const denied = (error: unknown) => {
  assert.equal(sqlStateForLog(error), "42501", "expected PostgreSQL insufficient_privilege");
  return true;
};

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
  let input = await submission(tenant, own);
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
  const stale = (error: unknown) => error instanceof FlowError && error.key === "errors.idNoticeStale";
  await acknowledge(tenant, own.lease_id);
  await assert.rejects(() => submitTenantId(tenant, input), stale);
  await stagePhotos(tenant, own.lease_id);
  await assert.rejects(() => finalizeTenantId(tenant, input), stale);
  assert.deepEqual(await evidence(documentId), first, "stale rendered wording cannot change evidence");
  input = await submission(tenant, own);
  await acknowledge(tenant, own.lease_id);
  await assert.rejects(() => submitTenantId(tenant, { ...input, noticeBinding: "" }), stale);
  await assert.rejects(() => submitTenantId(tenant, { ...input, noticeSha: "0".repeat(64) }), stale);
  await assert.rejects(() => submitTenantId(tenant, { ...input, uploadTextSha: "0".repeat(64) }), stale);
  await assert.rejects(() => submitTenantId(tenant, { ...input, fullTextSha: "0".repeat(64) }), stale);
  await assert.rejects(() => submitTenantId(tenant, { ...input, consent: false }));
  await assert.rejects(() => submitTenantId(tenant, {
    ...input, photos: { ...input.photos, selfie: { mime: "image/jpeg", bytes: Buffer.from("invalid image") } },
  }));
  assert.ok(JSON.stringify(await evidence(documentId)) === JSON.stringify(first), "failed submission preserves prior evidence");
  await assert.rejects(() => finalizeTenantId(tenant, input), error => error instanceof FlowError && error.key === "errors.idPhoto");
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
  assert.notEqual(second.document_sha256, first[0].document_sha256);
  await assertProjection(second, tenant, own.contact_id, own.lease_id, documentId);

  await reviewIdCheck(session(USERS.manager, ORG_ID, "manager"), documentId, "returned", "Direct resubmit test");
  await assert.rejects(() => submitTenantId(tenant, input),
    error => error instanceof FlowError && error.key === "errors.consentRequired");
  await acknowledge(tenant, own.lease_id);
  await submitTenantId(tenant, input);
  await assert.rejects(() => requireIdUploadAcknowledgement(tenant, own.lease_id),
    error => error instanceof FlowError && error.key === "errors.consentRequired");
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

  await t.test("F25-AC4: authenticated and service_role cannot insert, modify, delete or truncate evidence directly", async () => {
    const acl = await query<{ denied: boolean }>(
      `SELECT NOT has_table_privilege('anon','public.id_document_consents','SELECT')
          AND NOT has_function_privilege('anon','app.f25_id_consent_rows(uuid)','EXECUTE')
          AND NOT has_table_privilege('authenticated','public.id_document_consents','SELECT')
          AND NOT has_table_privilege('authenticated','public.id_document_consents','INSERT,UPDATE,DELETE,TRUNCATE')
          AND NOT has_table_privilege('service_role','public.id_document_consents','INSERT,UPDATE,DELETE,TRUNCATE')
          AND NOT has_any_column_privilege('authenticated','public.id_document_consents','INSERT,UPDATE')
          AND NOT has_any_column_privilege('service_role','public.id_document_consents','INSERT,UPDATE')
          AND NOT has_function_privilege('anon','app.f25_append_id_consent(uuid,uuid,uuid,uuid)','EXECUTE')
          AND NOT has_function_privilege('authenticated','app.f25_append_id_consent(uuid,uuid,uuid,uuid)','EXECUTE')
          AND has_function_privilege('service_role','app.f25_append_id_consent(uuid,uuid,uuid,uuid)','EXECUTE')
          AND (SELECT relrowsecurity AND pg_get_userbyid(relowner) NOT IN ('anon','authenticated','service_role')
                 FROM pg_class WHERE oid='public.id_document_consents'::regclass) AS denied`,
    );
    assert.equal(acl.rows[0].denied, true);
    const row = revisions[0];
    const forged = `INSERT INTO public.id_document_consents
        (org_id, document_id, document_sha256, contact_id, lease_id, accepted_by,
         notice_sha256, full_notice_sha256, upload_page_sha256, accepted_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`;
    const forgedValues = [row.org_id, row.document_id, randomBytes(32).toString("hex"), row.contact_id,
      row.lease_id, row.accepted_by, row.notice_sha256, row.full_notice_sha256, row.upload_page_sha256, row.accepted_at];
    const mutations = [
      { sql: `UPDATE public.id_document_consents SET accepted_at = now() WHERE document_id = $1`, params: [documentId] },
      { sql: `DELETE FROM public.id_document_consents WHERE document_id = $1`, params: [documentId] },
      { sql: `UPDATE public.id_document_consents SET accepted_at = now() WHERE false`, params: [] },
      { sql: `DELETE FROM public.id_document_consents WHERE false`, params: [] },
      { sql: `TRUNCATE public.id_document_consents`, params: [] },
    ];
    // Inspect the original SQLSTATE at the statement, before tx/svc can map it
    // to a FlowError. Roll back each probe even if a mutation unexpectedly succeeds.
    for (const role of ["authenticated", "service_role", "owner"] as const) {
      const probes = role === "owner" ? mutations : [...mutations, { sql: forged, params: forgedValues }];
      for (const { sql, params } of probes) {
        await withClient(async client => {
          await client.query("BEGIN");
          try {
            if (role !== "owner") {
              await asApiRole(client, role);
              await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true),
                                         set_config('request.jwt.claim.role', $2, true)`, [USERS.admin, role]);
              assert.equal((await client.query(`SELECT current_user AS role`)).rows[0].role, role);
            }
            await assert.rejects(() => client.query(sql, params), denied, `${role}: ${sql}`);
          } finally {
            await client.query("ROLLBACK");
          }
        });
      }
    }
    await assert.rejects(() => svc(tenant.userId, client => client.query(
      `SELECT app.f25_append_id_consent($1,$2,$3,$4)`, [documentId, ORG_ID, own.contact_id, own.lease_id])),
      error => sqlStateForLog(error) === "23514");
    // Refreshing only the mutable acceptance timestamps cannot manufacture a new photo revision.
    await assert.rejects(() => svc(tenant.userId, async client => {
      await client.query(`UPDATE identity_documents SET consent_accepted_at = now(), consented_at = now() WHERE id = $1`, [documentId]);
      await client.query(`SELECT app.f25_append_id_consent($1,$2,$3,$4)`, [documentId, ORG_ID, own.contact_id, own.lease_id]);
    }), error => sqlStateForLog(error) === "23514");
    assert.ok(JSON.stringify(await evidence(documentId)) === JSON.stringify(revisions), "all denied mutations leave the evidence intact");
  });

  const otherTenant = session(USERS.tenant, ORG2_ID);
  const otherParty = await party(otherTenant.userId, otherTenant.orgId);
  const otherInput = await submission(otherTenant, otherParty);
  await t.test("F25-AC4: validated append rejects inconsistent and duplicate accepted revisions", async () => {
    // Exercise the function in the real acceptance transaction, where freshness alone cannot reject a bad append.
    const append = `SELECT app.f25_append_id_consent($1,$2,$3,$4)`;
    await assert.rejects(() => svc(otherTenant.userId, async client => {
      const id = await saveIdCheck(client, {
        orgId: otherTenant.orgId, contactId: otherParty.contact_id, leaseId: otherParty.lease_id,
        createdBy: otherTenant.userId, docType: "tw_national_id", number: otherInput.number,
        photos: slots.map(slot => ({ slot, ...photo() })),
        noticeSha: otherInput.noticeSha, fullTextSha: otherInput.fullTextSha, uploadTextSha: otherInput.uploadTextSha,
      });
      const args = [id, otherTenant.orgId, otherParty.contact_id, otherParty.lease_id];
      for (const [index, wrong] of [[1, ORG_ID], [2, own.contact_id], [3, own.lease_id]] as const) {
        await client.query("SAVEPOINT mismatch");
        const inconsistent = [...args];
        inconsistent[index] = wrong;
        await assert.rejects(() => client.query(append, inconsistent), error => sqlStateForLog(error) === "23514");
        await client.query("ROLLBACK TO SAVEPOINT mismatch");
        await client.query("RELEASE SAVEPOINT mismatch");
      }
      await client.query("SAVEPOINT invalid_actor");
      await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [USERS.tenant2]);
      await assert.rejects(() => client.query(append, args), error => sqlStateForLog(error) === "23514");
      await client.query("ROLLBACK TO SAVEPOINT invalid_actor");
      await client.query("RELEASE SAVEPOINT invalid_actor");
      await client.query("SAVEPOINT invalid_projection");
      await client.query(`UPDATE identity_documents SET consent_notice_sha = NULL WHERE id = $1`, [id]);
      await assert.rejects(() => client.query(append, args), error => sqlStateForLog(error) === "23514");
      await client.query("ROLLBACK TO SAVEPOINT invalid_projection");
      await client.query("RELEASE SAVEPOINT invalid_projection");
      await client.query("SAVEPOINT incomplete_revision");
      await client.query(`DELETE FROM identity_document_photos WHERE document_id = $1 AND slot = 'selfie'`, [id]);
      await assert.rejects(() => client.query(append, args), error => sqlStateForLog(error) === "23514");
      await client.query("ROLLBACK TO SAVEPOINT incomplete_revision");
      await client.query("RELEASE SAVEPOINT incomplete_revision");
      await client.query(append, args);
      const created = await client.query(`SELECT id FROM public.id_document_consents WHERE document_id = $1`, [id]);
      assert.equal(created.rows.length, 1);
      // Unique revision key rejects a second call even within the same transaction.
      await client.query(append, args);
    }), error => sqlStateForLog(error) === "23505");
    const rolledBack = await query(`SELECT id FROM public.id_document_consents WHERE lease_id = $1`, [otherParty.lease_id]);
    assert.equal(rolledBack.rows.length, 0);
  });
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
        await assert.rejects(() => finalizeTenantId(otherTenant, otherInput),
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

  await t.test("F25-AC5: due photo purge and hard document deletion preserve consent evidence", async () => {
    await acknowledge(otherTenant, otherParty.lease_id);
    await submitTenantId(otherTenant, otherInput);
    const kept = await document(otherParty.lease_id);
    const keptEvidence = await evidence(kept);
    assert.equal(keptEvidence.length, 1);
    await query(`UPDATE leases SET status = 'ended', start_date = current_date - 800,
                 end_date = current_date - 400, terminated_on = current_date - 400, deposit_settled_at = NULL
                 WHERE id = $1`, [own.lease_id]);
    await setPurgeMode("off");
    const beforeAudit = await auditCount();
    assert.equal((await runDueIdDocuments()).disabled, true);
    await assert.rejects(() => svc(null, client => client.query(`SELECT * FROM public.purge_due_identity_documents(1000)`)), denied);
    assert.equal(await auditCount(), beforeAudit);
    assert.deepEqual(await evidence(documentId), revisions);

    await setPurgeMode("dry_run");
    const beforePreview = await auditCount();
    const preview = await runDueIdDocuments(1000);
    assert.equal(preview.dryRun, true);
    assert.ok(preview.wouldDelete >= 1);
    await assert.rejects(() => svc(null, client => client.query(`SELECT * FROM public.purge_due_identity_documents(1000)`)), denied);
    assert.equal(await auditCount(), beforePreview + 1, "main's preview writes its counts-only summary");
    assert.deepEqual(await evidence(documentId), revisions);

    await setPurgeMode("on");
    const beforeExplicit = await auditCount();
    const explicitPreview = await runDueIdDocuments(1000, 1, true);
    assert.equal(explicitPreview.dryRun, true);
    assert.equal(await auditCount(), beforeExplicit + 1);
    const purged = await runDueIdDocuments(1000);
    assert.ok(purged.documents >= 1);
    const photosGone = await query<{ gone: boolean }>(
      `SELECT NOT EXISTS (SELECT 1 FROM identity_document_photos WHERE document_id = $1)
          AND NOT EXISTS (SELECT 1 FROM id_document_objects WHERE path LIKE '%' || $1::text || '/%')
          AND NOT EXISTS (SELECT 1 FROM id_document_wm_objects WHERE path LIKE '%' || $1::text || '/%') AS gone`, [documentId]);
    assert.equal(photosGone.rows[0].gone, true, "due photo data was actually purged");
    assert.deepEqual(await evidence(documentId), revisions, "photo purge must preserve each accepted revision");
    const audit = await query<{ minimal: boolean }>(
      `SELECT bool_and(old_row IS NULL AND new_row IS NULL AND reason IS NULL
                       AND changed_cols IS NULL AND context_targets IS NULL) AS minimal
         FROM audit_log WHERE org_id = $1 AND table_name = 'identity_documents' AND row_id = $2`,
      [tenant.orgId, documentId],
    );
    assert.equal(audit.rows[0].minimal, true, "F09 retains only minimized document audit alongside F25 evidence");
    assert.deepEqual(await evidence(kept), keptEvidence);
    await runDueIdDocuments(1000);
    assert.deepEqual(await evidence(documentId), revisions);
    await withClient(async client => {
      await client.query("BEGIN");
      try {
        await client.query(`SELECT set_config('app.allow_id_access_log_delete', $1, true)`, [documentId]);
        await client.query(`DELETE FROM identity_documents WHERE id = $1`, [documentId]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    });
    assert.equal((await query(`SELECT id FROM identity_documents WHERE id = $1`, [documentId])).rows.length, 0);
    assert.deepEqual(await evidence(documentId), revisions, "hard document deletion preserves every evidence field");
  });
});
