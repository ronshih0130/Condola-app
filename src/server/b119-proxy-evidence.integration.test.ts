import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { decideVendorCase } from "./b105-vendor-case";
import { recordProxyAcceptance, type ProxyAcceptanceInput } from "./b119-vendor-acceptance";
import { auditV3PageQuery, type RawAuditV3 } from "./b073-audit";
import { svc } from "./db";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { hashVendorToken, newVendorToken } from "./vendor-repair-rules";

// B-119 slice B2 (optional private screenshot + 操作紀錄, MGT-152-AC4/AC5; CoS 12/05), derived from the B1 suite's setup.
// B-119 slice B1 on a cloned disposable database: the real app.b119_* gateways, the real B-105 vendor gateway (Q-M2),
// the real B-011 / B-017 admission. MGT-152-AC4/AC5/AC6, Q-M2 (CoS 12/05). Synthetic users only; nothing is sent.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
const ORG_FLAGS = { vendor_dispatch: true, vendor_link: true, brand_v2: true, brand_v3: true, vendor_job_v3: true, vendor_proxy_acceptance: true };
const ON = (org = ORG_ID) => ({ enabled: true, allowed_org_ids: [org] });
const brandEnv = process.env.BRAND_V2;
type Role = "admin" | "manager" | "accountant" | "maintenance";
const staff: Partial<Record<Role, Session>> = {};
type Fixture = { ticket: string; job: string; token: string; contact: string };

async function setPlatform(key: string, value: unknown) {
  await db.query(`INSERT INTO public.platform_settings(key,value) VALUES($1,$2::jsonb) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`,
    [key, JSON.stringify(value)]);
}
async function orgFlags(org: string, patch: Record<string, unknown>) {
  await db.query("UPDATE public.organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1", [org, JSON.stringify(patch)]);
}
async function sessionRow(user: string) {
  const id = randomUUID();
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')",
    [id, user, hash(randomUUID())]);
  return id;
}
function staffSession(user: string, role: Role, sessionId: string, org = ORG_ID): Session {
  return { userId: user, sessionId, orgId: org, liveOrgId: org, role, kind: "staff", name: "Staff", email: "staff@example.test",
    environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
}

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try {
    process.env.DEMO_MODE = "true";
    process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
    await resetAndSeed();
  } finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
  delete process.env.BRAND_V2;
  await db.query("UPDATE public.organizations SET plan_tier='beta' WHERE id=ANY($1::uuid[])", [[ORG_ID, ORG2_ID]]);
  for (const org of [ORG_ID, ORG2_ID]) await orgFlags(org, ORG_FLAGS);
  for (const k of ["vendor_job_v3", "vendor_link"]) await setPlatform(k, { enabled: true, allowed_org_ids: [ORG_ID, ORG2_ID] });
  await setPlatform("vendor_proxy_acceptance", ON());
  for (const role of ["admin", "manager", "accountant", "maintenance"] as const) {
    staff[role] = staffSession(USERS[role], role, await sessionRow(USERS[role]));
  }
});

test.after(async () => {
  if (brandEnv === undefined) delete process.env.BRAND_V2; else process.env.BRAND_V2 = brandEnv;
  try { if (db) await db.end(); } finally { await clone?.cleanup(); }
});

/** A dispatched repair (status assigned) with the assigned vendor's live case-collaboration job and no decision yet. */
async function fixture(opts: { org?: string; scheduledOn?: string | null } = {}): Promise<Fixture> {
  const org = opts.org ?? ORG_ID;
  const ticket = randomUUID(), job = randomUUID(), token = newVendorToken();
  const contact = (await db.query(`INSERT INTO public.contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade)
    VALUES($1,true,$2,'+886900000119','plumbing') RETURNING id::text`, [org, `B-119 師傅 ${randomUUID().slice(0, 6)}`])).rows[0].id as string;
  const place = (await db.query("SELECT id FROM public.properties WHERE org_id=$1 AND archived_at IS NULL ORDER BY id LIMIT 1", [org])).rows[0].id;
  assert.equal((await db.query(`INSERT INTO public.maintenance_tickets
    (id,org_id,ticket_number,property_id,category,priority,status,title,cost_bearer,owner_approval,assigned_vendor_contact_id,scheduled_on)
    SELECT $1,$2,(SELECT coalesce(max(ticket_number),0)+1 FROM public.maintenance_tickets WHERE org_id=$2),
      $3,category,priority,'assigned','熱水器不熱',cost_bearer,owner_approval,$4,$6::date
    FROM public.maintenance_tickets WHERE org_id=$5 ORDER BY id LIMIT 1`,
  [ticket, org, place, contact, ORG_ID, opts.scheduledOn ?? null])).rowCount, 1);
  await db.query(`INSERT INTO public.repair_vendor_jobs
    (id,org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,created_by,
     scope,sharing_approved_at,sharing_approved_by,shared_description,vendor_contact_id)
    VALUES($1,$2,$3,'B-119 vendor','+886900000119','平日白天',$4,clock_timestamp()+interval '1 day',$6,
     'case_collaboration',clock_timestamp(),NULL,'熱水器不熱',$5)`, [job, org, ticket, hashVendorToken(token), contact, USERS.admin]);
  return { ticket, job, token, contact };
}
const input = (f: Fixture, patch: Partial<ProxyAcceptanceInput> = {}): ProxyAcceptanceInput =>
  ({ ticketId: f.ticket, jobId: f.job, requestId: randomUUID(), source: "phone", agreedOn: null, note: null, ...patch });
const sqlCode = (e: unknown) => (e as { cause?: { code?: string } }).cause?.code ?? (e as { code?: string }).code;
const count = async (sql: string, params: unknown[]) => Number((await db.query(sql, params)).rows[0].n);
const events = (f: Fixture) => count("SELECT count(*) n FROM app.b119_vendor_acceptance_events WHERE vendor_job_id=$1", [f.job]);
/** Every outbound queue (as B-095 / B-097): B1 sends and queues nothing. */
const OUTBOUND = ["app.b013_repair_event_outbox", "app.b028_delivery_attempts", "app.b028_notification_events", "app.b028_center_events",
  "app.b038_repair_pushes", "public.deliveries", "public.email_log", "public.line_push_usage", "public.messages", "public.notifications"];
async function outbound() {
  const out: Record<string, string> = {};
  for (const table of OUTBOUND) out[table] = (await db.query(`SELECT count(*)::text n FROM ${table}`)).rows[0].n;
  return out;
}


const sqlAs = (s: Session, sql: string, params: unknown[]) => svc(s.userId, async client => (await client.query(sql, params)).rows[0]?.r);
const pins = (s: Session) => [s.orgId, s.liveOrgId, s.environment, s.sessionId, false];
const prepare = (s: Session, f: Fixture, request: string, over: { job?: string; mime?: string; size?: number } = {}) => sqlAs(s,
  "SELECT app.b119_evidence_prepare($1,$2,$3,$4,$5,$6::uuid,$7::uuid,$8::uuid,$9,$10::int) r",
  [...pins(s), f.ticket, over.job ?? f.job, request, over.mime ?? "image/png", over.size ?? 1234]) as Promise<Record<string, unknown>>;
const bytes = (s: Session, intent: string, hash: string | null) => sqlAs(s,
  "SELECT app.b119_evidence_bytes($1,$2,$3,$4,$5,$6::uuid,$7) r", [...pins(s), intent, hash]) as Promise<Record<string, unknown>>;
const read = (s: Session, event: string) => sqlAs(s, "SELECT app.b119_evidence_read($1,$2,$3,$4,$5,$6::uuid) r", [...pins(s), event]) as Promise<Record<string, unknown> | null>;
const HASH = "a".repeat(64);
const denied = (e: unknown) => sqlCode(e) === "42501";
async function verified(s: Session, f: Fixture, request: string) {
  const p = await prepare(s, f, request);
  assert.equal(p.status, "prepared");
  const intent = p.intentId as string;
  const before = await bytes(s, intent, null);
  assert.equal(before.path, `org/${ORG_ID}/tickets/${f.ticket}/proxy-evidence/${intent}/sealed`);
  assert.equal(before.sha256, null);
  assert.equal((await bytes(s, intent, HASH)).sha256, HASH);
  return intent;
}
/** Age intents past their hour. The guard admits no column change but status/hash/event, so the fixture (the test
 * superuser) lifts it for this one statement only. */
async function expire(ids: string[]) {
  await db.query("BEGIN");
  try {
    await db.query("ALTER TABLE app.b119_evidence_intents DISABLE TRIGGER b119_evidence_guard");
    await db.query("UPDATE app.b119_evidence_intents SET expires_at=clock_timestamp()-interval '1 second' WHERE id=ANY($1::uuid[])", [ids]);
    await db.query("ALTER TABLE app.b119_evidence_intents ENABLE TRIGGER b119_evidence_guard");
    await db.query("COMMIT");
  } catch (error) { await db.query("ROLLBACK"); throw error; }
}
const intentRow = async (id: string) => (await db.query("SELECT status,attached_event_id::text event FROM app.b119_evidence_intents WHERE id=$1", [id])).rows[0];

test("MGT-152-AC4/AC5: admin and manager attach a verified screenshot; the event, the audit row and 操作紀錄 name it; nothing sent", async () => {
  const before = await outbound();
  for (const role of ["admin", "manager"] as const) {
    const f = await fixture(), requestId = randomUUID();
    const intent = await verified(staff[role]!, f, requestId);
    const r = await recordProxyAcceptance(staff[role]!, input(f, { requestId, evidenceId: intent }));
    assert.equal(r.status, "recorded", role);
    const event = (r as { eventId: string }).eventId;
    assert.deepEqual(await intentRow(intent), { status: "attached", event }, role);
    assert.equal((await db.query("SELECT evidence_id::text e FROM app.b119_vendor_acceptance_events WHERE id=$1", [event])).rows[0].e, intent);
    const audit = (await db.query("SELECT new_row FROM public.audit_log WHERE row_id=$1 AND event_type='vendor_acceptance_recorded'", [f.ticket])).rows;
    assert.equal(audit.length, 1); assert.equal(audit[0].new_row.evidence, true);
    assert.ok(!JSON.stringify(audit[0].new_row).includes(intent), "the audit row says there is a file, not where");
    // The file read: same admission; the sealed path and hash.
    assert.deepEqual(await read(staff[role]!, event), { path: `org/${ORG_ID}/tickets/${f.ticket}/proxy-evidence/${intent}/sealed`, mime: "image/png", size: 1234, sha256: HASH });
    // 操作紀錄 (R5-AUDIT query, the viewer's RLS): the proxy columns of this row.
    const built = auditV3PageQuery({ orgId: ORG_ID, actorId: USERS[role], tables: ["maintenance_tickets"], from: null, to: null, cursor: null, direction: "older", limit: 26 });
    const page = await svc(USERS[role], async client => (await client.query<RawAuditV3>(built.sql, built.params)).rows);
    const mine = page.find(x => x.row_id === f.ticket && x.event_type === "vendor_acceptance_recorded")!;
    const vendor = (await db.query("SELECT display_name FROM public.contacts WHERE id=$1", [f.contact])).rows[0].display_name;
    assert.deepEqual([mine.proxy_source, mine.proxy_event, mine.proxy_file, mine.proxy_vendor], ["phone", event, true, vendor], role);
  }
  assert.deepEqual(await outbound(), before, "0 outbound");
});

test("replay: the same request and file returns the first answer (prepare and bytes too); another file or none conflicts", async () => {
  const f = await fixture(), requestId = randomUUID();
  const intent = await verified(staff.admin!, f, requestId);
  const first = await recordProxyAcceptance(staff.admin!, input(f, { requestId, evidenceId: intent }));
  // A retried save: prepare returns the same (attached) intent, bytes with the same hash still answers, record replays.
  assert.deepEqual(await prepare(staff.admin!, f, requestId), { status: "prepared", intentId: intent, replayed: true });
  assert.equal((await bytes(staff.admin!, intent, HASH)).sha256, HASH);
  // Other bytes for a claimed intent: a terminal conflict, the claim unchanged (Gemini B2 MINOR 4).
  assert.deepEqual(await bytes(staff.admin!, intent, "b".repeat(64)), { status: "rejected_conflict" });
  assert.equal((await bytes(staff.admin!, intent, null)).sha256, HASH);
  assert.deepEqual(await recordProxyAcceptance(staff.admin!, input(f, { requestId, evidenceId: intent })), { ...first, replayed: true });
  assert.equal((await recordProxyAcceptance(staff.admin!, input(f, { requestId, evidenceId: null }))).status, "rejected_conflict");
  // A request already answered without a file cannot gain one.
  const g = await fixture(), plain = randomUUID();
  assert.equal((await recordProxyAcceptance(staff.admin!, input(g, { requestId: plain }))).status, "recorded");
  assert.deepEqual(await prepare(staff.admin!, g, plain), { status: "rejected_conflict" });
  // B1-shaped calls (11 arguments, no file) still resolve to the one writer.
  const h = await fixture();
  const eleven = await sqlAs(staff.admin!, "SELECT app.b119_staff_record_acceptance($1,$2,$3,$4,$5,$6::uuid,$7::uuid,$8::uuid,'phone',NULL,NULL) r",
    [...pins(staff.admin!), h.ticket, h.job, randomUUID()]) as Record<string, unknown>;
  assert.equal(eleven.status, "recorded");
  assert.equal(await events(f), 1);
});

test("a file is claimable only by its own request, actor, ticket and job, once, verified and unexpired", async () => {
  const f = await fixture(), requestId = randomUUID();
  const intent = await verified(staff.admin!, f, requestId);
  // Another request, another actor, an unverified intent, an expired one: rejected_invalid, nothing written.
  assert.equal((await recordProxyAcceptance(staff.admin!, input(f, { evidenceId: intent }))).status, "rejected_invalid", "another request");
  assert.equal((await recordProxyAcceptance(staff.manager!, input(f, { requestId, evidenceId: intent }))).status, "rejected_invalid", "another actor");
  await assert.rejects(bytes(staff.manager!, intent, null), denied, "another actor's bytes");
  const g = await fixture(), r2 = randomUUID();
  const pending = (await prepare(staff.admin!, g, r2)).intentId as string;
  assert.equal((await recordProxyAcceptance(staff.admin!, input(g, { requestId: r2, evidenceId: pending }))).status, "rejected_invalid", "unverified");
  const h = await fixture(), r3 = randomUUID();
  const old = await verified(staff.admin!, h, r3);
  await expire([old]);
  assert.equal((await recordProxyAcceptance(staff.admin!, input(h, { requestId: r3, evidenceId: old }))).status, "rejected_invalid", "expired");
  await assert.rejects(bytes(staff.admin!, old, HASH), denied, "expired bytes");
  // The file's own request on another ticket or job: rejected_invalid (Gemini B2 MINOR 2).
  const k = await fixture();
  assert.equal((await recordProxyAcceptance(staff.admin!, input(k, { requestId, evidenceId: intent }))).status, "rejected_invalid", "another ticket");
  assert.equal(await events(k), 0);
  assert.equal((await intentRow(intent)).status, "verified", "still claimable by its own save");
  assert.equal(await events(f) + await events(g), 0);
  // A closed ticket takes no file (Gemini B2 MINOR 3).
  const shut = await fixture();
  await db.query("UPDATE public.maintenance_tickets SET status='closed',closed_at=now() WHERE id=$1", [shut.ticket]);
  assert.deepEqual(await prepare(staff.admin!, shut, randomUUID()), { status: "rejected_closed" });
  assert.equal(Number((await db.query("SELECT count(*) n FROM app.b119_evidence_intents WHERE ticket_id=$1", [shut.ticket])).rows[0].n), 0);
  // Prepare refuses another ticket's job and a moved-on job.
  const other = await fixture();
  assert.deepEqual(await prepare(staff.admin!, f, randomUUID(), { job: other.job }), { status: "rejected_state" });
  assert.deepEqual(await prepare(staff.admin!, f, randomUUID(), { mime: "image/gif" }), { status: "rejected_invalid" });
  assert.deepEqual(await prepare(staff.admin!, f, randomUUID(), { size: 5242881 }), { status: "rejected_invalid" });
  // The same request id with another shape conflicts.
  assert.deepEqual(await prepare(staff.admin!, f, requestId, { size: 99 }), { status: "rejected_conflict" });
});

test("visibility: accountant, maintenance, owner, tenant, no caller (the vendor holds only a token) and another organization neither upload nor read", async () => {
  const f = await fixture(), requestId = randomUUID();
  const intent = await verified(staff.admin!, f, requestId);
  const r = await recordProxyAcceptance(staff.admin!, input(f, { requestId, evidenceId: intent }));
  const event = (r as { eventId: string }).eventId;
  for (const role of ["accountant", "maintenance"] as const) {
    await assert.rejects(prepare(staff[role]!, f, randomUUID()), denied, role);
    await assert.rejects(bytes(staff[role]!, intent, null), denied, role);
    await assert.rejects(read(staff[role]!, event), denied, role);
  }
  // Owner and portal users (tenant first) with a live session of their own, presenting as admin: refused on every gateway.
  const portal = (await db.query(`SELECT c.user_id::text u FROM public.contacts c WHERE c.org_id=$1 AND c.user_id IS NOT NULL
    AND NOT EXISTS(SELECT 1 FROM public.org_members m WHERE m.user_id=c.user_id AND m.org_id=$1 AND m.role::text IN ('admin','manager'))
    ORDER BY c.is_tenant DESC, c.id LIMIT 2`, [ORG_ID])).rows.map(r => r.u as string);
  assert.ok(portal.length >= 1, "a seeded portal user");
  for (const user of [USERS.owner, ...portal]) {
    const s = staffSession(user, "admin", await sessionRow(user));
    await assert.rejects(prepare(s, f, randomUUID()), denied, `prepare ${user}`);
    await assert.rejects(bytes(s, intent, null), denied, `bytes ${user}`);
    await assert.rejects(read(s, event), denied, `read ${user}`);
  }
  // No caller identity at all (anonymous, or the vendor who holds only a token).
  const anon = (sql: string, args: unknown[]) => svc(null, async c => (await c.query(sql, args)).rows[0].r);
  await assert.rejects(anon("SELECT app.b119_evidence_prepare($1,$1,'live',$2,false,$3::uuid,$4::uuid,$5::uuid,'image/png',10) r", [ORG_ID, randomUUID(), f.ticket, f.job, randomUUID()]), denied, "prepare no user");
  await assert.rejects(anon("SELECT app.b119_evidence_bytes($1,$1,'live',$2,false,$3::uuid,NULL) r", [ORG_ID, randomUUID(), intent]), denied, "bytes no user");
  await assert.rejects(anon("SELECT app.b119_evidence_read($1,$1,'live',$2,false,$3::uuid) r", [ORG_ID, randomUUID(), event]), denied, "read no user");
  // This org's admin presenting ORG2: nothing of ORG_ID is reachable.
  const otherAdmin = staffSession(USERS.admin, "admin", staff.admin!.sessionId, ORG2_ID);
  await assert.rejects(prepare(otherAdmin, f, randomUUID()), denied, "prepare another organization");
  await assert.rejects(bytes(otherAdmin, intent, null), denied, "bytes another organization");
  await assert.rejects(read(otherAdmin, event), denied, "read another organization");
  // anon/authenticated have no EXECUTE; the intent table has no grants.
  const acl = (await db.query(`SELECT p.proname,has_function_privilege('anon',p.oid,'EXECUTE') anon,has_function_privilege('authenticated',p.oid,'EXECUTE') auth,
    has_function_privilege('service_role',p.oid,'EXECUTE') svc FROM pg_proc p WHERE p.pronamespace='app'::regnamespace AND p.proname LIKE 'b119_evidence%'`)).rows;
  assert.equal(acl.length, 5);
  for (const x of acl) {
    assert.equal(x.anon || x.auth, false, x.proname);
    assert.equal(x.svc, ["b119_evidence_prepare", "b119_evidence_bytes", "b119_evidence_read"].includes(x.proname), x.proname);
  }
  for (const role of ["anon", "authenticated", "service_role"])
    assert.equal((await db.query("SELECT has_table_privilege($1,'app.b119_evidence_intents','SELECT,INSERT,UPDATE,DELETE') p", [role])).rows[0].p, false, role);
  // A superseded record stays readable to admitted staff (Q-M2).
  await decideVendorCase(f.token, { requestId: randomUUID(), decision: "declined", agreedOn: null, reason: "太遠" });
  assert.equal((await read(staff.manager!, event))?.sha256, HASH);
  // No file: NULL.
  const g = await fixture();
  const plain = await recordProxyAcceptance(staff.admin!, input(g));
  assert.equal(await read(staff.admin!, (plain as { eventId: string }).eventId), null);
});

test("expiry: the operator sweep tombstones unclaimed intents and never an attached file; intents only move forward", async () => {
  const f = await fixture(), r1 = randomUUID();
  const attached = await verified(staff.admin!, f, r1);
  await recordProxyAcceptance(staff.admin!, input(f, { requestId: r1, evidenceId: attached }));
  const g = await fixture();
  const loose = (await prepare(staff.admin!, g, randomUUID())).intentId as string;
  await expire([attached, loose]);
  await db.query("SELECT app.b119_evidence_expire(100)");
  const rows = (await db.query("SELECT id::text,status FROM app.b119_evidence_intents WHERE id=ANY($1::uuid[])", [[attached, loose]])).rows;
  const status = Object.fromEntries(rows.map(x => [x.id, x.status]));
  assert.equal(status[attached], "attached");
  const tomb = (await db.query("SELECT storage_path,reason FROM app.handover_gc_tombstones WHERE storage_path LIKE $1", [`%/${loose}/sealed`])).rows;
  assert.equal(status[loose], "discarded");
  assert.deepEqual(tomb.map(x => x.reason), ["b119_unbound"]);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.handover_gc_tombstones WHERE storage_path LIKE $1", [`%/${attached}/sealed`])).rows[0].n, 0);
  // Backwards moves and deletes are refused by the guard.
  await assert.rejects(db.query("UPDATE app.b119_evidence_intents SET status='pending',sha256=NULL,attached_event_id=NULL WHERE id=$1", [attached]));
  await assert.rejects(db.query("DELETE FROM app.b119_evidence_intents WHERE id=$1", [attached]));
  await assert.rejects(db.query("SELECT app.b119_evidence_expire(0)"));
});
