// TEN-60-AC7 / MGT-158-AC20, Round 22 Q4, R22-BELL-DOCCHECK.
// Integrator only: disposable seeded DB, all synthetic fixtures rolled back. No real outbound.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import type { Client } from "pg";
import { withClient } from "./db";
import { disposableDbUrl } from "./test-disposable-db";
import { ORG_ID, ORG2_ID } from "./ids";
import { buildStoredConsent } from "./consent";
import { insertTestAuthSession } from "./test-auth-session";
import { EsignFlowV3 } from "./esign/v3";
import { EsignFlow } from "./esign/flow";
import { EsignRepo, type TransactionRunner } from "./esign/repo";
import type { Version } from "./esign/rules";
import type { Session } from "./types";
import { centerCopy } from "../i18n/lanes/notification-center";
import { notificationAgo } from "../lib/notification-ago";
import * as mail from "./mail";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
process.env.ESIGN_ENABLED = "true";
const KIND = "esign_document_checked";
let realMailCalls = 0;
mail.useEmailBinding({ send: async () => { realMailCalls++; throw new Error("Real mail forbidden"); } } as never);
const fetchBefore = globalThis.fetch;
globalThis.fetch = (async () => { throw new Error("External HTTP forbidden"); }) as typeof fetch;
test.after(() => { globalThis.fetch = fetchBefore; mail.useEmailBinding(null); });
const OUTBOUND = ["app.b028_notification_events", "app.b028_notification_event_recipients", "app.b028_delivery_attempts", "app.b028_delivery_attempt_events",
  "app.b028_recipient_claims", "app.b033_push_reservations", "app.b033_push_fallbacks", "app.b037_rent_push_claims", "app.b038_repair_pushes",
  "app.b013_repair_event_outbox", "app.usage_events", "public.line_push_usage", "public.notifications", "public.deliveries", "public.email_log"];

async function setup(c: Client, options: { foreign?: boolean; pair?: "owner_tenant" | "company_tenant"; legacy?: boolean } = {}) {
  await c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"esign":true,"brand_v2":true,"brand_v3":true,"esign_bell":true,"notification_center_v2":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  await c.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key IN ('notification_center_v2','id_sign_gate_v2')`, [ORG_ID]);
  await c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"id_sign_gate_v2":true}'::jsonb, settings=coalesce(settings,'{}'::jsonb) || '{"collect_id":false,"require_id_before_sign":false}'::jsonb WHERE id=$1`, [ORG_ID]);
  const run: TransactionRunner = async (actor, work) => {
    await c.query(`SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','service_role',true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)`, [actor, ORG_ID]);
    await c.query("SET LOCAL ROLE service_role");
    try { return await work(c); } finally { await c.query("RESET ROLE").catch(() => undefined); }
  };
  const user = async (kind: "staff" | "tenant" | "owner") => {
    const id = randomUUID(), email = `${id}@example.com`;
    await c.query(`INSERT INTO auth.users(id,email,email_confirmed_at,last_sign_in_at,raw_user_meta_data,role,aud) VALUES($1,$2,now(),now(),'{}','authenticated','authenticated')`, [id, email]);
    await c.query(`INSERT INTO profiles(id,display_name) VALUES($1,'Bell 2 fixture') ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name`, [id]);
    const session: Session = { userId: id, sessionId: await insertTestAuthSession(c, id), orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live",
      kind, role: kind === "staff" ? "admin" : null, email, name: "Bell 2 fixture", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("reconsent") };
    return { id, email, session };
  };
  const admin = await user("staff"), tenant = await user("tenant"), owner = await user("owner"), other = await user("tenant");
  await c.query(`INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')`, [ORG_ID, admin.id]);
  const property = randomUUID(), unit = randomUUID(), lease = randomUUID();
  await c.query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Bell 2 物件','TW','TWD','Asia/Taipei')`, [property, ORG_ID]);
  await c.query(`INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'2F')`, [unit, ORG_ID, property]);
  await c.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$4,$4,'2032-01-01','2033-01-31','TWD',0)`, [lease, ORG_ID, property, unit]);
  const contacts: Record<string, string> = {};
  for (const [u, kind] of [[tenant, "tenant"], [other, "tenant"], [owner, "owner"]] as const) {
    const id = randomUUID(); contacts[u.id] = id;
    await c.query(`INSERT INTO contacts(id,org_id,display_name,email,user_id,is_tenant,is_owner) VALUES($1,$2,'Bell 2 fixture',$3,$4,$5,$6)`, [id, ORG_ID, u.email, u.id, kind === "tenant", kind === "owner"]);
    if (kind === "tenant") await c.query(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4::lease_party_role)`, [ORG_ID, lease, id, u.id === tenant.id ? "primary" : "co_tenant"]);
    else await c.query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,current_date-1)`, [ORG_ID, property, id]);
  }
  const repo = new EsignRepo({ check: async () => true }, run, () => true);
  const flow = new EsignFlowV3({ run, enabled: () => true }); // No mail dependency.
  const doc = await PDFDocument.create(); doc.addPage(); const pdf = new Uint8Array(await doc.save());
  let sent: { caseId: string; versionId: string };
  if (options.legacy) {
    const caseId = randomUUID(), versionId = randomUUID(), at = new Date().toISOString();
    await repo.createCase(admin.session, { caseId, versionId, leaseId: lease, body: "Bell 2 legacy", pdfBytes: pdf,
      signers: [{ id: tenant.id, role: "tenant", email: tenant.email, documentCheckRequired: true }, { id: owner.id, role: "owner", email: owner.email, documentCheckRequired: true }], order: "parallel" });
    await repo.apply(admin.session, caseId, { type: "send", versionId, at, termsVersion: "esign-explicit-v1", presumedConsentDeadline: new Date(Date.now() + 86_400_000).toISOString() });
    sent = { caseId, versionId };
  } else {
    sent = await flow.send(admin.session, { leaseId: lease, pair: options.pair ?? "owner_tenant", pdf,
      foreign: options.foreign === false ? [] : [contacts[tenant.id], contacts[owner.id], admin.id] });
  }
  const notices = async () => (await c.query(`SELECT n.id,n.subject_user_id,n.created_tx_id::text,e.kind,r.principal_user_id,r.persona
    FROM app.b001s3_esign_notices n JOIN app.b028_center_events e ON e.esign_notice_id=n.id AND e.org_id=n.org_id
    JOIN app.b028_center_recipients r ON r.event_id=e.id AND r.org_id=e.org_id WHERE n.version_id=$1 AND n.kind=$2 ORDER BY r.principal_user_id`, [sent.versionId, KIND])).rows;
  const version = async () => (await c.query<{ state: Version }>("SELECT state FROM esign_versions WHERE id=$1", [sent.versionId])).rows[0].state;
  const finishIdentity = async (s: Session) => {
    await flow.step(s, { type: "consent", ...sent });
    const at = new Date().toISOString();
    await repo.apply(s, sent.caseId, { type: "issue_identity", versionId: sent.versionId, signerId: s.userId, at, method: "email",
      expiresAt: new Date(Date.now() + 600_000).toISOString(), attemptCap: 5, day: at.slice(0, 10) });
    await repo.recordEmailStep(s, sent.caseId, { versionId: sent.versionId, signerId: s.userId, response: "synthetic", at });
  };
  const complete = (id: string) => flow.step(admin.session, { type: "document", ...sent, signerId: id, documentType: "passport" });
  const write = (id: string, org = ORG_ID, versionId = sent.versionId) => run(admin.id, async conn =>
    (await conn.query<{ n: number }>("SELECT app.b001s3_bell_document_checked($1,$2,$3) n", [org, versionId, id])).rows[0].n);
  const attempt = async (work: () => Promise<unknown>) => {
    await c.query("SAVEPOINT bell_attempt");
    try { await work(); return null; } catch (e) { return e as Error & { code?: string; reason?: string }; }
    finally { await c.query("ROLLBACK TO SAVEPOINT bell_attempt"); }
  };
  const rows = (s: Session, mark: string | null = null) => run(s.userId, async conn =>
    (await conn.query(`SELECT * FROM app.b064_center_session($1,$1,'live',$2,$3,$4,$5,NULL) WHERE recipient_id IS NOT NULL`, [ORG_ID, s.sessionId, s.kind, s.role, mark])).rows);
  const outbound = async () => {
    const counts: Record<string, number> = {};
    for (const table of OUTBOUND) counts[table] = (await c.query<{ n: number }>(`SELECT count(*)::int n FROM ${table}`)).rows[0].n;
    return counts;
  };
  return { c, run, repo, flow, sent, admin, tenant, owner, other, lease, contacts, complete, write, attempt, notices, rows, version, finishIdentity, outbound };
}
async function rolledBack(work: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>, options: Parameters<typeof setup>[1] = {}) {
  await withClient(async c => { await c.query("BEGIN"); try { await work(await setup(c, options)); } finally { await c.query("ROLLBACK"); } });
}

// Also a behavioral red-on-base witness: every import above exists at 804b6cc1.
// It never calls the new RPC directly, so the base fails on the missing row, not a missing function.
test("TEN-60-AC7: document completion reaches the bell writer", async () => rolledBack(async f => {
  await f.complete(f.tenant.id);
  assert.equal((await f.notices()).length, 1, "B001S3BELL2-RED: document completion emitted no signer notice");
}));

for (const role of ["tenant", "owner"] as const) test(`TEN-60-AC7: archived ${role} contact does not block document completion`, async () => rolledBack(async f => {
  const signer = f[role];
  await f.c.query("UPDATE contacts SET archived_at=now() WHERE id=$1 AND org_id=$2", [f.contacts[signer.id], ORG_ID]);
  await f.complete(signer.id);
  await f.c.query("SET CONSTRAINTS ALL IMMEDIATE");
  const check = (await f.version()).signers.find(s => s.id === signer.id)?.foreignDocumentCheck;
  assert.ok(check, "document check persists when the signer contact no longer resolves");
  assert.equal(check.documentType, "passport");
  assert.deepEqual(await f.notices(), [], "no document-check bell row is written for an archived contact");
  assert.equal(await f.write(signer.id), 0, "unresolved recipient is a no-op");
}));

for (const role of ["tenant", "owner"] as const) test(`TEN-60-AC7: ${role} completion writes exactly one row in the document transaction; title/sub-line/version destination`, async () => {
  await rolledBack(async f => {
    const signer = f[role];
    assert.deepEqual(await f.notices(), [], "send emits only the existing requested kind");
    await f.finishIdentity(signer.session);
    assert.deepEqual(await f.notices(), [], "consent and identity are not document completion");
    assert.equal((await f.version()).signers.find(s => s.id === signer.id)?.status, "pending_review");
    assert.equal((await f.attempt(() => f.write(signer.id)))?.code, "23514", "cannot notify before a document check");
    const before = await f.outbound(), mailBefore = realMailCalls;
    await f.complete(signer.id);
    await f.c.query("SET CONSTRAINTS ALL IMMEDIATE"); // Exercise deferred source and recipient checks before rollback.
    const notices = await f.notices();
    assert.equal(notices.length, 1, "B001S3BELL2-RED: completion did not write one signer bell row");
    assert.equal(notices[0].subject_user_id, signer.id);
    assert.equal(notices[0].principal_user_id, signer.id);
    assert.equal(notices[0].persona, role);
    assert.equal(notices[0].created_tx_id, (await f.c.query("SELECT txid_current()::text id")).rows[0].id);
    const state = (await f.version()).signers.find(s => s.id === signer.id)!;
    assert.equal(state.status, "pending_review", "step 3 is available; completion never skips review");
    assert.ok(state.foreignDocumentCheck);
    const view = await f.flow.signerView(signer.session, f.sent.caseId, f.sent.versionId);
    assert.equal(view.status, "pending_review"); assert.equal(view.documentCheckPending, false);
    assert.equal(await f.write(signer.id), 0, "idempotent per signer/version");
    assert.match((await f.attempt(() => f.complete(signer.id)))?.message ?? "", /Document check already recorded/);
    assert.equal((await f.notices()).length, 1);
    const row = (await f.rows(signer.session)).find(r => r.kind === KIND);
    assert.ok(row);
    assert.equal(centerCopy("zh-TW").kinds[row.kind as keyof ReturnType<typeof centerCopy>["kinds"]], "證件已核對完成，請繼續簽署");
    assert.equal(`${row.place}・${notificationAgo(String(row.occurred_at), new Date(new Date(row.occurred_at).getTime() + 3_600_000), row.org_timezone, "zh-TW")}`, "Bell 2 物件・1 小時前");
    const opened = (await f.rows(signer.session, row.recipient_id))[0];
    assert.equal(opened.dest_kind, "esign"); assert.equal(opened.dest_ref, f.sent.versionId); assert.equal(opened.dest_lease, f.lease);
    for (const u of [f.admin, f.other, role === "tenant" ? f.owner : f.tenant]) {
      assert.ok(!(await f.rows(u.session)).some(r => r.kind === KIND), "only the checked signer reads it");
      assert.deepEqual(await f.rows(u.session, row.recipient_id), [], "other users cannot open that row");
    }
    assert.deepEqual(await f.outbound(), before); assert.equal(realMailCalls, mailBefore);
    await new EsignFlow({ enabled: () => true, run: f.run }).pdf(signer.session, f.sent.caseId, f.sent.versionId, false, 1);
    await f.flow.step(signer.session, { type: "review", ...f.sent });
    assert.equal((await f.notices()).length, 1, "review does not emit another document bell");
    // A second signer has its own independent uniqueness key.
    const second = role === "tenant" ? f.owner : f.tenant;
    await f.complete(second.id);
    assert.equal((await f.notices()).length, 2);
    assert.equal(await f.write(second.id), 0);
    assert.deepEqual(await f.outbound(), before);
  });
});

test("TEN-60-AC7: the document save and bell both roll back; a failed writer rolls back the completion", async () => rolledBack(async f => {
  await f.c.query("SAVEPOINT whole_completion");
  await f.complete(f.tenant.id);
  assert.equal((await f.notices()).length, 1);
  await f.c.query("ROLLBACK TO SAVEPOINT whole_completion");
  assert.deepEqual(await f.notices(), []);
  assert.equal((await f.version()).signers.find(s => s.id === f.tenant.id)?.foreignDocumentCheck, undefined);
  // Inject a writer failure at the existing owner-only source table, not in application code.
  await f.c.query(`CREATE FUNCTION pg_temp.reject_bell2() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic bell failure'; END $$`);
  await f.c.query(`CREATE TRIGGER bell2_failure BEFORE INSERT ON app.b001s3_esign_notices FOR EACH ROW WHEN (NEW.kind='esign_document_checked') EXECUTE FUNCTION pg_temp.reject_bell2()`);
  assert.match((await f.attempt(() => f.complete(f.tenant.id)))?.message ?? "", /synthetic bell failure/);
  assert.equal((await f.version()).signers.find(s => s.id === f.tenant.id)?.foreignDocumentCheck, undefined);
  assert.deepEqual(await f.notices(), []);
}));

test("TEN-60-AC7: esign_bell OFF/missing/non-boolean and non-3.0 org are no-ops, and existing rows are hidden", async () => rolledBack(async f => {
  await f.complete(f.owner.id);
  for (const flags of [{ esign_bell: false }, { esign_bell: null }, { esign_bell: "true" }, { esign_bell: true, brand_v3: false }]) {
    await f.c.query("SAVEPOINT flag_case");
    await f.c.query("UPDATE organizations SET feature_flags=feature_flags || $2::jsonb WHERE id=$1", [ORG_ID, JSON.stringify(flags)]);
    assert.equal(await f.write(randomUUID(), ORG_ID, randomUUID()), 0, "OFF before source lookup");
    if (!("brand_v3" in flags)) await f.complete(f.tenant.id);
    assert.equal((await f.notices()).length, 1);
    assert.ok(!(await f.rows(f.owner.session)).some(r => r.kind === KIND));
    await f.c.query("ROLLBACK TO SAVEPOINT flag_case");
  }
  await f.c.query("UPDATE organizations SET feature_flags=feature_flags-'esign_bell' WHERE id=$1", [ORG_ID]);
  await f.complete(f.tenant.id);
  assert.equal((await f.notices()).length, 1);
}));

test("TEN-60-AC7: company and non-foreign document checks produce no notice", async () => {
  await rolledBack(async f => { await f.complete(f.tenant.id); assert.deepEqual(await f.notices(), []); }, { foreign: false });
  await rolledBack(async f => { await f.complete(f.admin.id); assert.deepEqual(await f.notices(), []); }, { pair: "company_tenant" });
});

test("TEN-60-AC7: legacy version on a 3.0 org never receives the new notice", async () => rolledBack(async f => {
  await f.repo.apply(f.admin.session, f.sent.caseId, { type: "check_foreign_document", versionId: f.sent.versionId,
    signerId: f.tenant.id, at: new Date().toISOString(), documentType: "passport" });
  assert.equal(await f.write(f.tenant.id), 0);
  assert.deepEqual(await f.notices(), []);
  const legacyError = await f.attempt(() => f.complete(f.owner.id));
  assert.match(legacyError?.reason ?? legacyError?.message ?? "", /Use the 3.0 signing path/);
}, { legacy: true }));

test("TEN-60-AC7: writer is service-only and refuses wrong org/signer; forged recipient rolls back", async () => rolledBack(async f => {
  await f.c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"brand_v2":true,"brand_v3":true,"esign_bell":true}'::jsonb WHERE id=$1`, [ORG2_ID]);
  assert.equal((await f.attempt(() => f.write(f.tenant.id, ORG2_ID)))?.code, "23514");
  assert.equal((await f.attempt(() => f.write(randomUUID())))?.code, "23514");
  for (const role of ["anon", "authenticated"]) {
    assert.equal((await f.attempt(async () => { await f.c.query(`SET LOCAL ROLE ${role}`); await f.c.query("SELECT app.b001s3_bell_document_checked($1,$2,$3)", [ORG_ID, f.sent.versionId, f.tenant.id]); }))?.code, "42501");
  }
  await f.complete(f.tenant.id);
  const error = await f.attempt(() => f.c.query(`INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,contact_id)
    SELECT $1,e.id,'tenant',$3,$4 FROM app.b028_center_events e JOIN app.b001s3_esign_notices n ON n.id=e.esign_notice_id
    WHERE n.version_id=$2 AND n.kind='esign_document_checked'`, [ORG_ID, f.sent.versionId, f.other.id, f.contacts[f.other.id]]));
  assert.equal(error?.code, "23514");
  assert.equal((await f.notices()).length, 1);
}));


test("TEN-60-AC7: object and void do not call the document writer", async () => {
  await rolledBack(async f => {
    await f.flow.step(f.tenant.session, { type: "object", ...f.sent });
    assert.deepEqual(await f.notices(), []);
  });
  await rolledBack(async f => {
    await f.flow.step(f.admin.session, { type: "void", ...f.sent, reason: "Synthetic cancellation" });
    assert.deepEqual(await f.notices(), []);
  });
});

test("TEN-60-AC7: the same signer receives a fresh notice for a replacement version", async () => rolledBack(async f => {
  await f.complete(f.tenant.id);
  await f.flow.step(f.admin.session, { type: "void", ...f.sent, reason: "Synthetic replacement" });
  const doc = await PDFDocument.create(); doc.addPage();
  const replacement = await f.flow.send(f.admin.session, { leaseId: f.lease, pair: "owner_tenant", pdf: new Uint8Array(await doc.save()), foreign: [f.contacts[f.tenant.id]] });
  assert.notEqual(replacement.versionId, f.sent.versionId);
  await f.flow.step(f.admin.session, { type: "document", ...replacement, signerId: f.tenant.id, documentType: "residence_permit" });
  assert.equal(await f.write(f.tenant.id, ORG_ID, replacement.versionId), 0);
  const versions = (await f.c.query<{ version_id: string }>(`SELECT version_id FROM app.b001s3_esign_notices WHERE org_id=$1 AND subject_user_id=$2 AND kind=$3`, [ORG_ID, f.tenant.id, KIND])).rows;
  assert.deepEqual(versions.map(r => r.version_id).sort(), [f.sent.versionId, replacement.versionId].sort());
  await f.c.query("SET CONSTRAINTS ALL IMMEDIATE");
}));
