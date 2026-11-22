import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { createTicket } from "./domain";
import { ORG_ID, USERS } from "./ids";
import { recordAppointment, recordVendorAppointment, submitEstimate } from "./repair-approval";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { hashVendorToken } from "./vendor-repair-rules";

// B-088 TEN-VISIT reviewed rules, at the SQL gateway level only (no B-088 TypeScript module), so the proof can run on
// the train baseline: there the schema has no app.b088_* gateway and every case is red; on head every case is green.
//  * r1 #1: a staff company_confirmed for the proposed time is never tenant agreement; only the tenant's 「可以」 is.
//  * r1 #2: 授權進入 saved with no slots is withdrawn with any of the three kinds and becomes 在家.
//  * r3:   a pre-B-088 repair (no visit row) asks as 在家; after 「換個時間」 to {weekend}, the next proposal's current
//          slots are {weekend} (the 「換個時間」 sheet pre-selects 週末).
// Run: CONDOLA_RLS_DISPOSABLE=YES DATABASE_URL=… (never staging). Synthetic data only.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
let admin: Session, alice: Session, lease = "", currency = "", minorUnit = 0;
const base = { orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", email: "", name: "Synthetic" } as const;
const P1 = { start: "2026-11-21T06:00:00.000Z", end: "2026-11-21T07:00:00.000Z" };
const P2 = { start: "2026-11-22T02:00:00.000Z", end: "2026-11-22T03:00:00.000Z" };

async function sessionRow(userId: string) {
  const id = randomUUID();
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [id, userId, randomUUID()]);
  return id;
}
/** One gateway call on a service connection signed in as the tenant, as the app's svc() runs it. */
async function asTenant(sql: string, params: unknown[]) {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    await c.query("BEGIN");
    await c.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('request.jwt.claim.role','service_role',true)", [alice.userId]);
    await c.query("SET LOCAL ROLE service_role");
    const r = (await c.query(sql, params)).rows[0].r;
    await c.query("COMMIT");
    return r;
  } finally { await c.end(); }
}
const recordVisit = (ticket: string, reason: string, choice: string, slots: string[]) =>
  asTenant("SELECT app.b088_record_visit($1,$1,'live',$2,false,$3,$4,$5,$6,$7::text[]) r", [ORG_ID, alice.sessionId, ticket, randomUUID(), reason, choice, slots]);
const respond = (ticket: string, appointment: string, response: string, slots: string[] = []) =>
  asTenant("SELECT app.b088_respond_time($1,$1,'live',$2,false,$3,$4,$5,$6,$7::text[]) r", [ORG_ID, alice.sessionId, ticket, randomUUID(), appointment, response, slots]);
const visit = async (ticket: string) =>
  (await asTenant("SELECT app.b088_tenant_visits($1,$1,'live',$2,false,$3,$4::uuid[]) r", [ORG_ID, alice.sessionId, lease, [ticket]]))[0];

async function fixture() {
  const ticket = await createTicket(alice, { leaseId: lease, category: "plumbing", title: `B-088 proof ${randomUUID()}`, description: "Synthetic leak" });
  const estimate = await submitEstimate(admin, { ticketId: ticket, requestId: randomUUID(), expectedHeadId: null, amountMinor: 100 as never,
    currency, minorUnit, workScope: "Repair pipe", evidence: [] });
  assert.equal(estimate.status, "recorded");
  const job = randomUUID(), token = randomBytes(32).toString("base64url");
  await db.query(`INSERT INTO public.repair_vendor_jobs(id,org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,created_by)
    VALUES($1,$2,$3,'B-088 vendor','+886900000088','Weekdays',$4,clock_timestamp()+interval '1 day',$5)`, [job, ORG_ID, ticket, hashVendorToken(token), USERS.admin]);
  return { ticket, version: String(estimate.version_id), job, token };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
async function propose(f: Fixture, at = P1) {
  const r = await recordVendorAppointment({ token: f.token, enhanced: false }, { orgId: ORG_ID, requestId: randomUUID(), versionId: f.version,
    vendorJobId: f.job, eventKind: "vendor_proposed", proposedStart: at.start, proposedEnd: at.end });
  assert.equal(r.status, "recorded");
  return String(r.appointment_id);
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
  await db.query(`UPDATE public.organizations SET plan_tier='beta',
    feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"tenant_visit":true,"repair_approvals":true,"vendor_dispatch":true,"vendor_link":false}'::jsonb WHERE id=$1`, [ORG_ID]);
  await db.query(`UPDATE public.platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='repair_approvals'`, [ORG_ID]);
  await db.query(`UPDATE public.platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='tenant_visit'`, [ORG_ID]);
  lease = (await db.query(`SELECT l.id::text id FROM public.leases l JOIN public.lease_parties lp ON lp.org_id=l.org_id AND lp.lease_id=l.id AND lp.role='primary'
    JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id WHERE l.org_id=$1 AND c.user_id=$2 AND l.status='active' ORDER BY l.id LIMIT 1`, [ORG_ID, USERS.tenant])).rows[0].id;
  const money = (await db.query(`SELECT l.property_id,p.currency::text currency,r.minor_unit FROM public.leases l
    JOIN public.properties p ON p.id=l.property_id JOIN public.organizations o ON o.id=l.org_id
    JOIN app.b013_regional_defaults r ON r.country_code=o.country_code::text AND r.currency=p.currency WHERE l.id=$1`, [lease])).rows[0];
  currency = money.currency.trim(); minorUnit = money.minor_unit;
  await db.query("UPDATE public.property_owners SET repair_approval_threshold_minor=500000 WHERE org_id=$1 AND property_id=$2", [ORG_ID, money.property_id]);
  admin = { ...base, userId: USERS.admin, sessionId: await sessionRow(USERS.admin), kind: "staff", role: "admin", leaseId: null } as unknown as Session;
  alice = { ...base, userId: USERS.tenant, sessionId: await sessionRow(USERS.tenant), kind: "tenant", role: null, leaseId: lease } as unknown as Session;
});

test.after(async () => {
  try { if (db) await db.end(); } finally { await clone?.cleanup(); }
});

test("B-088 r1 #1: a same-time staff company_confirmed is not tenant agreement; the tenant's 「可以」 is", async () => {
  const f = await fixture();
  assert.equal((await recordVisit(f.ticket, "reported", "home", ["weekend"])).status, "recorded");
  const p1 = await propose(f);
  const confirmed = await recordAppointment(admin, { requestId: randomUUID(), versionId: f.version, vendorJobId: f.job, eventKind: "company_confirmed",
    confirmedStart: P1.start, confirmedEnd: P1.end });
  assert.equal(confirmed.status, "recorded");
  assert.equal((await visit(f.ticket)).state, "question", "staff confirmation without the tenant's answer stays a question");
  assert.equal((await respond(f.ticket, p1, "accepted")).status, "recorded");
  assert.equal((await visit(f.ticket)).state, "agreed");
});

test("B-088 r1 #2: 授權進入 with no slots, withdrawn with a kind never ticked, becomes 在家", async () => {
  const f = await fixture();
  assert.equal((await recordVisit(f.ticket, "reported", "authorised_entry", [])).status, "recorded");
  assert.equal((await visit(f.ticket)).choice, "authorised_entry");
  assert.equal((await recordVisit(f.ticket, "authorisation_withdrawn", "home", ["weekend"])).status, "recorded");
  const v = await visit(f.ticket);
  assert.deepEqual([v.choice, v.slots, v.current_slots], ["home", ["weekend"], ["weekend"]]);
});

test("B-088 r3: no visit row → 「換個時間」 {weekend} → a new proposal pre-selects 週末", async () => {
  const f = await fixture();
  const p1 = await propose(f);
  let v = await visit(f.ticket);
  assert.deepEqual([v.choice, v.state, v.current_slots], [null, "question", []]);
  assert.equal((await respond(f.ticket, p1, "change_requested", ["weekend"])).status, "recorded");
  await propose(f, P2);
  v = await visit(f.ticket);
  assert.deepEqual([v.state, v.current_slots], ["question", ["weekend"]]);
});
