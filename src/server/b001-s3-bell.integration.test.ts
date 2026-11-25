// B-001 slice B001-S3-bell (Codex r4 S3-R16; Round 15 OQ-7; Round 18 Q1 / PLT-55-AC1 amended): e-sign bell rows on the B-028
// center tables, migration 20261124100000_b001_s3_bell.sql. Design: condola-hub 20-build/receipts/b001-s3-bell/design-note-r1.md.
// Red-on-base markers: B001S3BELL-RED-FK and B001S3BELL-RED-OWNER (missing on base, present on head). The file imports only
// modules that exist on base, so it loads on both sides. Run: CONDOLA_RLS_DISPOSABLE=YES DATABASE_URL=… (local disposable only).
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { centerSessionItems, centerSessionOpen, centerSessionPage } from "./notification-center";
import { sessionLanding } from "./b064-notification-landing";
import { centerCopy } from "../i18n/lanes/notification-center";
import { EsignRepo, type TransactionRunner } from "./esign/repo";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
process.env.ESIGN_ENABLED = "true";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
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
  await c.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='notification_center_v2'`, [ORG_ID]);
  await c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"notification_center_v2":true,"brand_v2":true,"brand_v3":true,"esign":true,"esign_bell":true}'::jsonb WHERE id=$1`, [ORG_ID]);
});
test.after(async () => { await c?.end(); await clone?.cleanup(); });

// ---------- fixtures ----------
type Actor = { userId: string; sessionId: string; orgId: string; liveOrgId: string; environment: "live"; kind: "staff" | "tenant" | "owner"; role: "admin" | "manager" | null };
const run: TransactionRunner = async (actor, work) => {
  await c.query("BEGIN");
  try {
    await c.query(`SELECT set_config('request.jwt.claim.sub',$1,true), set_config('request.jwt.claim.role','service_role',true), set_config('app.active_org_id',$2,true), set_config('app.env','live',true)`, [actor, ORG_ID]);
    await c.query("SET LOCAL ROLE service_role");
    const result = await work(c);
    await c.query("COMMIT");
    return result;
  } catch (error) { await c.query("ROLLBACK"); throw error; }
};
const repo = new EsignRepo({ check: async () => true }, run, () => true);
async function user(tag: string) {
  const id = randomUUID();
  await c.query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,role,aud) VALUES($1,$2,'{}'::jsonb,now(),'authenticated','authenticated')`, [id, `b001s3bell.${tag}.${id}@example.test`]);
  return id;
}
async function sessionId(userId: string) {
  const id = randomUUID();
  await c.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`, [id, userId, sha(randomUUID())]);
  return id;
}
const actor = async (userId: string, kind: Actor["kind"], role: Actor["role"]): Promise<Actor> =>
  ({ userId, sessionId: await sessionId(userId), orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", kind, role });
const session = (a: Actor): Session => ({ userId: a.userId, sessionId: a.sessionId, kind: a.kind, role: a.role, orgId: ORG_ID, liveOrgId: ORG_ID,
  environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, email: "synthetic@example.test", name: "Synthetic" } as Session);

type Lease = { lease: string; property: string; unit: string; tenant: string; tenantContact: string; owner: string; ownerContact: string; place: string };
let leaseSeq = 0;
/** A fresh lease with a primary tenant and a current owner, each a signed-up user. */
async function makeLease(): Promise<Lease> {
  const n = ++leaseSeq;
  const property = randomUUID(), unit = randomUUID(), lease = randomUUID(), place = `S3bell ${n}`;
  const tenant = await user(`t${n}`), owner = await user(`o${n}`);
  await c.query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES ($1,$2,$3,'TW','TWD','Asia/Taipei')`, [property, ORG_ID, place]);
  await c.query(`INSERT INTO units(id,org_id,property_id,label) VALUES ($1,$2,$3,'1F')`, [unit, ORG_ID, property]);
  await c.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,start_date,end_date,currency,rent_amount_minor) VALUES ($1,$2,$3,$4,$4,'2026-01-01','2027-01-31','TWD',0)`, [lease, ORG_ID, property, unit]);
  const tenantContact = (await c.query<{ id: string }>(`INSERT INTO contacts(org_id,is_tenant,display_name,user_id) VALUES($1,true,'S3bell tenant',$2) RETURNING id::text`, [ORG_ID, tenant])).rows[0].id;
  await c.query(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')`, [ORG_ID, lease, tenantContact]);
  const ownerContact = (await c.query<{ id: string }>(`INSERT INTO contacts(org_id,is_owner,display_name,user_id) VALUES($1,true,'S3bell owner',$2) RETURNING id::text`, [ORG_ID, owner])).rows[0].id;
  await c.query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,current_date-30)`, [ORG_ID, property, ownerContact]);
  return { lease, property, unit, tenant, tenantContact, owner, ownerContact, place };
}
type Signing = Lease & { caseId: string; version: string; sender: Actor };
/** A sent v2-shaped version (owner + tenant), sent by `sender` through the real EsignRepo. */
async function sentSigning(sender: Actor, l?: Lease): Promise<Signing> {
  const lease = l ?? await makeLease();
  const caseId = randomUUID(), version = randomUUID();
  await repo.createCase(sender, { caseId, leaseId: lease.lease, versionId: version, body: "Synthetic contract", pdfBytes: new TextEncoder().encode("%PDF synthetic"),
    signers: [{ id: lease.owner, role: "owner", email: "owner@example.test" }, { id: lease.tenant, role: "tenant", email: "tenant@example.test" }] });
  const at = new Date().toISOString();
  await repo.apply(sender, caseId, { type: "send", versionId: version, at, termsVersion: "esign-explicit-v1",
    presumedConsentDeadline: new Date(Date.now() + 7 * 86400_000).toISOString() });
  return { ...lease, caseId, version, sender };
}

/** One writer call as service_role in its own transaction (committed unless `rollback`). */
async function write(fn: "b001s3_bell_signer" | "b001s3_bell_halted" | "b001s3_bell_expired", org: string, version: string, signer: string | null, opts: { rollback?: boolean; role?: string; setup?: () => Promise<unknown>; after?: () => Promise<unknown> } = {}) {
  await c.query("BEGIN");
  try {
    if (opts.setup) await opts.setup();
    await c.query(`SET LOCAL ROLE ${opts.role ?? "service_role"}`);
    const n = fn === "b001s3_bell_expired"
      ? (await c.query<{ n: number }>(`SELECT app.${fn}($1,$2) n`, [org, version])).rows[0].n
      : (await c.query<{ n: number }>(`SELECT app.${fn}($1,$2,$3) n`, [org, version, signer])).rows[0].n;
    await c.query("RESET ROLE");
    if (opts.after) await opts.after();
    await c.query(opts.rollback ? "ROLLBACK" : "COMMIT");
    return n;
  } catch (error) { await c.query("ROLLBACK"); throw error; }
}
async function refused(promise: Promise<unknown>, errcode: string, message?: RegExp, constraint?: string) {
  try { await promise; } catch (error) {
    assert.equal(code(error), errcode, String(error));
    if (message) assert.match((error as Error).message, message);
    if (constraint) assert.equal((error as { constraint?: string }).constraint, constraint, String(error));
    return;
  }
  assert.fail(`expected ${errcode}`);
}
async function recipients(version: string) {
  return (await c.query<{ kind: string; persona: string; user: string; contact: string | null; member: string | null }>(
    `SELECT e.kind,r.persona,r.principal_user_id::text AS user,r.contact_id::text AS contact,r.member_id::text AS member
      FROM app.b001s3_esign_notices n JOIN app.b028_center_events e ON e.esign_notice_id=n.id AND e.org_id=n.org_id
      JOIN app.b028_center_recipients r ON r.event_id=e.id AND r.org_id=e.org_id WHERE n.version_id=$1 ORDER BY e.kind,r.persona,r.principal_user_id`, [version])).rows;
}
/** Every LINE / Email / SMS / delivery / usage table on this schema (design note §8). */
const OUTBOUND = ["app.b028_notification_events", "app.b028_notification_event_recipients", "app.b028_delivery_attempts", "app.b028_delivery_attempt_events",
  "app.b028_recipient_claims", "app.b033_push_reservations", "app.b033_push_fallbacks", "app.b037_rent_push_claims", "app.b038_repair_pushes",
  "app.b013_repair_event_outbox", "app.usage_events", "public.line_push_usage", "public.notifications", "public.deliveries", "public.email_log"];
async function outbound() {
  const out: Record<string, number> = {};
  for (const t of OUTBOUND) out[t] = (await c.query<{ n: number }>(`SELECT count(*)::int n FROM ${t}`)).rows[0].n;
  return out;
}
/** The legacy DB reader app.b028_center_session as `a` (service_role, claim = the user), in a rolled-back transaction. */
async function inner(a: Actor) {
  await c.query("BEGIN");
  try {
    await c.query(`SELECT set_config('request.jwt.claim.sub',$1,true)`, [a.userId]);
    await c.query("SET LOCAL ROLE service_role");
    return (await c.query<{ recipient_id: string; kind: string }>(`SELECT recipient_id::text,kind FROM app.b028_center_session($1,$1,'live',$2,$3,$4,NULL,NULL) WHERE recipient_id IS NOT NULL`,
      [ORG_ID, a.sessionId, a.kind, a.role])).rows;
  } finally { await c.query("ROLLBACK"); }
}
/** MGT-158-AC20 / AC21 (Round 21, PROVISIONAL): the fixed bell-list title per e-sign kind. */
const TITLES: Record<string, string> = { esign_sign_requested: "租約待你簽署", esign_signer_assigned: "租約待你代表公司簽署",
  esign_objected: "簽署人不同意以電子方式簽署", esign_identity_failed: "簽署人的身分驗證未通過", esign_expired: "簽署已過期" };
const memberId = async (u: string) => (await c.query<{ id: string }>(`SELECT id::text FROM org_members WHERE org_id=$1 AND user_id=$2`, [ORG_ID, u])).rows[0].id;

// ---------- RED witnesses ----------
test("B001S3BELL-RED-FK: the center FK to the e-sign notices (org_id,id) is installed and valid", async () => {
  const fk = (await c.query<{ ok: boolean }>(`SELECT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='app.b028_center_events'::regclass AND contype='f'
    AND convalidated AND conname='b001s3_center_esign_scope' AND confrelid=coalesce(to_regclass('app.b001s3_esign_notices'),0)) ok`)).rows[0].ok;
  assert.ok(fk, "B001S3BELL-RED-FK: center FK to the e-sign notices missing");
  const unique = (await c.query<{ def: string }>(`SELECT pg_get_constraintdef(oid) def FROM pg_constraint WHERE conrelid='app.b001s3_esign_notices'::regclass AND contype='u' ORDER BY 1`)).rows.map(r => r.def);
  assert.ok(unique.includes("UNIQUE (org_id, id)"), unique.join("; "));
});

test("B001S3BELL-RED-OWNER: an owner e-sign bell row reaches the owner through the session readers", async () => {
  let listed = false, dest: string | null = null;
  try {
    const admin = await actor(USERS.admin, "staff", "admin");
    const s = await sentSigning(admin);
    assert.equal(await write("b001s3_bell_signer", ORG_ID, s.version, s.owner), 1);
    const owner = await actor(s.owner, "owner", null);
    listed = (await inner(owner)).some(r => r.kind === "esign_sign_requested");
    const row = (await c.query<{ id: string }>(`SELECT r.id::text FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.id=r.event_id JOIN app.b001s3_esign_notices n ON n.id=e.esign_notice_id
      WHERE n.version_id=$1 AND r.persona='owner'`, [s.version])).rows[0];
    const opened = await centerSessionOpen(session(owner), row.id);
    dest = opened?.destination ? `${opened.destination.kind}:${opened.destination.ref === s.version}:${opened.destination.lease === s.lease}` : null;
  } catch (error) { assert.fail(`B001S3BELL-RED-OWNER: owner e-sign row not listed (${String((error as Error).message)})`); }
  assert.ok(listed, "B001S3BELL-RED-OWNER: owner e-sign row not listed");
  assert.equal(dest, "esign:true:true");
});

// ---------- head behaviour ----------
test("FK witness: the r3 notices shape without UNIQUE(org_id,id) cannot carry the center FK; the fixed shape can", async () => {
  await c.query("BEGIN");
  try {
    await c.query("CREATE TEMP TABLE r3_notices(id uuid PRIMARY KEY, org_id uuid NOT NULL, version_id uuid, kind text, subject_user_id uuid, UNIQUE(org_id,version_id,kind,subject_user_id)) ON COMMIT DROP");
    await c.query("CREATE TEMP TABLE r3_events(id uuid PRIMARY KEY, org_id uuid, esign_notice_id uuid) ON COMMIT DROP");
    await c.query("SAVEPOINT r3");
    await refused(c.query("ALTER TABLE r3_events ADD FOREIGN KEY (org_id,esign_notice_id) REFERENCES r3_notices(org_id,id)"), "42830");
    await c.query("ROLLBACK TO SAVEPOINT r3");
    await c.query("ALTER TABLE r3_notices ADD UNIQUE (org_id,id)");
    await c.query("ALTER TABLE r3_events ADD FOREIGN KEY (org_id,esign_notice_id) REFERENCES r3_notices(org_id,id)");
  } finally { await c.query("ROLLBACK"); }
});

test("catalog: writers service-only definers; helpers, guard and table closed; constraints exact", async () => {
  const fns = (await c.query<{ sig: string; definer: boolean; config: string[] | null; service: boolean; auth: boolean; anon: boolean; pub: boolean; vol: string }>(
    `SELECT p.oid::regprocedure::text sig,p.prosecdef definer,p.proconfig config,p.provolatile vol,has_function_privilege('service_role',p.oid,'EXECUTE') service,
       has_function_privilege('authenticated',p.oid,'EXECUTE') auth,has_function_privilege('anon',p.oid,'EXECUTE') anon,
       EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') pub
     FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='app' AND p.proname LIKE 'b001s3\\_%' ORDER BY 1`)).rows;
  assert.deepEqual(fns.map(f => [f.sig, f.definer, f.service, f.auth, f.anon, f.pub]), [
    ["app.b001s3_bell_document_checked(uuid,uuid,uuid)", true, true, false, false, false],
    ["app.b001s3_bell_enabled(uuid)", true, false, false, false, false],
    ["app.b001s3_bell_expired(uuid,uuid)", true, true, false, false, false],
    ["app.b001s3_bell_halted(uuid,uuid,uuid)", true, true, false, false, false],
    ["app.b001s3_bell_sender(uuid,uuid)", true, false, false, false, false],
    ["app.b001s3_bell_signer(uuid,uuid,uuid)", true, true, false, false, false],
    ["app.b001s3_esign_notice_guard()", false, false, false, false, false],
  ]);
  for (const f of fns) assert.equal(f.config?.[0], "search_path=pg_catalog, pg_temp", f.sig);
  // The guard's authority (the table owner) is the role that owns both writers.
  const owners = (await c.query<{ same: boolean }>(`SELECT (SELECT relowner FROM pg_class WHERE oid='app.b001s3_esign_notices'::regclass) = ALL(ARRAY(SELECT proowner FROM pg_proc
    WHERE oid IN ('app.b001s3_bell_signer(uuid,uuid,uuid)'::regprocedure,'app.b001s3_bell_halted(uuid,uuid,uuid)'::regprocedure,'app.b001s3_bell_expired(uuid,uuid)'::regprocedure))) same`)).rows[0];
  assert.equal(owners.same, true);
  const table = (await c.query<{ rls: boolean; granted: boolean }>(`SELECT cl.relrowsecurity rls, EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname IN ('anon','authenticated','service_role')
    AND has_table_privilege(r.rolname,cl.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')) granted FROM pg_class cl WHERE cl.oid='app.b001s3_esign_notices'::regclass`)).rows[0];
  assert.deepEqual(table, { rls: true, granted: false });
  const checks = Object.fromEntries((await c.query<{ name: string; def: string; valid: boolean }>(`SELECT conname name,pg_get_constraintdef(oid) def,convalidated valid FROM pg_constraint
    WHERE conrelid='app.b028_center_events'::regclass AND conname IN ('b028_center_events_kind_check','b017_center_exact_source')`)).rows.map(r => [r.name, r]));
  assert.ok(checks.b028_center_events_kind_check.valid && checks.b017_center_exact_source.valid);
  for (const k of ["esign_sign_requested", "esign_signer_assigned", "esign_objected", "esign_identity_failed", "esign_expired", "vendor_job_assigned", "rent_due"]) assert.match(checks.b028_center_events_kind_check.def, new RegExp(`'${k}'`));
  // The exact-source CHECK refuses an e-sign kind with any other source and a non-e-sign kind with an e-sign notice.
  await c.query("BEGIN");
  try {
    // A b010 source created here (deterministic fixture), then an e-sign kind pointing at it.
    const bill = (await c.query<{ lease: string; invoice: string }>(`SELECT i.lease_id::text lease, i.id::text invoice FROM invoices i WHERE i.org_id=$1 ORDER BY i.id LIMIT 1`, [ORG_ID])).rows[0];
    assert.ok(bill, "seeded invoice");
    const b010 = (await c.query<{ id: string; at: string }>(`INSERT INTO app.b010_source_events(org_id,lease_id,invoice_id,kind,occurrence_key,local_date) VALUES($1,$2,$3,'rent_due',$4,current_date)
      RETURNING id::text, created_at::text at`, [ORG_ID, bill.lease, bill.invoice, `b001s3bell-${randomUUID()}`])).rows[0];
    await c.query("SAVEPOINT x");
    await refused(c.query(`INSERT INTO app.b028_center_events(org_id,kind,b010_event_id,occurred_at) VALUES($1,'esign_objected',$2,$3)`, [ORG_ID, b010.id, b010.at]), "23514", undefined, "b017_center_exact_source");
    await c.query("ROLLBACK TO SAVEPOINT x");
    await refused(c.query(`INSERT INTO app.b028_center_events(org_id,kind,esign_notice_id,occurred_at) VALUES($1,'rent_due',gen_random_uuid(),now())`, [ORG_ID]), "23514", undefined, "b017_center_exact_source");
  } finally { await c.query("ROLLBACK"); }
});

test("writers: signer rows for tenant and owner, halted rows for the sender and every admin; replay writes nothing; zero outbound", async () => {
  const before = await outbound();
  const manager = await actor(USERS.manager, "staff", "manager");
  const s = await sentSigning(manager);
  assert.equal(await write("b001s3_bell_signer", ORG_ID, s.version, s.tenant), 1);
  assert.equal(await write("b001s3_bell_signer", ORG_ID, s.version, s.owner), 1);
  assert.equal(await write("b001s3_bell_signer", ORG_ID, s.version, s.tenant), 0, "replay");
  const notice = (await c.query<{ sender: string; lease: string; case_id: string }>(`SELECT DISTINCT sender_user_id::text sender, lease_id::text lease, case_id::text FROM app.b001s3_esign_notices WHERE version_id=$1`, [s.version])).rows;
  assert.deepEqual(notice, [{ sender: USERS.manager, lease: s.lease, case_id: s.caseId }], "sender = the actor of the send domain event");
  assert.deepEqual(await recipients(s.version), [
    { kind: "esign_sign_requested", persona: "owner", user: s.owner, contact: s.ownerContact, member: null },
    { kind: "esign_sign_requested", persona: "tenant", user: s.tenant, contact: s.tenantContact, member: null },
  ]);
  // The tenant objects through the real domain path; the version is halted.
  const tenant = await actor(s.tenant, "tenant", null);
  await repo.apply(tenant, s.caseId, { type: "object", versionId: s.version, signerId: s.tenant, at: new Date().toISOString() });
  await refused(write("b001s3_bell_signer", ORG_ID, s.version, s.owner), "23514", /E-sign notice unavailable/);
  await refused(write("b001s3_bell_halted", ORG_ID, s.version, s.owner), "23514", /Invalid recipient/);
  const adminB = await user("adminB");
  await c.query(`INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')`, [ORG_ID, adminB]);
  const n = await write("b001s3_bell_halted", ORG_ID, s.version, s.tenant);
  assert.equal(n, 3, "sender (manager) + two admins; accountant and maintenance excluded");
  assert.deepEqual((await recipients(s.version)).filter(r => r.kind === "esign_objected").map(r => [r.persona, r.user]).sort(),
    [["staff", USERS.admin], ["staff", USERS.manager], ["staff", adminB]].sort());
  assert.equal(await write("b001s3_bell_halted", ORG_ID, s.version, s.tenant), 0, "replay");
  // An admin sender is one of the admins (deduplicated); another manager is not a recipient.
  const admin = await actor(USERS.admin, "staff", "admin");
  const s2 = await sentSigning(admin);
  await repo.apply(await actor(s2.tenant, "tenant", null), s2.caseId, { type: "object", versionId: s2.version, signerId: s2.tenant, at: new Date().toISOString() });
  assert.equal(await write("b001s3_bell_halted", ORG_ID, s2.version, s2.tenant), 2);
  assert.deepEqual((await recipients(s2.version)).map(r => r.user).sort(), [USERS.admin, adminB].sort());
  await c.query(`UPDATE org_members SET status='suspended' WHERE org_id=$1 AND user_id=$2`, [ORG_ID, adminB]);
  assert.deepEqual(await outbound(), before, "no LINE / Email / delivery / usage row");
});

test("writers: identity failure, paused members, company signer (S3a role in a rolled-back transaction)", async () => {
  const manager = await actor(USERS.manager, "staff", "manager");
  const s = await sentSigning(manager);
  const before = await outbound();
  const halt = async () => {
    await c.query(`UPDATE esign_signers SET state=jsonb_set(state,'{identity}',jsonb_build_object('method','email','result','failed','at',now(),'attempts',5)) WHERE version_id=$1 AND id=$2`, [s.version, s.tenant]);
    await c.query(`UPDATE esign_versions SET state=state || '{"halted":"identity_failed"}'::jsonb WHERE id=$1`, [s.version]);
  };
  // identity_failed: kind from the version's halted state; subject must be the failed signer.
  assert.equal(await write("b001s3_bell_halted", ORG_ID, s.version, s.tenant, { rollback: true, setup: halt,
    after: async () => {
      assert.deepEqual((await recipients(s.version)).map(r => r.kind), ["esign_identity_failed", "esign_identity_failed"]);
      assert.deepEqual(await outbound(), before, "no outbound row inside the writer's transaction");
    } }), 2);
  await refused(write("b001s3_bell_halted", ORG_ID, s.version, s.owner, { rollback: true, setup: halt }), "23514", /Invalid recipient/);
  // Pause (B-056): trial ended, kept member = the seeded admin → the manager sender is paused. As for every other center kind,
  // the recipient snapshot does not test the pause (design note r2 §1): a paused member cannot open the center and sees the
  // row only once unpaused.
  const pause = async () => {
    await halt();
    await c.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='pricing_trial'`, [ORG_ID]);
    await c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"pricing_trial":true}'::jsonb WHERE id=$1`, [ORG_ID]);
    await c.query(`INSERT INTO app.b056_org_trials(org_id,trial_plan,trial_source,trial_started_at,trial_ends_at,kept_member_id) VALUES($1,'standard','settings',now()-interval '15 days',clock_timestamp()-interval '1 hour',$2)
      ON CONFLICT (org_id) DO UPDATE SET trial_ends_at=EXCLUDED.trial_ends_at, kept_member_id=EXCLUDED.kept_member_id, paid_plan=NULL`, [ORG_ID, await memberId(USERS.admin)]);
  };
  assert.equal(await write("b001s3_bell_halted", ORG_ID, s.version, s.tenant, { rollback: true, setup: pause,
    after: async () => {
      assert.equal((await c.query<{ p: boolean }>(`SELECT app.b056_member_paused($1,$2) p`, [ORG_ID, USERS.manager])).rows[0].p, true, "fixture: the manager is paused");
      assert.deepEqual((await recipients(s.version)).map(r => r.user).sort(), [USERS.admin, USERS.manager].sort());
      assert.deepEqual(await outbound(), before, "no outbound row inside the writer's transaction");
    } }), 2);
  // Company signer: S3a adds party_role 'company'; emulate it here and roll back.
  const company = async (signer: string) => {
    await c.query(`ALTER TABLE esign_signers DROP CONSTRAINT esign_signers_party_role_check`);
    await c.query(`ALTER TABLE esign_signers ADD CONSTRAINT esign_signers_party_role_check CHECK (party_role IN ('owner','tenant','company')) NOT VALID`);
    await c.query(`ALTER TABLE esign_signers DISABLE TRIGGER USER`);
    await c.query(`INSERT INTO esign_signers(version_id,id,party_role,email,state) VALUES($1,$2,'company','c@example.test','{}'::jsonb)`, [s.version, signer]);
    await c.query(`ALTER TABLE esign_signers ENABLE TRIGGER USER`);
  };
  assert.equal(await write("b001s3_bell_signer", ORG_ID, s.version, USERS.admin, { rollback: true, setup: () => company(USERS.admin),
    after: async () => {
      assert.deepEqual(await recipients(s.version), [{ kind: "esign_signer_assigned", persona: "staff", user: USERS.admin, contact: null, member: await memberId(USERS.admin) }]);
      assert.deepEqual(await outbound(), before, "no outbound row inside the writer's transaction");
    } }), 1);
  assert.equal(await write("b001s3_bell_signer", ORG_ID, s.version, USERS.manager, { rollback: true, setup: () => company(USERS.manager) }), 0, "the sender as company signer: no bell");
  await refused(write("b001s3_bell_signer", ORG_ID, s.version, USERS.accountant, { rollback: true, setup: () => company(USERS.accountant) }), "23514", /Invalid recipient/);
  assert.deepEqual(await recipients(s.version), []);
  assert.deepEqual(await outbound(), before);
});

test("denials: cross-org, wrong recipient, forged and late recipients, client roles, direct inserts", async () => {
  const admin = await actor(USERS.admin, "staff", "admin");
  const s = await sentSigning(admin);
  // Cross-org: org B (flag ON for this call) cannot write for org A's version; with org B's flag OFF it writes nothing.
  assert.equal(await write("b001s3_bell_signer", ORG2_ID, s.version, s.tenant), 0);
  await refused(write("b001s3_bell_signer", ORG2_ID, s.version, s.tenant, { setup: () => c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"brand_v2":true,"brand_v3":true,"esign_bell":true}'::jsonb WHERE id=$1`, [ORG2_ID]) }),
    "23514", /E-sign notice unavailable/);
  await refused(write("b001s3_bell_halted", ORG2_ID, s.version, s.tenant, { setup: () => c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"brand_v2":true,"brand_v3":true,"esign_bell":true}'::jsonb WHERE id=$1`, [ORG2_ID]) }),
    "23514", /E-sign notice unavailable/);
  // Not a signer, unknown version, NULL.
  await refused(write("b001s3_bell_signer", ORG_ID, s.version, USERS.tenant2), "23514", /Invalid recipient/);
  await refused(write("b001s3_bell_signer", ORG_ID, randomUUID(), s.tenant), "23514", /E-sign notice unavailable/);
  await refused(write("b001s3_bell_signer", ORG_ID, s.version, null as unknown as string), "22023");
  // A signer whose contact is archived, or an owner who is no longer current, has no recipient.
  await refused(write("b001s3_bell_signer", ORG_ID, s.version, s.tenant, { setup: () => c.query(`UPDATE contacts SET archived_at=now() WHERE id=$1`, [s.tenantContact]) }), "23514", /Invalid recipient/);
  await refused(write("b001s3_bell_signer", ORG_ID, s.version, s.owner, { setup: () => c.query(`UPDATE property_owners SET effective_to=current_date-1 WHERE owner_contact_id=$1`, [s.ownerContact]) }), "23514", /Invalid recipient/);
  // Client roles cannot execute the writers or read the table; service_role cannot insert a notice directly.
  for (const role of ["anon", "authenticated"]) {
    await refused(write("b001s3_bell_signer", ORG_ID, s.version, s.tenant, { role }), "42501");
    await c.query("BEGIN");
    try { await c.query(`SET LOCAL ROLE ${role}`); await refused(c.query("SELECT 1 FROM app.b001s3_esign_notices"), "42501"); } finally { await c.query("ROLLBACK"); }
  }
  await c.query("BEGIN");
  try {
    await c.query("SET LOCAL ROLE service_role");
    await refused(c.query(`INSERT INTO app.b001s3_esign_notices(org_id,lease_id,case_id,version_id,kind,subject_user_id) VALUES($1,$2,$3,$4,'esign_sign_requested',$5)`, [ORG_ID, s.lease, s.caseId, s.version, s.tenant]), "42501");
  } finally { await c.query("ROLLBACK"); }
  // Forged recipients, inserted by the table owner in the writer's own transaction: another tenant, a manager who is not the
  // sender on a halted row, an owner persona for a tenant notice. And any recipient added in a later transaction.
  await c.query("BEGIN");
  let event = "";
  try {
    await c.query("SET LOCAL ROLE service_role");
    assert.equal((await c.query<{ n: number }>(`SELECT app.b001s3_bell_signer($1,$2,$3) n`, [ORG_ID, s.version, s.tenant])).rows[0].n, 1);
    await c.query("RESET ROLE");
    event = (await c.query<{ id: string }>(`SELECT e.id::text FROM app.b028_center_events e JOIN app.b001s3_esign_notices n ON n.id=e.esign_notice_id WHERE n.version_id=$1`, [s.version])).rows[0].id;
    const other = (await c.query<{ user: string; contact: string }>(`SELECT c.user_id::text AS user, c.id::text contact FROM contacts c WHERE c.org_id=$1 AND c.is_tenant AND c.user_id IS NOT NULL AND c.user_id<>$2 LIMIT 1`, [ORG_ID, s.tenant])).rows[0];
    for (const [persona, principal, contact, member] of [["tenant", other.user, other.contact, null], ["owner", s.owner, s.ownerContact, null], ["staff", USERS.manager, null, await memberId(USERS.manager)]] as const) {
      await c.query("SAVEPOINT f");
      await refused(c.query(`INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,contact_id,member_id) VALUES($1,$2,$3,$4,$5,$6)`, [ORG_ID, event, persona, principal, contact, member]), "23514", /Invalid recipient/);
      await c.query("ROLLBACK TO SAVEPOINT f");
    }
    await c.query("COMMIT");
  } catch (error) { await c.query("ROLLBACK"); throw error; }
  await refused(c.query(`INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,contact_id) VALUES($1,$2,'tenant',$3,$4)`, [ORG_ID, event, s.tenant, s.tenantContact]), "23514", /Historical recipient unavailable/);
  // Halted notice sent by an admin: a manager who is not the sender, an accountant and a tenant are refused in the writer's own
  // transaction; the sender-admin path is the writer's.
  const h = await sentSigning(admin);
  await repo.apply(await actor(h.tenant, "tenant", null), h.caseId, { type: "object", versionId: h.version, signerId: h.tenant, at: new Date().toISOString() });
  await c.query("BEGIN");
  try {
    await c.query("SET LOCAL ROLE service_role");
    assert.equal((await c.query<{ n: number }>(`SELECT app.b001s3_bell_halted($1,$2,$3) n`, [ORG_ID, h.version, h.tenant])).rows[0].n, 1, "the admin sender only");
    await c.query("RESET ROLE");
    const halted = (await c.query<{ id: string }>(`SELECT e.id::text FROM app.b028_center_events e JOIN app.b001s3_esign_notices n ON n.id=e.esign_notice_id WHERE n.version_id=$1 AND e.kind='esign_objected'`, [h.version])).rows[0].id;
    for (const [persona, principal, contact, member] of [["staff", USERS.manager, null, await memberId(USERS.manager)], ["staff", USERS.accountant, null, await memberId(USERS.accountant)],
      ["tenant", h.tenant, h.tenantContact, null]] as const) {
      await c.query("SAVEPOINT f");
      await refused(c.query(`INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,contact_id,member_id) VALUES($1,$2,$3,$4,$5,$6)`, [ORG_ID, halted, persona, principal, contact, member]), "23514", /Invalid recipient/);
      await c.query("ROLLBACK TO SAVEPOINT f");
    }
  } finally { await c.query("ROLLBACK"); }
  // A signed signer and a closed (voided) version are refused.
  const v = await sentSigning(admin);
  await refused(write("b001s3_bell_signer", ORG_ID, v.version, v.tenant, { setup: async () => {
    await c.query(`ALTER TABLE esign_signers DISABLE TRIGGER USER`);
    await c.query(`UPDATE esign_signers SET signed_at=now() WHERE version_id=$1 AND id=$2`, [v.version, v.tenant]);
    await c.query(`ALTER TABLE esign_signers ENABLE TRIGGER USER`);
  } }), "23514", /Invalid recipient/);
  await repo.voidUnsigned(admin, v.caseId, v.version, "Synthetic void", new Date().toISOString());
  await refused(write("b001s3_bell_signer", ORG_ID, v.version, v.tenant), "23514", /E-sign notice unavailable/);
  // Concurrent replay: two sessions write the same notice at once; exactly one row set results.
  const r = await sentSigning(admin);
  const second = new Client({ connectionString: process.env.DATABASE_URL }); await second.connect();
  try {
    const call = (client: Client) => client.query<{ n: number }>(`SELECT app.b001s3_bell_signer($1,$2,$3) n`, [ORG_ID, r.version, r.tenant]);
    await c.query("BEGIN"); await second.query("BEGIN");
    await c.query("SET LOCAL ROLE service_role"); await second.query("SET LOCAL ROLE service_role");
    const first = (await call(c)).rows[0].n;
    const pending = call(second).then(x => x.rows[0].n, e => e);
    await c.query("COMMIT");
    const late = await pending;
    await second.query(late instanceof Error ? "ROLLBACK" : "COMMIT");
    assert.equal(first, 1);
    assert.ok(late === 0 || code(late) === "55P03", `second writer: ${String(late)}`);
    assert.equal((await recipients(r.version)).length, 1);
  } finally { await second.end(); }
  await refused(c.query(`UPDATE app.b001s3_esign_notices SET kind='esign_objected' WHERE version_id=$1`, [s.version]), "42501", /Immutable notification/);
  // Another tenant's session never lists or opens the row; the recipient's own session does.
  const rid = (await c.query<{ id: string }>(`SELECT r.id::text FROM app.b028_center_recipients r WHERE r.event_id=$1`, [event])).rows[0].id;
  const other = await actor(USERS.tenant, "tenant", null), own = await actor(s.tenant, "tenant", null);
  assert.ok(!(await inner(other)).some(r => r.recipient_id === rid));
  assert.equal(await centerSessionOpen(session(other), rid), null);
  assert.ok((await inner(own)).some(r => r.recipient_id === rid));
});

test("flag: OFF writes nothing and hides stored rows; readers and destinations for staff, tenant and owner", async () => {
  const manager = await actor(USERS.manager, "staff", "manager");
  const s = await sentSigning(manager);
  assert.equal(await write("b001s3_bell_signer", ORG_ID, s.version, s.tenant), 1);
  assert.equal(await write("b001s3_bell_signer", ORG_ID, s.version, s.owner), 1);
  await repo.apply(await actor(s.tenant, "tenant", null), s.caseId, { type: "object", versionId: s.version, signerId: s.tenant, at: new Date().toISOString() });
  assert.equal(await write("b001s3_bell_halted", ORG_ID, s.version, s.tenant), 2);
  const rid = async (persona: string, u: string) => (await c.query<{ id: string }>(`SELECT r.id::text FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.id=r.event_id
    JOIN app.b001s3_esign_notices n ON n.id=e.esign_notice_id WHERE n.version_id=$1 AND r.persona=$2 AND r.principal_user_id=$3`, [s.version, persona, u])).rows[0].id;
  const tenant = await actor(s.tenant, "tenant", null), owner = await actor(s.owner, "owner", null);
  const cases: [Actor, string, string][] = [[manager, "staff", "esign_objected"], [tenant, "tenant", "esign_sign_requested"], [owner, "owner", "esign_sign_requested"]];
  for (const [a, persona, kind] of cases) {
    const id = await rid(persona, a.userId);
    assert.ok((await inner(a)).some(r => r.recipient_id === id && r.kind === kind), `${persona} listed by the DB reader`);
    // MGT-158-AC20 (Round 21): the lists show the row, with the fixed title for its kind and the place for the sub-line.
    const row = (await centerSessionPage(session(a))).items.find(i => i.recipient_id === id);
    assert.ok(row, `${persona} 3.0 list shows it`);
    assert.equal(row.kind, kind); assert.equal(row.place, s.place);
    assert.equal(centerCopy("zh-TW").kinds[row.kind], TITLES[kind]);
    assert.ok((await centerSessionItems(session(a))).items.some(i => i.recipient_id === id && i.kind === kind), `${persona} legacy list shows it`);
    const opened = await centerSessionOpen(session(a), id);
    assert.ok(opened?.destination, persona);
    assert.deepEqual([opened.item.kind, opened.destination.kind, opened.destination.ref, opened.destination.lease, opened.destination.property], [kind, "esign", s.version, s.lease, s.property]);
    assert.equal(opened.item.place, s.place);
    const landing = await sessionLanding(session(a), opened, { billCursor: async () => ({ found: false }) });
    const url = new URL(landing.location, "https://app.example.test");
    assert.equal(url.searchParams.get("via"), "n");
    assert.equal(url.searchParams.get("nk"), kind);
    if (persona === "staff") { assert.equal(url.pathname, `/m/leases/${s.lease}`); assert.equal(landing.noticeCookie, true); }
    if (persona === "tenant") { assert.equal(url.pathname, "/t/lease"); assert.equal(url.searchParams.get("lease"), s.lease); assert.equal(landing.leaseCookie, s.lease); }
    if (persona === "owner") assert.equal(url.pathname, `/o/leases/${s.lease}/esign`);
    assert.ok(!landing.location.includes(s.version), "the version id is not put in the URL");
  }
  // The owner's row disappears once they are no longer a current owner (in-loop and final re-checks).
  await c.query("BEGIN");
  try {
    await c.query(`UPDATE property_owners SET effective_to=current_date WHERE owner_contact_id=$1`, [s.ownerContact]);
    await c.query(`SELECT set_config('request.jwt.claim.sub',$1,true)`, [s.owner]);
    await c.query("SET LOCAL ROLE service_role");
    assert.equal((await c.query(`SELECT 1 FROM app.b028_center_session($1,$1,'live',$2,'owner',NULL,NULL,NULL) WHERE kind LIKE 'esign%'`, [ORG_ID, owner.sessionId])).rowCount, 0);
  } finally { await c.query("ROLLBACK"); }
  // An expiry row stored while ON (so the OFF check below covers that kind too).
  await c.query(`UPDATE esign_versions SET state=state || jsonb_build_object('signBy',$2::text) WHERE id=$1`, [s.version, new Date(Date.now() - 60_000).toISOString()]);
  assert.equal(await write("b001s3_bell_expired", ORG_ID, s.version, null), 2);
  assert.ok((await inner(manager)).some(r => r.kind === "esign_expired"), "expiry row listed while ON");
  // Flag OFF: the reader hides stored rows and the writers write nothing.
  await c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"esign_bell":false}'::jsonb WHERE id=$1`, [ORG_ID]);
  try {
    for (const [a] of cases) assert.ok(!(await inner(a)).some(r => r.kind.startsWith("esign_")), "hidden while OFF");
    assert.equal(await centerSessionOpen(session(tenant), await rid("tenant", s.tenant)), null);
    const s2 = await sentSigning(manager);
    const counts = async () => (await c.query<{ n: string }>(`SELECT (SELECT count(*) FROM app.b001s3_esign_notices)||'/'||(SELECT count(*) FROM app.b028_center_events)||'/'||(SELECT count(*) FROM app.b028_center_recipients) n`)).rows[0].n;
    const n0 = (await c.query<{ n: number }>("SELECT count(*)::int n FROM app.b001s3_esign_notices")).rows[0].n;
    // The expiry writer is also a no-op while OFF, even for an expired signing; nothing is written.
    const c0 = await counts();
    assert.equal(await write("b001s3_bell_expired", ORG_ID, s2.version, null, { setup: () => c.query(`UPDATE esign_versions SET state=state || jsonb_build_object('signBy',$2::text) WHERE id=$1`,
      [s2.version, new Date(Date.now() - 60_000).toISOString()]) }), 0);
    assert.equal(await write("b001s3_bell_expired", ORG_ID, randomUUID(), null), 0, "OFF answers before reading anything");
    assert.equal(await counts(), c0);
    assert.equal(await write("b001s3_bell_signer", ORG_ID, s2.version, s2.tenant), 0);
    assert.equal(await write("b001s3_bell_signer", ORG_ID, randomUUID(), s2.tenant), 0, "OFF answers before reading anything");
    assert.equal((await c.query<{ n: number }>("SELECT count(*)::int n FROM app.b001s3_esign_notices")).rows[0].n, n0);
    // brand_v3 off also turns it off (3.0 only).
    await c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"esign_bell":true,"brand_v3":false}'::jsonb WHERE id=$1`, [ORG_ID]);
    assert.equal(await write("b001s3_bell_signer", ORG_ID, s2.version, s2.tenant), 0);
    await c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"esign_bell":"true","brand_v3":true}'::jsonb WHERE id=$1`, [ORG_ID]);
    assert.equal(await write("b001s3_bell_signer", ORG_ID, s2.version, s2.tenant), 0, "a string is not true");
  } finally {
    await c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"esign_bell":true,"brand_v3":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  }
});

test("MGT-158-AC21 expiry: the sender (manager) and every admin, signers none, once per version; refused before the deadline; titles", async () => {
  for (const [kind, title] of Object.entries(TITLES)) assert.equal(centerCopy("zh-TW").kinds[kind as keyof ReturnType<typeof centerCopy>["kinds"]], title);
  const manager = await actor(USERS.manager, "staff", "manager");
  const s = await sentSigning(manager);
  const before = await outbound();
  const signBy = (at: string) => () => c.query(`UPDATE esign_versions SET state=state || jsonb_build_object('signBy',$2::text) WHERE id=$1`, [s.version, at]);
  // No deadline (today's v2 state), a future deadline, or a malformed one: refused.
  await refused(write("b001s3_bell_expired", ORG_ID, s.version, null), "23514", /E-sign notice unavailable/);
  await refused(write("b001s3_bell_expired", ORG_ID, s.version, null, { setup: signBy(new Date(Date.now() + 3600_000).toISOString()) }), "23514", /E-sign notice unavailable/);
  await refused(write("b001s3_bell_expired", ORG_ID, s.version, null, { setup: signBy("tomorrow") }), "23514", /E-sign notice unavailable/);
  // Cross-org with org B's flag on: refused.
  await refused(write("b001s3_bell_expired", ORG2_ID, s.version, null, { setup: async () => {
    await signBy(new Date(Date.now() - 60_000).toISOString())();
    await c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"brand_v2":true,"brand_v3":true,"esign_bell":true}'::jsonb WHERE id=$1`, [ORG2_ID]);
  } }), "23514", /E-sign notice unavailable/);
  // Every signer signed: nothing has expired.
  await refused(write("b001s3_bell_expired", ORG_ID, s.version, null, { setup: async () => {
    await signBy(new Date(Date.now() - 60_000).toISOString())();
    await c.query(`ALTER TABLE esign_signers DISABLE TRIGGER USER`);
    await c.query(`UPDATE esign_signers SET signed_at=now() WHERE version_id=$1`, [s.version]);
    await c.query(`ALTER TABLE esign_signers ENABLE TRIGGER USER`);
  } }), "23514", /E-sign notice unavailable/);
  // Past the deadline with a signer unsigned: the manager sender and the admin; no tenant or owner row.
  assert.equal(await write("b001s3_bell_expired", ORG_ID, s.version, null, { setup: signBy(new Date(Date.now() - 60_000).toISOString()),
    after: async () => assert.deepEqual(await outbound(), before, "no outbound row inside the writer's transaction") }), 2);
  assert.deepEqual((await recipients(s.version)).map(r => [r.kind, r.persona, r.user]).sort(),
    [["esign_expired", "staff", USERS.admin], ["esign_expired", "staff", USERS.manager]].sort());
  assert.equal(await write("b001s3_bell_expired", ORG_ID, s.version, null), 0, "once per version");
  assert.equal((await c.query<{ n: number }>(`SELECT count(*)::int n FROM app.b001s3_esign_notices WHERE version_id=$1 AND kind='esign_expired' AND subject_user_id IS NULL`, [s.version])).rows[0].n, 1);
  // A signer is never an expiry recipient (forged insert in the writer's own transaction), and a halted version can also expire.
  const h = await sentSigning(manager);
  await repo.apply(await actor(h.tenant, "tenant", null), h.caseId, { type: "object", versionId: h.version, signerId: h.tenant, at: new Date().toISOString() });
  await c.query("BEGIN");
  try {
    await c.query(`UPDATE esign_versions SET state=state || jsonb_build_object('signBy',$2::text) WHERE id=$1`, [h.version, new Date(Date.now() - 60_000).toISOString()]);
    await c.query("SET LOCAL ROLE service_role");
    assert.equal((await c.query<{ n: number }>(`SELECT app.b001s3_bell_expired($1,$2) n`, [ORG_ID, h.version])).rows[0].n, 2);
    await c.query("RESET ROLE");
    const ev = (await c.query<{ id: string }>(`SELECT e.id::text FROM app.b028_center_events e JOIN app.b001s3_esign_notices n ON n.id=e.esign_notice_id WHERE n.version_id=$1 AND e.kind='esign_expired'`, [h.version])).rows[0].id;
    for (const [persona, principal, contact, member] of [["tenant", h.tenant, h.tenantContact, null], ["owner", h.owner, h.ownerContact, null], ["staff", USERS.accountant, null, await memberId(USERS.accountant)]] as const) {
      await c.query("SAVEPOINT f");
      await refused(c.query(`INSERT INTO app.b028_center_recipients(org_id,event_id,persona,principal_user_id,contact_id,member_id) VALUES($1,$2,$3,$4,$5,$6)`, [ORG_ID, ev, persona, principal, contact, member]), "23514", /Invalid recipient/);
      await c.query("ROLLBACK TO SAVEPOINT f");
    }
  } finally { await c.query("ROLLBACK"); }
  // The staff rows list with the expiry title and open the lease 簽約 card.
  const id = (await c.query<{ id: string }>(`SELECT r.id::text FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.id=r.event_id JOIN app.b001s3_esign_notices n ON n.id=e.esign_notice_id
    WHERE n.version_id=$1 AND r.principal_user_id=$2`, [s.version, USERS.manager])).rows[0].id;
  const row = (await centerSessionPage(session(manager))).items.find(i => i.recipient_id === id);
  assert.equal(row && centerCopy("zh-TW").kinds[row.kind], "簽署已過期");
  const opened = await centerSessionOpen(session(manager), id);
  assert.ok(opened?.destination);
  const landing = await sessionLanding(session(manager), opened, { billCursor: async () => ({ found: false }) });
  assert.equal(new URL(landing.location, "https://app.example.test").pathname, `/m/leases/${s.lease}`);
  assert.deepEqual(await outbound(), before);
});
