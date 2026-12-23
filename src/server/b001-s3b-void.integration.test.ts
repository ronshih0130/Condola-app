// MGT-158-AC25 / TEN-60-AC9; PR-080 V1–V5. Disposable DB only.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { ORG_ID, ORG2_ID } from "./ids";
import { resetAndSeed } from "./seed";
import { EsignRepo, type TransactionRunner } from "./esign/repo";
import {
  paperContractFile3, paperContractView3, recordPaperContract3,
  voidPaperContract3, paperVoidHistory3, runPaperStageSweep, stagePaperFile3,
} from "./paper-contract-v3";
import { governCustomRole } from "./b017-custom-role-governance";
import type { Session } from "./types";
import { signLease, simulateTenantSignature, recordPayment } from "./domain";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
process.env.ESIGN_ENABLED = "true";
const sha = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const code = (e: unknown) => (e as { code?: string }).code;
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let c: Client;

test.before(async () => {
  clone = await cloneTestDatabase();
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try { process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex"); await resetAndSeed(); }
  catch (error) { await clone?.cleanup(); throw error; }
  finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
  c = new Client({ connectionString: process.env.DATABASE_URL }); await c.connect();
  await c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"brand_v2":true,"brand_v3":true,"paper_contract_v3":true,"esign":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  await org2(`{"brand_v2":true,"brand_v3":true,"paper_contract_v3":true,"esign":true}`);
  await idGate(false);
  await c.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='usage_events'`, [ORG_ID]);
  await c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"usage_events":true}'::jsonb WHERE id=$1`, [ORG_ID]);
});
test.after(async () => { await c?.end(); await clone?.cleanup(); });

/** Replace ORG2's brand / paper / e-sign flags. */
async function org2(flags: string) {
  await c.query(`UPDATE organizations SET feature_flags=(feature_flags - 'paper_contract_v3' - 'brand_v2' - 'brand_v3' - 'esign') || $2::jsonb WHERE id=$1`, [ORG2_ID, flags]);
}
/** The legacy ID gate is on by default (flag OFF ⇒ ID required); `false` turns it off for ORG_ID through id_sign_gate_v2. */
async function idGate(required: boolean) {
  await c.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',$1::boolean,'allowed_org_ids',jsonb_build_array($2::text)) WHERE key='id_sign_gate_v2'`, [!required, ORG_ID]);
  await c.query(`UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object('id_sign_gate_v2',$1::boolean) WHERE id=$2`, [!required, ORG_ID]);
}

// ---------- fixtures ----------
const PDF = (tag = "x") => Buffer.from(`%PDF-1.4\n${tag}\n%%EOF\n`);
async function user(tag: string) {
  const id = randomUUID();
  await c.query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,role,aud) VALUES($1,$2,'{}'::jsonb,now(),'authenticated','authenticated')`, [id, `b001s3b.${tag}.${id}@example.test`]);
  return id;
}
async function sessionRow(userId: string) {
  const id = randomUUID();
  await c.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`, [id, userId, sha(randomUUID())]);
  return id;
}
async function session(userId: string, kind: Session["kind"], role: Session["role"], org = ORG_ID): Promise<Session> {
  return { userId, sessionId: await sessionRow(userId), kind, role, orgId: org, liveOrgId: org, environment: "live",
    locale: "zh-TW", calendar: "gregorian", leaseId: null, email: "synthetic@example.test", name: "Synthetic" } as Session;
}
async function member(role: "admin" | "manager" | "accountant" | "maintenance", org = ORG_ID) {
  const id = await user(role);
  await c.query(`INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3,'active')`, [org, id, role]);
  return session(id, "staff", role, org);
}

type Lease = { lease: string; property: string; tenant: string; tenantContact: string; coTenant: string; occupant: string; owner: string; place: string };
let seq = 0;
/** A fresh lease (status as given) with a primary tenant, a co-tenant, an occupant and a current owner, each a user. */
async function makeLease(status: "draft" | "pending_signature" | "active" = "active", org = ORG_ID, rent = 0): Promise<Lease> {
  const n = ++seq;
  const property = randomUUID(), unit = randomUUID(), lease = randomUUID(), place = `S3b ${n}`;
  await c.query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES ($1,$2,$3,'TW','TWD','Asia/Taipei')`, [property, org, place]);
  await c.query(`INSERT INTO units(id,org_id,property_id,label) VALUES ($1,$2,$3,'1F')`, [unit, org, property]);
  await c.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor,status)
    VALUES ($1,$2,$3,$4,$4,current_date+1,current_date+365,'TWD',$6,$6,$5)`, [lease, org, property, unit, status, rent]);
  const party = async (role: string, tag: string) => {
    const u = await user(tag);
    const contact = (await c.query<{ id: string }>(`INSERT INTO contacts(org_id,is_tenant,display_name,user_id) VALUES($1,true,$2,$3) RETURNING id::text`, [org, `S3b ${tag}`, u])).rows[0].id;
    await c.query(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4)`, [org, lease, contact, role]);
    return { u, contact };
  };
  const t = await party("primary", `t${n}`), co = await party("co_tenant", `co${n}`), occ = await party("occupant", `occ${n}`);
  const owner = await user(`o${n}`);
  const ownerContact = (await c.query<{ id: string }>(`INSERT INTO contacts(org_id,is_owner,display_name,user_id) VALUES($1,true,'S3b owner',$2) RETURNING id::text`, [org, owner])).rows[0].id;
  await c.query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,current_date-30)`, [org, property, ownerContact]);
  return { lease, property, tenant: t.u, tenantContact: t.contact, coTenant: co.u, occupant: occ.u, owner, place };
}
let runOrg = ORG_ID;
const run: TransactionRunner = async (actor, work) => {
  await c.query("BEGIN");
  try {
    await c.query(`SELECT set_config('request.jwt.claim.sub',$1,true), set_config('request.jwt.claim.role','service_role',true), set_config('app.active_org_id',$2,true), set_config('app.env','live',true)`, [actor, runOrg]);
    await c.query("SET LOCAL ROLE service_role");
    const result = await work(c);
    await c.query("COMMIT");
    return result;
  } catch (error) { await c.query("ROLLBACK"); throw error; }
};
const repo = new EsignRepo({ check: async () => true }, run, () => true);
/** A 3.0 owner/tenant signing with every current tenant, through real repository writes and SQL guards. */
async function version(s: Session, l: Lease, send: boolean) {
  const caseId = randomUUID(), versionId = randomUUID(), signBy = new Date(Date.now() + 7 * 86400_000).toISOString();
  runOrg = s.orgId;
  const signers = [];
  for (const [id, role] of [[l.owner, "owner"], [l.tenant, "tenant"], [l.coTenant, "tenant"]] as const) {
    const info = (await c.query<{ email: string; contact: string }>(
      "SELECT lower(u.email::text) email,c.id::text contact FROM auth.users u JOIN contacts c ON c.user_id=u.id AND c.org_id=$2 WHERE u.id=$1", [id, s.orgId])).rows[0];
    signers.push({ id, role, email: info.email, contactId: info.contact, documentCheckRequired: false, identityMethods: ["email" as const] });
  }
  await repo.createCase3(s, { caseId, newCase: true, leaseId: l.lease, versionId, previousVersionId: null, body: "Synthetic",
    pdfBytes: new TextEncoder().encode("%PDF synthetic"), signingPair: "owner_tenant", signBy, signers, pending: [] });
  if (send) await repo.apply(s, caseId, { type: "send", versionId, at: new Date().toISOString(), termsVersion: "esign-explicit-v1", presumedConsentDeadline: signBy });
  return { caseId, versionId };
}
/** Replica-mode raw write (no triggers): emulates states the domain reaches through other slices. */
async function raw(sql: string, params: unknown[] = []) {
  await c.query("BEGIN");
  try { await c.query("SET LOCAL session_replication_role = replica"); await c.query(sql, params); await c.query("COMMIT"); }
  catch (error) { await c.query("ROLLBACK"); throw error; }
}
/** One gateway call as service_role on the test connection, with the claim and scope pins of `s`. */
async function gw(sql: string, params: unknown[], s: Session, opts: { rollback?: boolean; role?: string; setup?: () => Promise<unknown> } = {}) {
  await c.query("BEGIN");
  try {
    if (opts.setup) await opts.setup();
    await c.query(`SELECT set_config('request.jwt.claim.sub',$1,true), set_config('app.active_org_id',$2,true), set_config('app.env',$3,true)`, [s.userId, s.orgId, s.environment]);
    await c.query(`SET LOCAL ROLE ${opts.role ?? "service_role"}`);
    const r = (await c.query(sql, params)).rows[0];
    await c.query(opts.rollback ? "ROLLBACK" : "COMMIT");
    return r?.result ?? r;
  } catch (error) { await c.query("ROLLBACK"); throw error; }
}
async function refused(promise: Promise<unknown>, errcode: string, message?: RegExp) {
  try { await promise; } catch (error) {
    assert.equal(code(error), errcode, String(error));
    if (message) assert.match((error as Error).message, message);
    return;
  }
  assert.fail(`expected ${errcode}`);
}
const stage = (s: Session, l: Lease, name: string, bytes: Buffer, requestId = randomUUID()) =>
  stagePaperFile3(s, { requestId, leaseId: l.lease, fileName: name, bytes: new Uint8Array(bytes) });
async function staged(s: Session, l: Lease, files: [string, Buffer][]) {
  const ids: string[] = [];
  for (const [name, bytes] of files) {
    const r = await stage(s, l, name, bytes);
    assert.ok(r.ok, JSON.stringify(r));
    ids.push((r as { stagedId: string }).stagedId);
  }
  return ids;
}
const today = async () => (await c.query<{ d: string }>(`SELECT (clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date::text d`)).rows[0].d;
const OUTBOUND = ["app.b028_notification_events", "app.b028_delivery_attempts", "app.b028_center_events", "app.b028_center_recipients",
  "app.b033_push_reservations", "app.b001s3_esign_notices", "public.line_push_usage", "public.notifications", "public.deliveries"];
async function outbound() {
  const out: Record<string, number> = {};
  for (const t of OUTBOUND) out[t] = (await c.query<{ n: number }>(`SELECT count(*)::int n FROM ${t}`)).rows[0].n;
  return out;
}
const VOID_SQL = "SELECT app.b001s3b_paper_void($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::uuid,$8::text) result";
const voidArgs = (s: Session, l: Lease, contractId: string, reason: string | null = "更正紙本", requestId = randomUUID()) =>
  [s.orgId, s.liveOrgId, s.environment, s.sessionId, requestId, l.lease, contractId, reason];
async function recorded(s: Session, l: Lease) {
  const stagedIds = await staged(s, l, [["retained.pdf", PDF()]]);
  const form = { requestId: randomUUID(), leaseId: l.lease, signedOn: await today(), stagedIds };
  const r = await recordPaperContract3(s, form); assert.ok(r.ok, JSON.stringify(r));
  const view = await paperContractView3(s, l.lease); assert.ok(view?.contract);
  return { contractId: r.contractId, fileId: view.contract.files[0].id, form };
}
async function signature(l: Lease, signed = false) {
  const id = (await c.query<{ id: string }>(`INSERT INTO lease_signatures(org_id,lease_id,contact_id,signer_role,status,signed_at,document_sha256,consent_text_key)
    VALUES($1,$2,$3,'tenant',$4,CASE WHEN $5 THEN now() END,CASE WHEN $5 THEN repeat('a',64) END,CASE WHEN $5 THEN 'lease.consent' END) RETURNING id::text`,
  [ORG_ID, l.lease, l.tenantContact, signed ? "signed" : "pending", signed])).rows[0].id;
  if (signed) await c.query("INSERT INTO lease_signature_events(org_id,signature_id,event,details) VALUES($1,$2,'signed','{}')", [ORG_ID, id]);
  return id;
}
const voidForm = (l: Lease, contractId: string, reason = "更正紙本") => ({ leaseId: l.lease, contractId, requestId: randomUUID(), reason });
async function leaseState(l: Lease) { return (await c.query("SELECT status::text,esign_status::text,signed_at::text FROM leases WHERE id=$1", [l.lease])).rows[0]; }
async function usage() { return (await c.query("SELECT * FROM app.usage_events ORDER BY id")).rows; }

test("AC25/AC9 V1–V5: void, retained staff history/download, portal removal, replacement and replay", async () => {
  const admin = await member("admin"), manager = await member("manager"), l = await makeLease("draft");
  const sig = await signature(l), old = await recorded(admin, l);
  const before = await leaseState(l), deliveries = await outbound(), bytes = await usage();
  const filesBefore = (await c.query("SELECT count(*)::int n FROM files")).rows[0].n;
  const form = voidForm(l, old.contractId, "更正\n保留原始內容😀");
  const result = await voidPaperContract3(admin, form); assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(await leaseState(l), { ...before, esign_status: "not_sent" });
  assert.equal((await c.query("SELECT status FROM lease_signatures WHERE id=$1", [sig])).rows[0].status, "pending");
  assert.equal((await c.query("SELECT count(*)::int n FROM app.lease_paper_void_signature_snapshots WHERE contract_id=$1", [old.contractId])).rows[0].n, 1);
  assert.ok(bytes.some(r => r.dimension === "stored_bytes"), "storage usage fixture is nonempty");
  assert.deepEqual(await usage(), bytes); assert.deepEqual(await outbound(), deliveries);
  assert.equal((await c.query("SELECT count(*)::int n FROM files")).rows[0].n, filesBefore);
  for (const staff of [admin, manager]) {
    const history = await paperVoidHistory3(staff, l.lease); assert.equal(history?.total, 1);
    assert.equal(history?.items[0].reason, form.reason); assert.equal(history?.items[0].voidedBy.id, admin.userId);
    assert.equal(history?.items[0].signedOn, old.form.signedOn); assert.ok(history?.items[0].recordedAt);
    assert.equal(history?.items[0].uploadedBy?.id, admin.userId, "R22-PAPER-VOID-RECORD uploader comes from the scoped recording audit");
    assert.ok((await paperContractFile3(staff, l.lease, old.fileId))?.bytes.equals(PDF()));
    assert.equal((await paperContractView3(staff, l.lease))?.voidedCount, 1);
    assert.doesNotMatch(JSON.stringify(history), /sha256|digest|content/);
  }
  for (const [id, kind] of [[l.tenant, "tenant"], [l.owner, "owner"]] as const) {
    const portal = await session(id, kind, null);
    const view = await paperContractView3(portal, l.lease);
    assert.equal(view?.contract, null); assert.equal(view?.voidedCount, undefined);
    assert.equal(await paperContractFile3(portal, l.lease, old.fileId), null);
    assert.equal(await paperVoidHistory3(portal, l.lease), null);
  }
  const accountant = await member("accountant");
  assert.equal(await paperVoidHistory3(accountant, l.lease), null);
  assert.equal(await paperContractFile3(accountant, l.lease, old.fileId), null);
  const replay = await voidPaperContract3(admin, form); assert.deepEqual(replay, { ...result, replayed: true });
  assert.deepEqual(await voidPaperContract3(admin, { ...form, reason: "different" }), { ok: false, reason: "conflict" });
  assert.deepEqual(await voidPaperContract3(await member("admin"), form), { ok: false, reason: "conflict" });
  assert.deepEqual(await voidPaperContract3(admin, { ...form, contractId: randomUUID() }), { ok: false, reason: "conflict" });
  assert.deepEqual(await voidPaperContract3(admin, { ...form, leaseId: randomUUID() }), { ok: false, reason: "conflict" });
  assert.deepEqual(await voidPaperContract3(admin, voidForm(l, old.contractId)), { ok: false, reason: "already_voided" });
  const replacement = await recorded(manager, l);
  assert.deepEqual(await voidPaperContract3(admin, form), { ...result, replayed: true });
  const recordReplay = await recordPaperContract3(admin, old.form);
  assert.ok(recordReplay.ok && recordReplay.voided && recordReplay.replayed);
  assert.equal((await paperContractView3(admin, l.lease))?.contract?.id, replacement.contractId);
  assert.equal((await leaseState(l)).signed_at, before.signed_at);
  assert.equal((await c.query("SELECT count(*)::int n FROM invoices WHERE lease_id=$1", [l.lease])).rows[0].n, 1);
  assert.ok((await voidPaperContract3(admin, voidForm(l, replacement.contractId))).ok);
  const page1 = await paperVoidHistory3(manager, l.lease, { limit: 1 }); assert.equal(page1?.total, 2); assert.ok(page1?.next);
  const page2 = await paperVoidHistory3(manager, l.lease, { limit: 1, cursor: page1.next });
  assert.equal(page2?.items[0].contractId, old.contractId); assert.equal(page2?.next, null);
  assert.equal((await c.query("SELECT count(*)::int n FROM app.lease_paper_contracts WHERE lease_id=$1 AND voided_at IS NULL", [l.lease])).rows[0].n, 0);
  const audit = (await c.query("SELECT * FROM audit_log WHERE event_type='paper_contract_voided' AND row_id=$1", [old.contractId])).rows;
  assert.equal(audit.length, 1); assert.ok(!JSON.stringify(audit).includes("保留原始內容"));
  assert.equal(audit[0].reason, null); assert.equal(audit[0].new_row.reasonPresent, true);
  assert.deepEqual(await outbound(), deliveries);
  const abandoned = await makeLease(), [expiredStage] = await staged(admin, abandoned, [["expired.pdf", PDF("expired")]]);
  await raw("UPDATE app.lease_paper_staged_files SET created_at=now()-interval '25 hours' WHERE id=$1", [expiredStage]);
  await c.query(`INSERT INTO platform_settings(key,value) VALUES('paper_stage_sweep','{"enabled":true,"mode":"delete"}')`);
  try {
    const sweep = await runPaperStageSweep("delete") as { deleted: number };
    assert.ok(sweep.deleted >= 1, "sweep exercised a real expired staging row");
    assert.ok(await paperContractFile3(manager, l.lease, old.fileId));
    assert.equal((await paperVoidHistory3(manager, l.lease))?.total, 2);
  } finally { await c.query("DELETE FROM platform_settings WHERE key='paper_stage_sweep'"); }
});

test("AC25 reason rule: exact code points, U+3000, whitespace and no truncation in TS and SQL", async () => {
  const admin = await member("admin"), l = await makeLease(), old = await recorded(admin, l);
  for (const reason of [null, "", " \t\r\n", "\u3000", "\u00a0\u2000\ufeff", "😀".repeat(2001)]) {
    assert.equal((await gw(VOID_SQL, voidArgs(admin, l, old.contractId, reason), admin)).status, "invalid");
    assert.deepEqual(await voidPaperContract3(admin, voidForm(l, old.contractId, reason as string)), { ok: false, reason: "invalid" });
  }
  const reason = "😀".repeat(1999) + "\n";
  assert.ok((await voidPaperContract3(admin, voidForm(l, old.contractId, reason))).ok);
  assert.equal((await paperVoidHistory3(admin, l.lease))?.items[0].reason, reason);
});

test("AC25 native-role/session/scope matrix, direct SQL repeats admission and table/EXECUTE ACLs", async () => {
  const admin = await member("admin"), l = await makeLease(), old = await recorded(admin, l);
  for (const role of ["manager", "accountant", "maintenance"] as const) {
    const s = await member(role);
    await refused(gw(VOID_SQL, voidArgs(s, l, old.contractId), s), "42501");
  }
  for (const mutation of ["UPDATE org_members SET status='suspended' WHERE user_id=$1", "UPDATE org_members SET role='manager' WHERE user_id=$1", "UPDATE auth_sessions SET revoked_at=now() WHERE user_id=$1",
    "UPDATE auth_sessions SET expires_at=now()-interval '1 second' WHERE user_id=$1"]) {
    const s = await member("admin"); await c.query(mutation, [s.userId]);
    await refused(gw(VOID_SQL, voidArgs(s, l, old.contractId), s), "42501");
  }
  for (const [id, kind] of [[l.tenant, "tenant"], [l.owner, "owner"]] as const) {
    const portal = await session(id, kind, null);
    await refused(gw(VOID_SQL, voidArgs(portal, l, old.contractId), portal), "42501");
  }
  const other = await member("admin", ORG2_ID);
  assert.equal((await gw(VOID_SQL, voidArgs(other, l, old.contractId), other)).status, "not_found");
  await refused(gw(VOID_SQL, voidArgs(admin, l, old.contractId), { ...admin, userId: other.userId }), "42501");
  await refused(gw(VOID_SQL, voidArgs({ ...admin, liveOrgId: ORG2_ID }, l, old.contractId), admin), "42501");
  await refused(gw(VOID_SQL, voidArgs({ ...admin, environment: "sandbox" }, l, old.contractId), admin), "42501");
  for (const role of ["anon", "authenticated"]) await refused(gw(VOID_SQL, voidArgs(admin, l, old.contractId), admin, { role }), "42501");
  for (const role of ["anon", "authenticated", "service_role"]) {
    for (const sql of ["SELECT * FROM app.lease_paper_void_signature_snapshots", "DELETE FROM app.lease_paper_void_signature_snapshots"]) {
      await refused(gw(sql, [], admin, { role }), "42501");
    }
  }
  assert.equal((await leaseState(l)).esign_status, "fully_signed");
});

test("V2/V4 attribution: pre-paper click-signed row and latest event by id refuse atomically", async () => {
  const admin = await member("admin");
  for (const conflict of ["click", "declined", "wrong-contract", "wrong-consent"] as const) {
    const l = await makeLease(), sig = await signature(l, conflict === "click"), old = await recorded(admin, l);
    if (conflict === "declined" || conflict === "wrong-contract") await c.query(`INSERT INTO lease_signature_events(org_id,signature_id,event,details,occurred_at)
      VALUES($1,$2,$3,$4,'2000-01-01')`, [ORG_ID, sig, conflict === "declined" ? "declined" : "signed", { medium: "paper_v3", contractId: randomUUID() }]);
    if (conflict === "wrong-consent") await c.query("UPDATE lease_signatures SET consent_text_key='lease.consent' WHERE id=$1", [sig]);
    assert.deepEqual(await voidPaperContract3(admin, voidForm(l, old.contractId)), { ok: false, reason: "state_conflict" });
    assert.equal((await leaseState(l)).esign_status, "fully_signed");
    assert.equal((await c.query("SELECT count(*)::int n FROM app.lease_paper_void_signature_snapshots WHERE contract_id=$1", [old.contractId])).rows[0].n, 0);
  }
});

// Spec-Change: MGT-158-AC25 (CoS 2026-12-22): an imported lease is voidable now; its own test follows.
test("V4 ended, archived ancestry and wrong signing summary refuse without mutation", async () => {
  const admin = await member("admin");
  for (const sql of ["UPDATE leases SET status='ended' WHERE id=$1", "UPDATE leases SET status='terminated' WHERE id=$1", "UPDATE leases SET status='cancelled' WHERE id=$1",
    "UPDATE leases SET esign_status='not_sent' WHERE id=$1", "UPDATE properties SET archived_at=now() WHERE id=(SELECT property_id FROM leases WHERE id=$1)",
    "UPDATE units SET archived_at=now() WHERE id=(SELECT unit_id FROM leases WHERE id=$1)"]) {
    const l = await makeLease(), old = await recorded(admin, l); await c.query(sql, [l.lease]);
    const before = await leaseState(l);
    assert.deepEqual(await voidPaperContract3(admin, voidForm(l, old.contractId)), { ok: false, reason: "state_conflict" });
    assert.deepEqual(await leaseState(l), before);
  }
});

test("AC25 imported: an admin voids a wrong file, the lease stays imported, and tenant and owner get nothing", async () => {
  const admin = await member("admin"), manager = await member("manager"), l = await makeLease();
  await c.query("UPDATE leases SET esign_status='imported' WHERE id=$1", [l.lease]);
  const row = async () => (await c.query("SELECT to_jsonb(l) AS row FROM leases l WHERE id=$1", [l.lease])).rows[0].row;
  const sig = await signature(l), old = await recorded(admin, l), before = await leaseState(l), whole = await row(), out = await outbound();
  assert.equal(before.esign_status, "imported");
  const portals = [await session(l.tenant, "tenant", null), await session(l.owner, "owner", null)];
  for (const portal of portals) assert.ok(await paperContractFile3(portal, l.lease, old.fileId), "readable before the void");
  assert.deepEqual(await voidPaperContract3(manager, voidForm(l, old.contractId)), { ok: false, reason: "forbidden" });
  assert.deepEqual(await voidPaperContract3(admin, voidForm(l, old.contractId, " ")), { ok: false, reason: "invalid" });
  const form = voidForm(l, old.contractId), result = await voidPaperContract3(admin, form);
  assert.ok(result.ok, JSON.stringify(result));
  assert.deepEqual(await row(), whole, "still an imported, active lease; rent, dates and deposit are as they were");
  for (const portal of portals) {
    assert.equal((await paperContractView3(portal, l.lease))?.contract, null, "the page shows no file");
    assert.equal(await paperContractFile3(portal, l.lease, old.fileId), null, "the old address gives nothing");
    assert.equal(await paperVoidHistory3(portal, l.lease), null);
  }
  assert.ok((await paperContractFile3(admin, l.lease, old.fileId))?.bytes.equals(PDF()), "staff keep the file");
  assert.equal((await paperVoidHistory3(manager, l.lease))?.items[0].reason, form.reason);
  assert.equal((await c.query("SELECT status FROM lease_signatures WHERE id=$1", [sig])).rows[0].status, "pending");
  assert.equal((await c.query("SELECT count(*)::int n FROM invoices WHERE lease_id=$1", [l.lease])).rows[0].n, 0);
  assert.deepEqual(await outbound(), out);
  assert.deepEqual(await voidPaperContract3(admin, form), { ...result, replayed: true });
  const right = await recorded(admin, l);
  assert.equal((await paperContractView3(portals[0], l.lease))?.contract?.id, right.contractId, "the right file takes its place");
  assert.deepEqual(await leaseState(l), before);
});

test("AC25 imported: a signature from elsewhere on an imported lease refuses the void", async () => {
  const admin = await member("admin"), l = await makeLease();
  await c.query("UPDATE leases SET esign_status='imported' WHERE id=$1", [l.lease]);
  await signature(l, true);
  const old = await recorded(admin, l), before = await leaseState(l);
  assert.deepEqual(await voidPaperContract3(admin, voidForm(l, old.contractId)), { ok: false, reason: "state_conflict" });
  assert.deepEqual(await leaseState(l), before);
});

test("B1 V3: void → tenant legacy signLease refused, no invoice or delivery", async () => {
  const admin = await member("admin"), l = await makeLease("draft"); await signature(l);
  const old = await recorded(admin, l); assert.ok((await voidPaperContract3(admin, voidForm(l, old.contractId))).ok);
  const before = await leaseState(l), out = await outbound();
  const invoices = (await c.query("SELECT * FROM invoices WHERE lease_id=$1 ORDER BY id", [l.lease])).rows;
  await assert.rejects(signLease(await session(l.tenant, "tenant", null), { leaseId: l.lease, signedName: "Tenant", consent: true }),
    (e: unknown) => (e as { key?: string }).key === "errors.forbidden");
  assert.deepEqual(await leaseState(l), before); assert.deepEqual(await outbound(), out);
  assert.deepEqual((await c.query("SELECT * FROM invoices WHERE lease_id=$1 ORDER BY id", [l.lease])).rows, invoices);
});

test("AC25 B1: brand OFF independently refuses ACTIVE legacy signing; draft/pending still sign", async () => {
  const flags = (await c.query("SELECT feature_flags FROM organizations WHERE id=$1", [ORG_ID])).rows[0].feature_flags;
  try {
    await c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"brand_v2":false,"brand_v3":false}'::jsonb WHERE id=$1`, [ORG_ID]);
    assert.equal((await c.query("SELECT app.org_brand_v3_effective($1) enabled", [ORG_ID])).rows[0].enabled, false);
    for (const status of ["active", "draft", "pending_signature"] as const) {
      const l = await makeLease(status), sig = await signature(l);
      await c.query("UPDATE leases SET document_sha256=$2 WHERE id=$1", [l.lease, sha("legacy signing fixture")]);
      const tenant = await session(l.tenant, "tenant", null);
      const input = { leaseId: l.lease, signedName: "Tenant", consent: true };
      assert.equal((await leaseState(l)).esign_status, "not_sent");
      if (status === "active") {
        const before = (await c.query("SELECT * FROM leases WHERE id=$1", [l.lease])).rows;
        const signatures = (await c.query("SELECT * FROM lease_signatures WHERE id=$1", [sig])).rows;
        const out = await outbound();
        assert.equal((await c.query("SELECT count(*)::int n FROM invoices WHERE lease_id=$1", [l.lease])).rows[0].n, 0);
        await assert.rejects(signLease(tenant, input), (e: unknown) => (e as { key?: string }).key === "errors.forbidden");
        assert.deepEqual((await c.query("SELECT * FROM leases WHERE id=$1", [l.lease])).rows, before);
        assert.deepEqual((await c.query("SELECT * FROM lease_signatures WHERE id=$1", [sig])).rows, signatures);
        assert.equal((await c.query("SELECT count(*)::int n FROM invoices WHERE lease_id=$1", [l.lease])).rows[0].n, 0);
        assert.deepEqual(await outbound(), out);
      } else {
        const result = await signLease(tenant, input);
        assert.equal(result.esign, "fully_signed", status);
        assert.ok(result.invoiceId, status);
        const after = await leaseState(l);
        assert.equal(after.status, "active", status);
        assert.equal(after.esign_status, "fully_signed", status);
        assert.ok(after.signed_at, status);
        assert.equal((await c.query("SELECT status FROM lease_signatures WHERE id=$1", [sig])).rows[0].status, "signed");
      }
    }
  } finally {
    await c.query("UPDATE organizations SET feature_flags=$2::jsonb WHERE id=$1", [ORG_ID, flags]);
  }
});

const FINANCE = ["public.invoices", "public.invoice_lines", "public.payments", "public.payment_allocations", "public.ledger_transactions", "public.ledger_entries",
  "app.b010_payment_confirmations", "app.deposit_settlement_records", "app.deposit_settlement_lines", "app.deposit_settlement_evidence",
  "app.deposit_settlement_confirmations", "app.deposit_settlement_payments", "app.deposit_settlement_versions", "app.deposit_settlement_topups"];
async function financialFacts() {
  const facts: Record<string, unknown> = {};
  for (const table of FINANCE) facts[table] = (await c.query(`SELECT to_jsonb(t) fact FROM ${table} t WHERE org_id=$1 ORDER BY to_jsonb(t)::text`, [ORG_ID])).rows;
  return facts;
}
test("V1 finance matrix: unpaid/submitted/partial/full/zero move-in invoices, allocations and deposit ledger unchanged", async () => {
  const admin = await member("admin");
  for (const state of ["unpaid", "submitted", "partial", "full", "zero"] as const) {
    const l = await makeLease("draft", ORG_ID, state === "zero" ? 0 : 100000), old = await recorded(admin, l);
    const invoice = (await c.query("SELECT id,total_minor,source FROM invoices WHERE lease_id=$1", [l.lease])).rows[0];
    assert.equal(invoice.source, "move_in");
    if (state === "submitted" || state === "partial" || state === "full") {
      const payer = state === "submitted" ? await session(l.tenant, "tenant", null) : admin;
      await recordPayment(payer, { leaseId: l.lease, amountMajor: Number(invoice.total_minor) / 100 * (state === "full" ? 1 : 0.5),
        paidOn: await today(), last5: "12345", reference: "synthetic void matrix", requestId: randomUUID() });
    }
    const paymentState = (await c.query("SELECT status::text FROM invoices WHERE id=$1", [invoice.id])).rows[0].status;
    assert.equal(paymentState, state === "full" ? "paid" : state === "partial" ? "partially_paid" : "open");
    const before = await financialFacts(), leaseBefore = await leaseState(l), out = await outbound(), stored = await usage();
    assert.ok((await voidPaperContract3(admin, voidForm(l, old.contractId))).ok);
    assert.deepEqual(await financialFacts(), before, state); assert.deepEqual(await usage(), stored, state);
    assert.deepEqual(await outbound(), out, state); assert.equal((await leaseState(l)).signed_at, leaseBefore.signed_at);
    await recorded(admin, l);
    assert.deepEqual(await financialFacts(), before, `${state}: replacement does not reissue`);
  }
});

test("B2/S3 V3: paper void → real e-sign completion updates ACTIVE summary; final evidence refuses paper/void", async () => {
  const admin = await member("admin"), l = await makeLease("draft"), old = await recorded(admin, l);
  assert.ok((await voidPaperContract3(admin, voidForm(l, old.contractId))).ok);
  const before = await leaseState(l), money = await financialFacts();
  const threads = (await c.query("SELECT * FROM message_threads WHERE lease_id=$1 ORDER BY id", [l.lease])).rows;
  const activations = (await c.query("SELECT count(*)::int n FROM audit_log WHERE event_type='esign_lease_activated' AND row_id=$1", [l.lease])).rows[0].n;
  const { caseId, versionId } = await version(admin, l, true);
  // Real 3.0 repository APIs complete all three signers without a transport/outbound adapter.
  for (const [id, kind, last] of [[l.owner, "owner", false], [l.tenant, "tenant", false], [l.coTenant, "tenant", true]] as const) {
    const actor = await session(id, kind, null), at = new Date().toISOString();
    await repo.apply(actor, caseId, { type: "consent", versionId, signerId: id, kind: "explicit", at });
    await repo.apply(actor, caseId, { type: "issue_identity", versionId, signerId: id, method: "email", expiresAt: new Date(Date.now() + 600000).toISOString(), attemptCap: 3, at });
    await repo.recordEmailStep(actor, caseId, { versionId, signerId: id, response: "fixture", at });
    const state = await repo.apply(actor, caseId, { type: "review", versionId, signerId: id, scrolledToEnd: true, at });
    await idGate(true); // ACTIVE replacement completion must not rerun activation's identity-document gate.
    await repo.recordSignature(actor, caseId, { versionId, signerId: id, at, strokes: [[{ x: 0, y: 0 }, { x: 8, y: 12 }, { x: 20, y: 4 }]],
      imageBytes: Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, 1), documentDigest: state.versions.find(v => v.id === versionId)!.documentDigest,
      ip: "127.0.0.1", device: "fixture", userAgent: "fixture", ...(last ? { finalPdfBytes: new TextEncoder().encode("%PDF final synthetic") } : {}) });
  }
  await idGate(false);
  assert.deepEqual(await leaseState(l), { ...before, esign_status: "fully_signed" });
  assert.deepEqual(await financialFacts(), money);
  assert.deepEqual((await c.query("SELECT * FROM message_threads WHERE lease_id=$1 ORDER BY id", [l.lease])).rows, threads);
  assert.equal((await c.query("SELECT count(*)::int n FROM audit_log WHERE event_type='esign_lease_activated' AND row_id=$1", [l.lease])).rows[0].n, activations);
  assert.deepEqual(await stage(admin, l, "second.pdf", PDF()), { ok: false, reason: "signed" });
  assert.deepEqual(await voidPaperContract3(admin, voidForm(l, old.contractId)), { ok: false, reason: "already_voided" });
  // Even if a legacy summary is stale, immutable final e-sign evidence still closes paper (S3).
  await c.query("UPDATE leases SET esign_status='not_sent' WHERE id=$1", [l.lease]);
  assert.deepEqual(await stage(admin, l, "second.pdf", PDF()), { ok: false, reason: "signed" });
});

test("AC25 B2: e-sign completion preserves ended/terminated/cancelled lease summaries", async () => {
  const admin = await member("admin");
  for (const status of ["ended", "terminated", "cancelled"] as const) {
    const l = await makeLease();
    const { caseId, versionId } = await version(admin, l, true);
    await c.query("UPDATE leases SET status=$2 WHERE id=$1", [l.lease, status]);
    const before = await leaseState(l), money = await financialFacts();
    for (const [id, kind, last] of [[l.owner, "owner", false], [l.tenant, "tenant", false], [l.coTenant, "tenant", true]] as const) {
      const actor = await session(id, kind, null), at = new Date().toISOString();
      await repo.apply(actor, caseId, { type: "consent", versionId, signerId: id, kind: "explicit", at });
      await repo.apply(actor, caseId, { type: "issue_identity", versionId, signerId: id, method: "email", expiresAt: new Date(Date.now() + 600000).toISOString(), attemptCap: 3, at });
      await repo.recordEmailStep(actor, caseId, { versionId, signerId: id, response: "fixture", at });
      const state = await repo.apply(actor, caseId, { type: "review", versionId, signerId: id, scrolledToEnd: true, at });
      const signed = await repo.recordSignature(actor, caseId, { versionId, signerId: id, at,
        strokes: [[{ x: 0, y: 0 }, { x: 8, y: 12 }, { x: 20, y: 4 }]],
        imageBytes: Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10, 1), documentDigest: state.versions.find(v => v.id === versionId)!.documentDigest,
        ip: "127.0.0.1", device: "fixture", userAgent: "fixture", ...(last ? { finalPdfBytes: new TextEncoder().encode("%PDF final synthetic") } : {}) });
      if (last) assert.equal(signed.versions.find(v => v.id === versionId)?.status, "completed", status);
    }
    assert.deepEqual(await leaseState(l), before, status);
    assert.deepEqual(await financialFacts(), money, status);
  }
});

async function pauseSetup() {
  await c.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='pricing_trial'`, [ORG_ID]);
  await c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"pricing_trial":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  await c.query(`INSERT INTO app.b056_org_trials(org_id,trial_plan,trial_source,trial_started_at,trial_ends_at)
    VALUES($1,'standard','settings',now()-interval '15 days',now()+interval '1 day')
    ON CONFLICT(org_id) DO UPDATE SET trial_ends_at=now()+interval '1 day',paid_plan=NULL,kept_member_id=NULL`, [ORG_ID]);
}
async function pauseOff() { await c.query("UPDATE platform_settings SET value=jsonb_set(value,'{enabled}','false') WHERE key='pricing_trial'"); }

test("AC25 paused native admin cannot void or replay; custom leases.edit does not promote accountant to history/void", async () => {
  const admin = await member("admin"), l = await makeLease(), old = await recorded(admin, l), form = voidForm(l, old.contractId);
  await pauseSetup();
  try {
    await c.query("UPDATE app.b056_org_trials SET trial_ends_at=now()-interval '1 second' WHERE org_id=$1", [ORG_ID]);
    assert.equal((await c.query("SELECT app.b056_member_paused($1,$2) paused", [ORG_ID, admin.userId])).rows[0].paused, true);
    await refused(gw(VOID_SQL, voidArgs(admin, l, old.contractId), admin), "42501");
  } finally { await pauseOff(); }
  assert.ok((await voidPaperContract3(admin, form)).ok);
  await c.query("UPDATE org_members SET role='manager' WHERE user_id=$1", [admin.userId]);
  await refused(gw(VOID_SQL, [ORG_ID, ORG_ID, "live", admin.sessionId, form.requestId, l.lease, old.contractId, form.reason], admin), "42501");

  const governor = await member("admin"), accountant = await member("accountant"), manager = await member("manager"), restrictedAdmin = await member("admin");
  const saved = process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
  process.env.CUSTOM_ROLES_ORG_ALLOWLIST = JSON.stringify([ORG_ID]);
  await c.query(`INSERT INTO platform_settings(key,value) VALUES('custom_roles',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [ORG_ID]);
  await c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"custom_roles":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  try {
    for (const [target, grants] of [[accountant, ["leases.edit"]], [manager, ["props.view"]], [restrictedAdmin, ["props.view"]]] as const) {
      const role = await governCustomRole(governor, { operation: "create", grants: [...grants], requestId: randomUUID() }); assert.ok(role.roleId);
      const memberId = (await c.query("SELECT id FROM org_members WHERE org_id=$1 AND user_id=$2", [ORG_ID, target.userId])).rows[0].id;
      if (target === accountant) {
        // Historical/crafted cross-base assignment: current governance correctly refuses creating this shape.
        // It still cannot turn an accountant into a paper-history reader or void author.
        await c.query("INSERT INTO app.b017_assignments(org_id,user_id,role_id,revision) VALUES($1,$2,$3,1)", [ORG_ID, target.userId, role.roleId]);
      } else await governCustomRole(governor, { operation: "assign", roleId: role.roleId, memberId, requestId: randomUUID() });
      assert.equal(await paperVoidHistory3(target, l.lease), null);
      assert.equal(await paperContractFile3(target, l.lease, old.fileId), null);
      await refused(gw(VOID_SQL, voidArgs(target, l, old.contractId), target), "42501");
    }
  } finally {
    await c.query(`UPDATE platform_settings SET value=jsonb_set(value,'{enabled}','false') WHERE key='custom_roles'`);
    await c.query(`UPDATE organizations SET feature_flags=feature_flags - 'custom_roles' WHERE id=$1`, [ORG_ID]);
    if (saved === undefined) delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST; else process.env.CUSTOM_ROLES_ORG_ALLOWLIST = saved;
  }
});

async function connection() { const db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect(); return db; }
async function blockedBy(waiter: Client, holder: Client) {
  const waiting = (await waiter.query("SELECT pg_backend_pid() pid")).rows[0].pid;
  const holding = (await holder.query("SELECT pg_backend_pid() pid")).rows[0].pid;
  return { waiting: Number(waiting), holding: Number(holding) };
}
async function waitForEdge(waiting: number, holding: number) {
  const until = Date.now() + 3000;
  while (Date.now() < until) {
    if ((await c.query("SELECT $2::int=ANY(pg_blocking_pids($1::int)) blocked", [waiting, holding])).rows[0].blocked) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail("Expected direct SQL gateway to wait on the holder's lock");
}
async function directVoid(db: Client, s: Session, args: unknown[]) {
  await db.query("BEGIN");
  try {
    await db.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env',$3,true)", [s.userId, s.orgId, s.environment]);
    await db.query("SET LOCAL ROLE service_role");
    const result = (await db.query(VOID_SQL, args)).rows[0].result;
    await db.query("COMMIT"); return { result, error: null };
  } catch (error) { await db.query("ROLLBACK"); return { result: null, error: code(error) }; }
}

test("S6: the TS archive exclusive key blocks direct-SQL void; release admits, archive commit refuses", async () => {
  for (const archive of [false, true]) {
    const admin = await member("admin"), l = await makeLease(), old = await recorded(admin, l);
    const holder = await connection(), waiter = await connection();
    try {
      const { waiting, holding } = await blockedBy(waiter, holder);
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`condola:record-archive:${ORG_ID.toLowerCase()}:property:${l.property.toLowerCase()}`]);
      const pending = directVoid(waiter, admin, voidArgs(admin, l, old.contractId));
      await waitForEdge(waiting, holding);
      assert.equal((await c.query("SELECT voided_at FROM app.lease_paper_contracts WHERE id=$1", [old.contractId])).rows[0].voided_at, null);
      if (archive) await holder.query("UPDATE properties SET archived_at=now() WHERE id=$1", [l.property]);
      await holder.query("COMMIT");
      const answer = await pending; assert.equal(answer.error, null);
      assert.equal(answer.result.status, archive ? "state_conflict" : "voided");
    } finally { await holder.query("ROLLBACK"); await waiter.end(); await holder.end(); }
  }
});

test("AC25 waits: lease/contract/org lock followed by revocation, demotion, pause, flag-off, move or expiry never partially commits", async () => {
  for (const change of ["revoked", "demoted", "paused", "off", "moved", "expired"] as const) {
    const admin = await member("admin"), l = await makeLease(); await signature(l); const old = await recorded(admin, l);
    if (change === "paused") await pauseSetup();
    const holder = await connection(), waiter = await connection();
    try {
      const { waiting, holding } = await blockedBy(waiter, holder);
      await holder.query("BEGIN");
      if (change === "off") await holder.query("SELECT id FROM organizations WHERE id=$1 FOR UPDATE", [ORG_ID]);
      else if (change === "revoked") await holder.query("SELECT id FROM app.lease_paper_contracts WHERE id=$1 FOR UPDATE", [old.contractId]);
      else await holder.query("SELECT id FROM leases WHERE id=$1 FOR UPDATE", [l.lease]);
      const pending = directVoid(waiter, admin, voidArgs(admin, l, old.contractId)); await waitForEdge(waiting, holding);
      if (change === "revoked") await holder.query("UPDATE auth_sessions SET revoked_at=now() WHERE id=$1", [admin.sessionId]);
      if (change === "demoted") await holder.query("UPDATE org_members SET role='manager' WHERE user_id=$1", [admin.userId]);
      if (change === "paused") await holder.query("UPDATE app.b056_org_trials SET trial_ends_at=now()-interval '1 second' WHERE org_id=$1", [ORG_ID]);
      if (change === "off") await holder.query(`UPDATE organizations SET feature_flags=jsonb_set(feature_flags,'{paper_contract_v3}','false') WHERE id=$1`, [ORG_ID]);
      if (change === "expired") await holder.query("UPDATE auth_sessions SET expires_at=now()-interval '1 second' WHERE id=$1", [admin.sessionId]);
      if (change === "moved") {
        const unit = randomUUID();
        await holder.query("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'moved')", [unit, ORG_ID, l.property]);
        await holder.query("UPDATE leases SET unit_id=$2,target_unit_id=$2 WHERE id=$1", [l.lease, unit]);
      }
      await holder.query("COMMIT");
      const answer = await pending;
      if (change === "off" || change === "moved") assert.equal(answer.result?.status, change === "off" ? "disabled" : "state_conflict", JSON.stringify(answer));
      else assert.equal(answer.error, "42501", JSON.stringify(answer));
      assert.equal((await leaseState(l)).esign_status, "fully_signed");
      assert.equal((await c.query("SELECT voided_at FROM app.lease_paper_contracts WHERE id=$1", [old.contractId])).rows[0].voided_at, null);
      assert.equal((await c.query("SELECT count(*)::int n FROM app.lease_paper_void_signature_snapshots WHERE contract_id=$1", [old.contractId])).rows[0].n, 0);
      assert.equal((await c.query("SELECT count(*)::int n FROM audit_log WHERE event_type='paper_contract_voided' AND row_id=$1", [old.contractId])).rows[0].n, 0);
    } finally {
      await holder.query("ROLLBACK"); await waiter.end(); await holder.end();
      await pauseOff();
      await c.query(`UPDATE organizations SET feature_flags=jsonb_set(feature_flags,'{paper_contract_v3}','true') WHERE id=$1`, [ORG_ID]);
    }
  }
});

test("AC25 two concurrent voids serialize; one audit/snapshot set and no duplicate usage/outbound", async () => {
  const admin = await member("admin"), l = await makeLease(); await signature(l); const old = await recorded(admin, l);
  const holder = await connection(), a = await connection(), b = await connection(), out = await outbound(), stored = await usage();
  try {
    const ap = await blockedBy(a, holder), bp = await blockedBy(b, holder);
    await holder.query("BEGIN"); await holder.query("SELECT id FROM leases WHERE id=$1 FOR UPDATE", [l.lease]);
    const first = directVoid(a, admin, voidArgs(admin, l, old.contractId)); await waitForEdge(ap.waiting, ap.holding);
    const second = directVoid(b, admin, voidArgs(admin, l, old.contractId));
    // The second may wait on the first waiter as well as the lock holder.
    await waitForEdge(bp.waiting, ap.waiting);
    await holder.query("COMMIT");
    const answers = await Promise.all([first, second]);
    assert.deepEqual(answers.map(x => x.result?.status).sort(), ["already_voided", "voided"]);
    assert.equal((await c.query("SELECT count(*)::int n FROM audit_log WHERE event_type='paper_contract_voided' AND row_id=$1", [old.contractId])).rows[0].n, 1);
    assert.equal((await c.query("SELECT count(*)::int n FROM app.lease_paper_void_signature_snapshots WHERE contract_id=$1", [old.contractId])).rows[0].n, 1);
    assert.deepEqual(await outbound(), out); assert.deepEqual(await usage(), stored);
  } finally { await holder.query("ROLLBACK"); await Promise.all([a.end(), b.end(), holder.end()]); }
});

test("AC25 void versus record/send share lease serialization and leave at most one live paper", async () => {
  for (const next of ["record", "send"] as const) {
    const admin = await member("admin"), l = await makeLease();
    const spare = await staged(admin, l, [["replacement.pdf", PDF("replacement")]]), old = await recorded(admin, l);
    const form = { requestId: randomUUID(), leaseId: l.lease, signedOn: await today(), stagedIds: spare };
    const snapshot = async () => ({
      lease: await leaseState(l),
      contracts: (await c.query("SELECT * FROM app.lease_paper_contracts WHERE lease_id=$1 ORDER BY id", [l.lease])).rows,
      files: (await c.query("SELECT * FROM app.lease_paper_contract_files WHERE contract_id=$1 ORDER BY id", [old.contractId])).rows,
      staged: (await c.query("SELECT * FROM app.lease_paper_staged_files WHERE lease_id=$1 ORDER BY id", [l.lease])).rows,
      cases: (await c.query("SELECT * FROM esign_cases WHERE lease_id=$1 ORDER BY id", [l.lease])).rows,
      versions: (await c.query("SELECT v.* FROM esign_versions v JOIN esign_cases ec ON ec.id=v.case_id WHERE ec.lease_id=$1 ORDER BY v.id", [l.lease])).rows,
      audit: (await c.query("SELECT * FROM audit_log ORDER BY id")).rows,
      esignAudit: (await c.query("SELECT * FROM esign_audit_events ORDER BY id")).rows,
      outbound: await outbound(), usage: await usage(),
    });
    const before = await snapshot(), holder = await connection();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)", [admin.userId, ORG_ID]);
      await holder.query("SET LOCAL ROLE service_role");
      assert.equal((await holder.query(VOID_SQL, voidArgs(admin, l, old.contractId))).rows[0].result.status, "voided");
      // The actual void owns the lease lock until COMMIT. Record times out; e-sign's parent
      // trigger uses NOWAIT (20261031100211). Both must refuse without partial writes.
      if (next === "record") assert.deepEqual(await recordPaperContract3(admin, form), { ok: false, reason: "busy" });
      else await refused(version(admin, l, true), "55P03", /could not obtain lock on row in relation "leases"/);
      assert.deepEqual(await snapshot(), before);
      assert.equal((await c.query("SELECT count(*)::int n FROM app.lease_paper_contracts WHERE lease_id=$1 AND voided_at IS NULL", [l.lease])).rows[0].n, 1);
      await holder.query("COMMIT");
      assert.equal((await leaseState(l)).esign_status, "not_sent");
      assert.equal((await c.query("SELECT count(*)::int n FROM app.lease_paper_contracts WHERE lease_id=$1 AND voided_at IS NULL", [l.lease])).rows[0].n, 0);
      // Once the lock is released the same record request, or a new signing, can succeed.
      if (next === "record") {
        const result = await recordPaperContract3(admin, form); assert.ok(result.ok, JSON.stringify(result));
      } else await version(admin, l, true);
      assert.equal((await c.query("SELECT count(*)::int n FROM app.lease_paper_contracts WHERE lease_id=$1 AND voided_at IS NULL", [l.lease])).rows[0].n, next === "record" ? 1 : 0);
      if (next === "send") assert.equal((await c.query("SELECT count(*)::int n FROM esign_versions v JOIN esign_cases c ON c.id=v.case_id WHERE c.lease_id=$1 AND v.status='sent'", [l.lease])).rows[0].n, 1);
    } finally { await holder.query("ROLLBACK"); await holder.end(); }
  }
});

test("V4 independent legacy/open/final/superseded evidence refuses even with a paper signing summary", async () => {
  const admin = await member("admin");
  // Contradictory historical evidence fixtures only; the void itself always runs with every trigger enabled.
  for (const state of ["sent", "fully_signed", "superseded", "legacy"] as const) {
    const l = await makeLease(), old = await recorded(admin, l), caseId = randomUUID();
    if (state === "legacy") {
      const file = randomUUID();
      await raw(`INSERT INTO files(id,org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes,sha256,uploaded_by)
        VALUES($1::uuid,$2,'lease-documents-private',$5::text,'legacy.pdf','application/pdf',4,$3,$4)`, [file, ORG_ID, sha("%PDF"), admin.userId, file]);
      await raw("INSERT INTO lease_signed_pdfs(org_id,lease_id,file_id,object_path,content) VALUES($1,$2,$3::uuid,$5::text,$4)", [ORG_ID, l.lease, file, PDF(), file]);
    } else {
      await raw("INSERT INTO esign_cases(id,org_id,lease_id,created_by,retention_until) VALUES($1,$2,$3,$4,'infinity')", [caseId, ORG_ID, l.lease, admin.userId]);
      // Replica mode bypasses triggers, not CHECKs: finalized evidence requires completion
      // and paired final bytes/digest, whose hash must match (esign_versions_check3/4/5).
      const final = state === "fully_signed" || state === "superseded";
      await raw(`INSERT INTO esign_versions(id,case_id,status,body,pdf_bytes,content_digest,state,retention_until,sign_by,
          final_pdf_bytes,final_digest,completed_at)
        VALUES($1,$2,$3,'historical conflict',$4,$5,'{}','infinity',now()+interval '1 day',
          CASE WHEN $6 THEN $4::bytea END,CASE WHEN $6 THEN $5::text END,CASE WHEN $6 THEN now() END)`,
      [randomUUID(), caseId, state, PDF(), sha(PDF()), final]);
    }
    const before = await leaseState(l);
    assert.deepEqual(await voidPaperContract3(admin, voidForm(l, old.contractId)), { ok: false, reason: "state_conflict" });
    assert.deepEqual(await leaseState(l), before);
  }
});

test("AC25 private snapshots/files/void metadata cannot be rewritten, deleted, truncated or restored", async () => {
  const admin = await member("admin"), l = await makeLease(); await signature(l); const old = await recorded(admin, l);
  assert.ok((await voidPaperContract3(admin, voidForm(l, old.contractId))).ok);
  for (const sql of ["UPDATE app.lease_paper_contracts SET void_reason='edited' WHERE id=$1", "UPDATE app.lease_paper_contracts SET voided_at=NULL,voided_by=NULL,void_reason=NULL,void_request_id=NULL WHERE id=$1",
    "DELETE FROM app.lease_paper_contracts WHERE id=$1", "UPDATE app.lease_paper_contract_files SET file_name='changed' WHERE contract_id=$1",
    "DELETE FROM app.lease_paper_contract_files WHERE contract_id=$1", "UPDATE app.lease_paper_void_signature_snapshots SET signature_before='{}' WHERE contract_id=$1",
    "DELETE FROM app.lease_paper_void_signature_snapshots WHERE contract_id=$1"]) await refused(c.query(sql, [old.contractId]), "42501");
  await refused(c.query("TRUNCATE app.lease_paper_void_signature_snapshots"), "42501");
  assert.ok(await paperContractFile3(admin, l.lease, old.fileId));
});

test("B1 sandbox: genuine linked sandbox void round trip cannot invoke simulation; no financial/delivery changes", async () => {
  const admin = await member("admin"), sandboxId = randomUUID();
  await c.query(`INSERT INTO organizations(id,name,country_code,default_currency,environment,live_org_id,feature_flags)
    VALUES($1,'Void sandbox','TW','TWD','sandbox',$2,'{"brand_v2":true,"brand_v3":true,"paper_contract_v3":true}')`, [sandboxId, ORG_ID]);
  const sandbox: Session = { ...admin, orgId: sandboxId, environment: "sandbox" };
  const l = await makeLease("active", sandboxId);
  // No signatures/ID documents are needed to show this early refusal. Paper's ID gate uses its own org allowlist.
  await c.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text,$2::text)) WHERE key='id_sign_gate_v2'`, [ORG_ID, sandboxId]);
  await c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"id_sign_gate_v2":true}' WHERE id=$1`, [sandboxId]);
  const old = await recorded(sandbox, l); assert.ok((await voidPaperContract3(sandbox, voidForm(l, old.contractId))).ok);
  const before = await leaseState(l), out = await outbound();
  const invoices = (await c.query("SELECT * FROM invoices WHERE lease_id=$1", [l.lease])).rows;
  await assert.rejects(simulateTenantSignature(sandbox, l.lease), (e: unknown) => (e as { key?: string }).key === "errors.forbidden");
  assert.deepEqual(await leaseState(l), before); assert.deepEqual(await outbound(), out);
  assert.deepEqual((await c.query("SELECT * FROM invoices WHERE lease_id=$1", [l.lease])).rows, invoices);
});

test("V2 snapshots preserve full signed facts; unrelated nonsigned rows survive and void events expose only contract identity", async () => {
  const admin = await member("admin"), l = await makeLease(), sig = await signature(l), old = await recorded(admin, l);
  const before = (await c.query("SELECT to_jsonb(s) fact FROM lease_signatures s WHERE id=$1", [sig])).rows[0].fact;
  const nonsigned = (await c.query(`INSERT INTO lease_signatures(org_id,lease_id,contact_id,signer_role,status)
    VALUES($1,$2,$3,'tenant','viewed') RETURNING id`, [ORG_ID, l.lease, l.tenantContact])).rows[0].id;
  const unrelated = (await c.query("SELECT to_jsonb(s) fact FROM lease_signatures s WHERE id=$1", [nonsigned])).rows[0].fact;
  assert.ok((await voidPaperContract3(admin, voidForm(l, old.contractId))).ok);
  assert.deepEqual((await c.query("SELECT signature_before FROM app.lease_paper_void_signature_snapshots WHERE contract_id=$1 AND signature_id=$2", [old.contractId, sig])).rows[0].signature_before, before);
  assert.deepEqual((await c.query("SELECT to_jsonb(s) fact FROM lease_signatures s WHERE id=$1", [sig])).rows[0].fact,
    { ...before, status: "pending", signed_at: null, signed_name: null, document_sha256: null, consent_text_key: null });
  assert.deepEqual((await c.query("SELECT to_jsonb(s) fact FROM lease_signatures s WHERE id=$1", [nonsigned])).rows[0].fact, unrelated);
  assert.deepEqual((await c.query("SELECT details,document_sha256 FROM lease_signature_events WHERE signature_id=$1 AND event='voided'", [sig])).rows,
    [{ details: { medium: "paper_v3", contractId: old.contractId }, document_sha256: null }]);
});

test("AC9 reader scopes: old URLs before/after commit, wrong lease/org/persona, and bounded history", async () => {
  const admin = await member("admin"), l = await makeLease(), otherLease = await makeLease(), old = await recorded(admin, l);
  const tenant = await session(l.tenant, "tenant", null), owner = await session(l.owner, "owner", null), foreign = await member("admin", ORG2_ID);
  assert.ok(await paperContractFile3(tenant, l.lease, old.fileId)); assert.ok(await paperContractFile3(owner, l.lease, old.fileId));
  const writer = await connection();
  try {
    await writer.query("BEGIN");
    await writer.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)", [admin.userId, ORG_ID]);
    await writer.query("SET LOCAL ROLE service_role");
    assert.equal((await writer.query(VOID_SQL, voidArgs(admin, l, old.contractId))).rows[0].result.status, "voided");
    // An uncommitted void does not hide the still-committed contract; after commit no portal bytes are returned.
    assert.ok(await paperContractFile3(tenant, l.lease, old.fileId));
    await writer.query("COMMIT");
  } finally { await writer.query("ROLLBACK"); await writer.end(); }
  for (const reader of [tenant, owner, foreign]) {
    assert.equal(await paperContractFile3(reader, l.lease, old.fileId), null);
    assert.equal(await paperVoidHistory3(reader, l.lease), null);
  }
  assert.equal(await paperContractFile3(admin, otherLease.lease, old.fileId), null);
  const empty = await paperVoidHistory3(admin, otherLease.lease); assert.equal(empty?.total, 0); assert.deepEqual(empty?.items, []);
  for (const limit of [0, -1, 101, 1.5]) assert.equal(await paperVoidHistory3(admin, l.lease, { limit }), null);
  assert.equal(await paperVoidHistory3(admin, l.lease, { cursor: { contractId: old.contractId, voidedAt: "bad" } }), null);
  assert.equal(await gw("SELECT app.b001s3b_paper_void_history($1,$1,'live',$2,$3,NULL,NULL,101) result", [ORG_ID, admin.sessionId, l.lease], admin).then(r => r.status), "invalid");
  const forged = await gw("SELECT * FROM app.b001s3b_paper_file($1,$1,'live',$2,'staff',$3,$4)", [ORG_ID, tenant.sessionId, l.lease, old.fileId], tenant);
  assert.equal(forged.status, "not_found"); assert.equal(forged.content, null); assert.equal(forged.file_name, null);
  assert.ok(await paperContractFile3(admin, l.lease, old.fileId));
});

// CoS, 2026-12-22: voiding the paper contract doesn't end the lease. It stays active, so its tenants still have a bill to pay and
// still see the payment account (app.payee_account_readable), before the first day too. This is intended.
test("TEN-52 / MGT-158: a voided paper contract leaves the lease active, and its tenants keep the payment account", async () => {
  const admin = await member("admin"), l = await makeLease("draft"), old = await recorded(admin, l), account = randomUUID(), number = "1234509876";
  await c.query("UPDATE bank_accounts SET is_default_payee=false WHERE org_id=$1", [ORG_ID]);
  await c.query(`INSERT INTO bank_accounts(id,org_id,nickname,holder_name,bank_name,bank_code,branch_code,country_code,currency,show_to_tenants,is_default_payee)
    VALUES($1,$2,'Synthetic','Synthetic holder','Example','123','456','TW','TWD',true,true)`, [account, ORG_ID]);
  await c.query("INSERT INTO payee_account_numbers(bank_account_id,org_id,account_number) VALUES($1,$2,$3)", [account, ORG_ID, number]);
  await c.query("UPDATE organizations SET feature_flags=feature_flags || '{\"payee_details\":true}'::jsonb WHERE id=$1", [ORG_ID]);
  await c.query("INSERT INTO platform_settings(key,value) VALUES('payee_details',$1::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [JSON.stringify({ enabled: true, allowed_org_ids: [ORG_ID] })]);
  const people = [await session(l.tenant, "tenant", null), await session(l.coTenant, "tenant", null)];
  const seen = async (label: string) => { for (const s of people) {
    const value = (await c.query("SELECT app.payee_gateway($1,$2,$3,'live',$4,'tenant',$5,'{}') AS value", [s.sessionId, s.userId, ORG_ID, randomUUID(), l.lease])).rows[0].value;
    assert.equal(value.data?.account?.account_number, number, label);
  } };
  await seen("with the contract");
  const result = await voidPaperContract3(admin, voidForm(l, old.contractId)); assert.ok(result.ok, JSON.stringify(result));
  assert.equal((await c.query("SELECT status::text FROM leases WHERE id=$1", [l.lease])).rows[0].status, "active");
  await seen("after the contract is voided");
});
