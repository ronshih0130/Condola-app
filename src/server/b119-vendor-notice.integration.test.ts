import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { decideVendorCase, loadVendorCase, vendorCaseStage } from "./b105-vendor-case";
import { recordProxyAcceptance, type ProxyAcceptanceInput } from "./b119-vendor-acceptance";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { centerVendorAccountOpen, centerVendorAccountPage } from "./notification-center";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { hashVendorToken, newVendorToken } from "./vendor-repair-rules";

// Spec-Change: B-119 B4 / MGT-152-AC4, PLT-55-AC1 (vendor notice)
// Cloned disposable database; synthetic users only. No provider or real outbound calls.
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
  for (const role of ["manager"] as const) {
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
  await db.query("INSERT INTO public.repair_vendor_secrets(job_id,token) VALUES($1,$2)", [job, token]);
  return { ticket, job, token, contact };
}
const input = (f: Fixture, patch: Partial<ProxyAcceptanceInput> = {}): ProxyAcceptanceInput =>
  ({ ticketId: f.ticket, jobId: f.job, requestId: randomUUID(), source: "phone", agreedOn: null, note: null, ...patch });

async function flag(key: string, enabled: boolean) {
  await setPlatform(key, { enabled, allowed_org_ids: [ORG_ID] });
  await orgFlags(ORG_ID, { [key]: enabled });
}
async function noticeFlags(enabled: boolean) {
  for (const key of ["handoff_notifications_v3", "notification_center_v2"]) await flag(key, enabled);
  // Email is an independent fallback, so explicitly disable it as well as LINE.
  for (const key of ["notification_delivery_v2", "line_repair_push", "line_dispatch_push", "line_rent_push"]) await flag(key, false);
}
// B064's existing vendor-account admission, scoped to this job.
async function vendorAccount(f: Fixture) {
  await flag("vendor_account", true);
  await orgFlags(ORG_ID, { vendor_workbench: true });
  const user = randomUUID(), credential = randomUUID();
  await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())", [user, "b119-" + user + "@example.test"]);
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [randomUUID(), user, hash(credential)]);
  const invite = (await db.query("INSERT INTO app.b026_vendor_account_invites(org_id,contact_id,user_id,token_hash,created_by,expires_at) VALUES($1,$2,$3,$4,$5,clock_timestamp()+interval '1 day') RETURNING id", [ORG_ID, f.contact, user, hash(randomUUID()), USERS.admin])).rows[0].id;
  await db.query("INSERT INTO app.b026_vendor_accounts(org_id,contact_id,user_id,invite_id) VALUES($1,$2,$3,$4)", [ORG_ID, f.contact, user, invite]);
  await db.query("INSERT INTO app.b026_vendor_job_accounts(job_id,org_id,contact_id,user_id) VALUES($1,$2,$3,$4)", [f.job, ORG_ID, f.contact, user]);
  return credential;
}
const KIND = "vendor_acceptance_recorded";
const count = async (sql: string, params: unknown[] = []) => Number((await db.query(sql, params)).rows[0].n);
const noticeEvents = (f: Fixture) => db.query(
  "SELECT id,kind,source_table,source_id,actor_id,ticket_id FROM app.b120_handoff_events WHERE org_id=$1 AND ticket_id=$2 AND source_table='b119_vendor_acceptance_events'",
  [ORG_ID, f.ticket]);
const recipients = (f: Fixture) => db.query(
  "SELECT r.id,r.persona,r.contact_id,r.preference_key FROM app.b120_handoff_recipients r JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id WHERE e.org_id=$1 AND e.ticket_id=$2 AND e.kind=$3",
  [ORG_ID, f.ticket, KIND]);
const bells = (f: Fixture) => db.query(
  "SELECT e.id,e.b120_event_id,e.kind,e.ticket_id,e.job_id,r.persona,r.b120_recipient_id FROM app.b028_center_events e JOIN app.b028_center_recipients r ON r.org_id=e.org_id AND r.event_id=e.id WHERE e.org_id=$1 AND e.job_id=$2 AND e.kind=$3", [ORG_ID, f.job, KIND]);

// Same inventory as B1 except the center event is an intentional bell, not outbound.
// B120's internal pending claim is allowed, but no notification or provider queue is created.
const OUTBOUND = ["app.b013_repair_event_outbox", "app.b028_delivery_attempts", "app.b028_notification_events",
  "app.b038_repair_pushes", "app.b039_dispatch_events", "app.b033_push_reservations",
  "public.deliveries", "public.email_log", "public.line_push_usage", "public.messages", "public.notifications"];
async function outbound() {
  const out: Record<string, number> = {};
  for (const table of OUTBOUND) out[table] = await count("SELECT count(*) n FROM " + table);
  return out;
}
async function current(id: string) {
  return (await db.query("SELECT app.b120_recipient_current($1,$2,false,false) ok", [ORG_ID, id])).rows[0].ok;
}
async function deliverable(id: string) {
  return (await db.query("SELECT app.b120_deliverable($1,$2,false) ok", [ORG_ID, id])).rows[0].ok;
}

test("PLT-55-AC1: record one vendor result and one bell; replay and vendor decline emit nothing further", async () => {
  await noticeFlags(false);
  const f = await fixture();
  const credential = await vendorAccount(f);
  await noticeFlags(true);
  const before = await outbound();
  const cmd = input(f);
  const result = await recordProxyAcceptance(staff.manager!, cmd);
  assert.equal(result.status, "recorded");
  const source = (await db.query("SELECT id,kind FROM app.b119_vendor_acceptance_events WHERE org_id=$1 AND vendor_job_id=$2", [ORG_ID, f.job])).rows;
  assert.equal(source.length, 1);
  assert.equal(source[0].kind, "staff_proxy_accepted");
  const events = (await noticeEvents(f)).rows;
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { id: events[0].id, kind: KIND, source_table: "b119_vendor_acceptance_events",
    source_id: source[0].id, actor_id: USERS.manager, ticket_id: f.ticket });
  const rows = (await recipients(f)).rows;
  assert.equal(rows.length, 1);
  const recipient = rows[0].id as string;
  assert.deepEqual(rows[0], { id: recipient, persona: "vendor", contact_id: f.contact, preference_key: "handoff_result" });
  const bell = (await bells(f)).rows;
  assert.equal(bell.length, 1);
  assert.deepEqual(bell[0], { id: bell[0].id, b120_event_id: events[0].id, kind: KIND, ticket_id: f.ticket,
    job_id: f.job, persona: "vendor_job", b120_recipient_id: recipient });
  assert.equal(await count("SELECT count(*) n FROM app.b028_center_events WHERE org_id=$1 AND job_id=$2 AND kind=$3", [ORG_ID, f.job, KIND]), 1);
  const expected = (await db.query("SELECT to_char(a.recorded_at AT TIME ZONE p.timezone,'YYYY-MM-DD') date,o.name company,t.title FROM app.b119_vendor_acceptance_events a JOIN public.maintenance_tickets t ON t.org_id=a.org_id AND t.id=a.ticket_id JOIN public.properties p ON p.org_id=t.org_id AND p.id=t.property_id JOIN public.organizations o ON o.id=a.org_id WHERE a.org_id=$1 AND a.id=$2", [ORG_ID, source[0].id])).rows[0];
  const page = await centerVendorAccountPage(credential, ORG_ID);
  const item = page.items.find(i => i.kind === KIND);
  assert.ok(item);
  assert.equal(item.title, expected.company + "已記錄你接下此案（" + expected.date + "）。");
  const opened = await centerVendorAccountOpen(credential, ORG_ID, item.recipient_id);
  assert.equal(opened?.destination?.ref, f.job);
  assert.equal(opened?.destination?.kind, "repair");
  assert.equal(await current(recipient), true);
  assert.equal(await deliverable(recipient), false);
  assert.deepEqual(await outbound(), before, "no outbound rows on source insertion");
  // A replay must not re-admit recipients, bells, or the internal claim.
  const claims = () => count("SELECT count(*) n FROM app.b120_handoff_deliveries WHERE org_id=$1 AND recipient_id=$2", [ORG_ID, recipient]);
  assert.equal(await claims(), 1);
  assert.deepEqual(await recordProxyAcceptance(staff.manager!, cmd), { ...result, replayed: true });
  assert.deepEqual((await noticeEvents(f)).rows, events);
  assert.deepEqual((await recipients(f)).rows, rows);
  assert.deepEqual((await bells(f)).rows, bell);
  assert.equal(await claims(), 1);

  // Inspect a renderable context transactionally. Email is independent of LINE;
  // rollback the synthetic notification + flag changes without calling a provider.
  await db.query("BEGIN");
  try {
    await flag("notification_delivery_v2", true);
    await db.query("UPDATE public.contacts SET email='vendor@example.test',locale='zh-TW' WHERE org_id=$1 AND id=$2", [ORG_ID, f.contact]);
    assert.equal(await deliverable(recipient), true);
    const context = (await db.query("SELECT app.b120_context($1,$2,false) context", [ORG_ID, recipient])).rows[0].context;
    assert.equal(context.kind, KIND);
    assert.equal(context.company, expected.company);
    assert.deepEqual(context.vars, { date: expected.date, repair_category: (await db.query(
      "SELECT category FROM public.maintenance_tickets WHERE org_id=$1 AND id=$2", [ORG_ID, f.ticket])).rows[0].category });
    assert.equal(context.destination, "/v/" + f.token);
    assert.equal(context.channelId, null);
    assert.equal(context.linkId, null);
  } finally {
    await db.query("ROLLBACK");
  }
  assert.deepEqual(await outbound(), before);
  // With the push/Email gates off a worker cannot materialize a notification or queue.
  assert.equal((await db.query("SELECT app.b120_context($1,$2,false) context", [ORG_ID, recipient])).rows[0].context, null);
  assert.deepEqual(await outbound(), before);
  const decline = await decideVendorCase(f.token, { requestId: randomUUID(), decision: "declined", agreedOn: null, reason: "那天沒空" });
  assert.deepEqual(decline, { status: "recorded", decision: "declined", replayed: false });
  assert.equal(await count("SELECT count(*) n FROM app.b119_vendor_acceptance_events WHERE org_id=$1 AND vendor_job_id=$2 AND kind='vendor_declined_after_proxy'", [ORG_ID, f.job]), 1);
  assert.deepEqual((await noticeEvents(f)).rows, events);
  assert.deepEqual((await recipients(f)).rows, rows);
  assert.deepEqual((await bells(f)).rows, bell);
  assert.equal(await current(recipient), false);
  assert.ok(!(await centerVendorAccountPage(credential, ORG_ID)).items.some(i => i.kind === KIND));
  assert.equal(await deliverable(recipient), false);
  assert.deepEqual(await outbound(), before);
});

test("PLT-55-AC1: both B120 flags OFF record acceptance but create no notice, recipient, claim or bell", async () => {
  await noticeFlags(false);
  const f = await fixture();
  const before = await outbound();
  const tables = ["app.b120_handoff_events", "app.b120_handoff_recipients", "app.b120_handoff_deliveries", "app.b028_center_events", "app.b028_center_recipients"];
  const counts = () => Promise.all(tables.map(table => count("SELECT count(*) n FROM " + table)));
  const snapshot = await counts();
  assert.equal((await recordProxyAcceptance(staff.manager!, input(f))).status, "recorded");
  assert.equal(await count("SELECT count(*) n FROM app.b119_vendor_acceptance_events WHERE org_id=$1 AND vendor_job_id=$2", [ORG_ID, f.job]), 1);
  assert.deepEqual(await counts(), snapshot);
  assert.deepEqual(await outbound(), before);
});

// B-119 B4 read (MGT-152-AC4): the vendor page learns only the company-local date of a proxy acceptance in force.
test("MGT-152-AC4 read: proxy date while the proxy acceptance is in force; absent after the vendor's own accept, after 確定不接, and before", async () => {
  await noticeFlags(false);
  const read = async (token: string) => {
    const r = await loadVendorCase(token);
    if (r?.state !== "ready") throw new Error("vendor case not ready");
    return r.value;
  };
  const f = await fixture();
  assert.equal((await read(f.token)).proxy ?? null, null, "undecided");
  assert.equal((await recordProxyAcceptance(staff.manager!, input(f))).status, "recorded");
  const expected = (await db.query(`SELECT to_char(e.recorded_at AT TIME ZONE p.timezone,'YYYY-MM-DD') d FROM app.b119_vendor_acceptance_events e
    JOIN public.maintenance_tickets t ON t.org_id=e.org_id AND t.id=e.ticket_id JOIN public.properties p ON p.org_id=t.org_id AND p.id=t.property_id WHERE e.org_id=$1 AND e.vendor_job_id=$2 AND e.kind='staff_proxy_accepted'`, [ORG_ID, f.job])).rows[0].d;
  const accepted = await read(f.token);
  assert.deepEqual(accepted.proxy, { recordedOn: expected });
  assert.equal(vendorCaseStage(accepted), "open");
  // The raw read carries the date and nothing else about the record (no recorder, source, note or file).
  const raw = (await db.query("SELECT app.b105_vendor_case($1,false) r", [hashVendorToken(f.token)])).rows[0].r;
  assert.deepEqual(raw.proxy, { recordedOn: expected });
  assert.ok(!/phone|staff|note|evidence|actor/i.test(JSON.stringify(raw.proxy)));
  // 確定不接 supersedes it: declined, and the proxy key is gone.
  await decideVendorCase(f.token, { requestId: randomUUID(), decision: "declined", agreedOn: null, reason: "那天沒空" });
  const declined = await read(f.token);
  assert.equal(declined.proxy ?? null, null);
  assert.equal(vendorCaseStage(declined), "declined");
  assert.ok(!("proxy" in (await db.query("SELECT app.b105_vendor_case($1,false) r", [hashVendorToken(f.token)])).rows[0].r));
  // The vendor's own acceptance never shows it.
  const g = await fixture();
  await decideVendorCase(g.token, { requestId: randomUUID(), decision: "accepted", agreedOn: null, reason: null });
  assert.ok(!("proxy" in (await db.query("SELECT app.b105_vendor_case($1,false) r", [hashVendorToken(g.token)])).rows[0].r));
  // A closed ticket reads no proxy line.
  const h = await fixture();
  assert.equal((await recordProxyAcceptance(staff.manager!, input(h))).status, "recorded");
  await db.query("UPDATE public.maintenance_tickets SET status='closed',closed_at=now() WHERE id=$1", [h.ticket]);
  assert.ok(!("proxy" in (await db.query("SELECT app.b105_vendor_case($1,false) r", [hashVendorToken(h.token)])).rows[0].r));
});

test("PLT-55-AC1 scope: the notice goes only to this job's vendor in this org; another org's vendors and jobs get nothing", async () => {
  await noticeFlags(true);
  const f = await fixture(), other = await fixture({ org: ORG2_ID });
  const theirs = () => count(`SELECT count(*) n FROM app.b120_handoff_recipients r WHERE r.org_id=$1 OR r.contact_id=$2`, [ORG2_ID, other.contact]);
  const before = await theirs();
  assert.equal((await recordProxyAcceptance(staff.manager!, input(f))).status, "recorded");
  const rows = (await recipients(f)).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].contact_id, f.contact);
  assert.equal(await theirs(), before, "nothing for ORG2");
  assert.equal(await count("SELECT count(*) n FROM app.b028_center_events WHERE org_id=$1 AND job_id=$2", [ORG2_ID, other.job]), 0);
  // ORG_ID's manager cannot record on ORG2's job at all (B1), so no ORG2 notice can come from ORG_ID.
  await assert.rejects(recordProxyAcceptance(staff.manager!, input(other)));
  assert.equal(await theirs(), before);
});

test("PLT-55-AC1 withhold (Gemini B4 MINOR 2): reassigned, revoked, expired or closed — the notice is no longer current", async () => {
  await noticeFlags(true);
  const cases: [string, (f: Fixture) => Promise<unknown>][] = [
    ["reassigned to another vendor", async f => {
      const other = (await db.query(`INSERT INTO public.contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade)
        VALUES($1,true,'B-119 other','+886900000120','plumbing') RETURNING id`, [ORG_ID])).rows[0].id;
      await db.query("UPDATE public.maintenance_tickets SET assigned_vendor_contact_id=$2 WHERE id=$1", [f.ticket, other]);
    }],
    ["revoked", f => db.query("UPDATE public.repair_vendor_jobs SET revoked_at=clock_timestamp(),active=false WHERE id=$1", [f.job])],
    ["expired", f => db.query("UPDATE public.repair_vendor_jobs SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [f.job])],
    ["closed", f => db.query("UPDATE public.maintenance_tickets SET status='closed',closed_at=now() WHERE id=$1", [f.ticket])],
  ];
  for (const [label, change] of cases) {
    const f = await fixture();
    assert.equal((await recordProxyAcceptance(staff.manager!, input(f))).status, "recorded", label);
    const recipient = (await recipients(f)).rows[0].id as string;
    assert.equal(await current(recipient), true, label);
    await change(f);
    assert.equal(await current(recipient), false, label);
    assert.equal(await deliverable(recipient), false, label);
  }
});
