import { decideOwnerPayment, ownerPendingPayments } from "./b062-owner-payments";
import { selectOwnerAccount, setOwnerPaymentFlags, syntheticOwner } from "./b062-owner-payments.test.fixture";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { buildStoredConsent } from "./consent";
import { recordPayment, rejectPayment } from "./domain";
import { rejectReport } from "./b169-reject";
import { tenantPaymentHistory } from "./tenant-payment-history";
import { rejectedReportBellReady } from "../i18n/lanes/brand-v3-mgt169";
import { useEmailBinding as setEmailBinding } from "./mail"; // not a React hook; aliased for react-hooks/rules-of-hooks
import { createCaptureAdapter, runDeliveryAttempts } from "./notification-delivery";
import { centerSessionItems, centerSessionOpen, centerSessionPage } from "./notification-center";
import { createCapturedLineTransport } from "./line/transport";
import { runLineRentPushes, runV3RentPushes } from "./line/rent-pushes";
import { runLineRepairPushes } from "./line/repair-push";
import { runVendorDispatchPushes } from "./line/dispatch-push";
import { runHandoffPushes } from "./line/handoff-pushes";
import { runLineNow } from "./line/line-now";
import type { LineRecipientResolver } from "./line/rent-pushes";
import { ORG2_ID, ORG_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { it, link, people, switches, useDatabase } from "./test-line-now";
import type { Session } from "./types";

// MGT-169 J3 bell (TEN-53-AC7; Ron 2026-11-30 「B」; hub stories.md § MGT-169 build clarifications, "Bell for a rejected
// report"): the notification-flag review. With EVERY delivery / send flag of ops/flags.yaml ON (and the Worker send
// gates set) and payment_results_v2 OFF, the 3.0 quiet 不通過 adds one in-app bell row for the payer and nothing an outbound
// sender can pick up: a whole-database fingerprint shows which tables changed (none of them a queue or outbox), the pull
// workers (B-028 Email/LINE delivery, B-037 rent, B-038 repair, B-039 dispatch, B-120 handoff) capture nothing, and no
// network call or email binding call happens. The v2-ON case exercises Ron 12/13’s payer-only B-120 LINE result.
// Synthetic data only.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
let manager: Session, org2Admin: Session;

// ---- every delivery / send flag ---------------------------------------------------------------------------------------
/** A flag is a delivery / send flag when its key, or its entry once "0 outbound" phrases are removed, names a channel. */
const SEND_KEY = /line|mail|sms|push|deliver|notif|remind|bell|handoff|invite|send/;
const SEND_TEXT = /\b(LINE|Email|email|SMS|push|deliver(y|ies)|provider delivery|network sender)\b/;
/** Held OFF only for the v2-OFF parity cases; the v2-ON test below enables it too. */
const HELD_OFF: Record<string, string> = { payment_results_v2: "v2-OFF parity cases; the v2-ON case enables it" };
function sendFlags() {
  const text = readFileSync("ops/flags.yaml", "utf8");
  const blocks = text.split(/\n(?=  [a-z0-9_]+:\n)/).slice(1);
  return blocks.map(b => ({ key: b.match(/^ {2}([a-z0-9_]+):/)![1], body: b.replace(/0 outbound|no outbound|No outbound|zero outbound/g, "") }))
    .filter(f => SEND_KEY.test(f.key) || SEND_TEXT.test(f.body)).map(f => f.key);
}
const PILOT = ["brand_v2", "brand_v3", "tenant_report_edit", "tenant_payment_history"];
// Spec-Change: PLT-55 / G4: the payer's LINE result needs all three switches of the Worker and its settings, at the save too.
const ENV_GATES = { ...switches, LINE_PLATFORM_ENABLED: "true", LINE_PUSH_QUOTA_GUARD: "true", LINE_LOGIN_ENABLED: "true", ESIGN_ENABLED: "true", ESIGN_LINE_ENABLED: "true",
  ESIGN_V3_MAIL_ENABLED: "true", MOVE_OUT_NOTICE_ENABLED: "true", BRAND_V2: "true", SMS_TRANSPORT_MODE: "live",
  TWILIO_ACCOUNT_SID: "synthetic-test", TWILIO_AUTH_TOKEN: "synthetic-test", TWILIO_VERIFY_SERVICE_SID: "synthetic-test" };
async function setFlags(keys: string[], on: boolean) {
  for (const key of keys) {
    await db.query(`INSERT INTO platform_settings(key, value) VALUES ($1, jsonb_build_object('enabled', $2::boolean, 'allowed_org_ids', jsonb_build_array($3::text, $4::text),
      'expires_at', '2099-01-01T00:00:00Z')) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [key, on, ORG_ID, ORG2_ID]);
    await db.query("UPDATE organizations SET feature_flags = feature_flags || jsonb_build_object($2::text, $3::boolean) WHERE id = ANY($1::uuid[])", [[ORG_ID, ORG2_ID], key, on]);
  }
}
async function allSendFlagsOn(results = false) {
  const keys = sendFlags().filter(k => !(k in HELD_OFF));
  await setFlags([...PILOT, ...keys], true);
  await setFlags(["payment_results_v2"], results);
  return keys;
}
async function withEnvGates<T>(run: () => Promise<T>) {
  const saved = Object.fromEntries(Object.keys(ENV_GATES).map(k => [k, process.env[k]]));
  Object.assign(process.env, ENV_GATES);
  try { return await run(); } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

// ---- sender spies -----------------------------------------------------------------------------------------------------
type Spies = { network: string[]; sms: number; email: number; line: number; resolved: number; captured: number };
async function withSenderSpies<T>(run: (spies: Spies) => Promise<T>) {
  const spies: Spies = { network: [], sms: 0, email: 0, line: 0, resolved: 0, captured: 0 };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const href=typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (/twilio\.com/i.test(href)) spies.sms++;
    // Record only the host, never a provider path/query or credential.
    let host="unknown";
    try { host=new URL(href).hostname; } catch { /* non-URL */ }
    spies.network.push(host);
    throw new Error("network is blocked in this test");
  }) as typeof fetch;
  setEmailBinding({ async send() { spies.email++; return { ok: true }; } });
  try { return await run(spies); } finally { globalThis.fetch = realFetch; setEmailBinding(undefined); }
}
/** Runs every pull-based sender once for both organizations, with captured transports, and counts what they send. */
async function runSenders(spies: Spies, handoffResolver?: LineRecipientResolver) {
  const transport = createCapturedLineTransport({ mode: "accepted" });
  const resolve = async () => { spies.resolved++; return { to: `U${randomBytes(16).toString("hex")}`, identityPepper: "local-mgt169-bell" }; };
  const env = { ...process.env, ...ENV_GATES };
  // Spec-Change: PLT-55 / G4: a payment result goes out with the run every 15 minutes, for all companies at once.
  await runLineNow({ env, transport, resolver: handoffResolver ? async target => { spies.resolved++; return handoffResolver(target); } : resolve });
  for (const org of [ORG_ID, ORG2_ID]) {
    for (const channel of ["email", "line"] as const) {
      const adapter = createCaptureAdapter(channel);
      await runDeliveryAttempts(org, adapter, 100, { env, origin: "https://example.test" });
      spies.captured += adapter.captures.length;
    }
    await runV3RentPushes(org, new Date(), transport, resolve, env, { limit: 100 });
    await runLineRepairPushes(org, { transport, resolveTarget: resolve, env, limit: 100 });
    await runVendorDispatchPushes(org, { transport, origin: "https://example.test", resolveRecipient: resolve, env, limit: 100 });
    await runHandoffPushes(org, { transport, resolveRecipient: resolve, env, limit: 100, origin: "https://example.test" });
  }
  await runLineRentPushes(new Date(), transport, resolve, env, { limit: 100 });
  spies.line += transport.calls.length;
}

// ---- whole-database fingerprint ---------------------------------------------------------------------------------------
/** Row count and content hash of every ordinary table outside the system schemas. */
async function fingerprint() {
  const tables = (await db.query<{ name: string }>(`SELECT format('%I.%I', n.nspname, c.relname) AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%' ORDER BY 1`)).rows.map(r => r.name);
  const out = new Map<string, string>();
  for (const t of tables) {
    const row = (await db.query<{ n: number; h: string | null }>(`SELECT count(*)::int AS n, md5(string_agg(x::text, E'\\n' ORDER BY x::text)) AS h FROM ONLY ${t} x`)).rows[0];
    out.set(t, `${row.n}:${row.h ?? ""}`);
  }
  return out;
}
function changed(before: Map<string, string>, after: Map<string, string>) {
  return [...new Set([...before.keys(), ...after.keys()])].filter(t => before.get(t) !== after.get(t)).sort();
}
/** Every queue, outbox, claim, attempt, push, email or SMS table a sender reads or writes. All must stay unchanged. */
const OUTBOUND = ["app.b005_resend_requests", "app.b010_payment_commands", "app.b010_payment_confirmations", "app.b010_payment_requirements", "app.b010_source_events",
  "app.b013_repair_event_outbox", "app.b014_report_delivery_events", "app.b028_delivery_attempt_events", "app.b028_delivery_attempts", "app.b028_delivery_on_transitions",
  "app.b028_notification_event_recipients", "app.b028_notification_events", "app.b028_recipient_claims", "app.b028_scheduled_contexts", "app.b033_org_push_budgets",
  "app.b033_push_fallbacks", "app.b033_push_reservations", "app.b037_event_marks", "app.b037_rent_push_claims", "app.b038_repair_cursors", "app.b038_repair_pushes",
  "app.b039_dispatch_events", "app.b136_rent_event_owners", "app.b136_rent_admissions", "app.b120_handoff_deliveries", "app.b120_handoff_events", "app.b120_handoff_recipients", "public.deliveries", "public.email_log",
  "public.line_push_usage", "public.notifications"];
/** The only tables the quiet 不通過 with the bell may change: the payment, its audit row and the B-028 bell rows (plus their usage meter). */
/** One LINE message of the send-at-once lane: the event, its receiver and the message. */
const HANDOFF = ["app.b120_handoff_events", "app.b120_handoff_recipients", "app.b120_handoff_deliveries"];
const SEND_WRITES = ["app.b120_handoff_deliveries", "app.b033_org_push_budgets", "app.b033_push_reservations", "public.line_push_usage", "public.notifications", "public.deliveries"];
const BELL_WRITES = ["app.b017_center_resolutions", "app.b017_occurrences", "app.b028_center_events", "app.b028_center_recipients", "app.usage_events", "public.audit_log", "public.payments"];

// ---- fixtures ---------------------------------------------------------------------------------------------------------
async function sessionFor(userId: string, kind: Session["kind"], role: Session["role"], orgId = ORG_ID): Promise<Session> {
  const sessionId = randomUUID(), consent = buildStoredConsent("signup");
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, userId, randomUUID()]);
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [userId, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  return { userId, sessionId, email: "", name: "Synthetic", kind, role, orgId, liveOrgId: orgId, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent };
}
async function tenant(orgId = ORG_ID) {
  const userId = randomUUID();
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [userId, `${randomUUID()}@example.test`]);
  const contact = (await db.query<{ id: string }>("INSERT INTO contacts(org_id,user_id,is_tenant,display_name,email) VALUES($1,$2,true,'Synthetic tenant',$3) RETURNING id::text",
    [orgId, userId, `${randomUUID()}@example.test`])).rows[0].id;
  return { s: await sessionFor(userId, "tenant", null, orgId), contact };
}
/** A TWD lease with a primary tenant (the payer), a co-tenant and one open NT$1,000 April 2090 rent bill. */
async function lease(orgId = ORG_ID) {
  const payer = await tenant(orgId), co = await tenant(orgId);
  const p = (await db.query<{ id: string }>("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text", [orgId, `J3 bell ${randomUUID()}`])).rows[0].id;
  const u = (await db.query<{ id: string }>("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'3F') RETURNING id::text", [orgId, p])).rows[0].id;
  const l = (await db.query<{ id: string }>("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported','2090-01-01','2090-12-31','TWD',0) RETURNING id::text", [orgId, p, u])).rows[0].id;
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary'),($1,$2,$4,'co_tenant')", [orgId, l, payer.contact, co.contact]);
  const inv = (await db.query<{ id: string }>("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,'TWD','2090-04-05','2090-04-01','open') RETURNING id::text", [orgId, p, l, randomUUID()])).rows[0].id;
  await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',100000,100000)", [orgId, inv]);
  return { payer, co, lease: l };
}
/** The decision made exactly one LINE message, and it is the payer's. */
async function oneLineMessage(payment: string, contact: string) {
  assert.deepEqual((await db.query(`SELECT r.contact_id::text,r.persona FROM app.b120_handoff_events e JOIN app.b120_handoff_recipients r ON r.org_id=e.org_id AND r.event_id=e.id
    WHERE e.source_id=$1 AND e.kind IN ('payment_confirmed','payment_rejected')`, [payment])).rows, [{ contact_id: contact, persona: "tenant" }]);
}
const report = async (s: Session, leaseId: string) => (await recordPayment(s, { leaseId, amountMajor: 500, paidOn: "2026-04-03", last5: "12345", reference: "" })).paymentId;
/** The persona's bell rows, 3.0 list and legacy list. The bell must admit the session (a refusal would prove nothing). */
async function bell(s: Session) {
  return { v3: (await centerSessionPage(s)).items, legacy: (await centerSessionItems(s)).items };
}

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const demo = process.env.DEMO_MODE, k = process.env.ID_DOC_ENCRYPTION_KEY;
  try {
    process.env.DEMO_MODE = "true";
    process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
    await resetAndSeed();
  } finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (k === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = k;
  }
  delete process.env.BRAND_V2;
  manager = await sessionFor(USERS.manager, "staff", "manager");
  org2Admin = await sessionFor(USERS.coastAdmin, "staff", "admin", ORG2_ID);
});
test.after(async () => { try { if (db) await db.end(); } finally { await clone?.cleanup(); } });

test("J3 bell flag review: the registry's delivery / send flags are all ON here, except payment_results_v2 (own test)", () => {
  const keys = sendFlags();
  for (const expected of ["notification_center_v2", "notification_events_v2", "notification_delivery_v2", "line_platform", "line_push", "line_rent_push",
    "line_repair_push", "line_dispatch_push", "line_tenant_portal", "line_owner_portal", "line_vendor_portal", "rent_reminders_v2", "handoff_notifications_v3",
    "monthly_report_delivery", "esign_bell", "unit_line_invite"])
    assert.ok(keys.includes(expected), `${expected} is picked up from ops/flags.yaml`);
  assert.deepEqual(Object.keys(HELD_OFF).filter(k => keys.includes(k)), ["payment_results_v2"]);
});

test("J3 bell (P56): with every delivery / send flag and gate ON, the 3.0 不通過 adds one bell row for the payer and nothing outbound", async t => {
  const on = await allSendFlagsOn();
  t.diagnostic(`flags ON (${on.length + PILOT.length}): ${[...PILOT, ...on].join(", ")}; payment_results_v2 OFF; env gates: ${Object.keys(ENV_GATES).join(", ")}`);
  await withEnvGates(() => withSenderSpies(async spies => {
    const f = await lease(), other = await lease(), far = await lease(ORG2_ID);
    const id = await report(f.payer.s, f.lease);
    // Drain anything the seed left for the senders, so the second run counts only what the rejection could add.
    await runSenders(spies);
    const drained = { ...spies, network: [...spies.network] };
    t.diagnostic(`senders before the rejection (seed drain): captured ${spies.captured}, LINE ${spies.line}, resolved ${spies.resolved}, email ${spies.email}, network ${spies.network.length}`);
    const before = await fingerprint();
    const reason = "金額是 NT$500，本月應繳 NT$1,000，請補繳差額後重新回報。";
    assert.equal(rejectedReportBellReady(), true, "the approved title is set, so the default 3.0 不通過 carries the bell");
    assert.deepEqual(await rejectReport(manager, { paymentId: id, reason }), { ok: true });
    const after = await fingerprint();
    const diff = changed(before, after);
    t.diagnostic(`tables changed by the 3.0 不通過 with the bell: ${diff.join(", ")}`);
    for (const table of OUTBOUND) assert.ok(before.has(table), `${table} exists (the outbound list is real)`);
    assert.deepEqual(diff.filter(table => OUTBOUND.includes(table)), [], "no queue, outbox, claim, push, email or SMS table changed");
    assert.deepEqual(diff.filter(table => !BELL_WRITES.includes(table)), [], "only the payment and the bell rows changed");
    for (const table of ["public.payments", "app.b017_occurrences", "app.b028_center_events", "app.b028_center_recipients"]) assert.ok(diff.includes(table), `${table} changed`);
    // The senders find nothing new to send, and nothing reached the network or the email binding.
    await runSenders(spies);
    assert.deepEqual({ captured: spies.captured, line: spies.line, resolved: spies.resolved, email: spies.email, network: spies.network },
      { captured: drained.captured, line: drained.line, resolved: drained.resolved, email: drained.email, network: drained.network });
    assert.equal(spies.email, 0, "no email binding call");
    assert.deepEqual(spies.network, [], "no network call");
    // Exactly one bell row, for the payer, in both list readers, pointing at 繳款 for that payment (TEN-53-AC5 shows the reason).
    const rows = (await db.query<{ persona: string; contact_id: string | null; principal_user_id: string | null; kind: string }>(
      `SELECT r.persona, r.contact_id::text, r.principal_user_id::text, e.kind FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.id = r.event_id AND e.org_id = r.org_id
        JOIN app.b017_occurrences o ON o.id = e.neutral_source_id AND o.org_id = e.org_id WHERE o.payment_id = $1`, [id])).rows;
    assert.deepEqual(rows, [{ persona: "tenant", contact_id: f.payer.contact, principal_user_id: f.payer.s.userId, kind: "payment_rejected" }]);
    const mine = await bell(f.payer.s);
    assert.equal(mine.v3.filter(i => i.kind === "payment_rejected").length, 1);
    assert.equal(mine.legacy.filter(i => i.kind === "payment_rejected").length, 1);
    const opened = await centerSessionOpen(f.payer.s, mine.v3.find(i => i.kind === "payment_rejected")!.recipient_id);
    assert.equal(opened?.destination?.kind, "payment");
    assert.equal(opened?.destination?.ref, id);
    // Nobody else sees it: the co-tenant (payment results go to the payer), another lease's tenant, a tenant and the
    // staff of another organization, and this organization's staff (their bell has no tenant rows).
    for (const [who, s] of [["co-tenant", f.co.s], ["other lease's tenant", other.payer.s], ["other org tenant", far.payer.s], ["other org staff", org2Admin], ["same org staff", manager]] as const) {
      const seen = await bell(s);
      assert.equal([...seen.v3, ...seen.legacy].filter(i => i.kind === "payment_rejected").length, 0, `${who} sees no rejected-report row`);
    }
    // A retry after a lost reply is a success with no second bell row.
    assert.deepEqual(await rejectReport(manager, { paymentId: id, reason }), { ok: true });
    assert.equal((await db.query<{ n: number }>("SELECT count(*)::int n FROM app.b017_occurrences WHERE payment_id = $1", [id])).rows[0].n, 1);
  }));
  await setFlags(on, false);
});

test("J3 bell (RLS): no client role can read or write the bell tables; rows reach people only through the bell readers", async () => {
  for (const role of ["authenticated", "anon", "service_role"]) {
    for (const table of ["app.b028_center_recipients", "app.b028_center_events", "app.b017_occurrences"]) {
      const row = (await db.query<{ sel: boolean; ins: boolean; upd: boolean; del: boolean }>(`SELECT has_table_privilege($1, $2, 'SELECT') AS sel,
        has_table_privilege($1, $2, 'INSERT') AS ins, has_table_privilege($1, $2, 'UPDATE') AS upd, has_table_privilege($1, $2, 'DELETE') AS del`, [role, table])).rows[0];
      assert.deepEqual(row, { sel: false, ins: false, upd: false, del: false }, `${role} has no privilege on ${table}`);
    }
  }
});

test("J3 bell: a 3.0 不通過 without the bell (bell: false) writes no bell row even with every flag ON", async () => {
  const on = await allSendFlagsOn();
  await withEnvGates(async () => {
    const f = await lease();
    const id = await report(f.payer.s, f.lease);
    const before = await fingerprint();
    assert.deepEqual(await rejectReport(manager, { paymentId: id, reason: "Synthetic" }, { bell: false }), { ok: true });
    assert.deepEqual(changed(before, await fingerprint()).filter(t => !["public.payments", "public.audit_log", "app.usage_events"].includes(t)), [], "only the payment and its audit row changed");
    assert.equal((await bell(f.payer.s)).v3.length, 0);
  });
  await setFlags(on, false);
});

test("J3 bell P56 v2 ON: with every send flag and gate ON, quiet rejection sends one payer B-120 LINE result and optional in-app bell", async t => {
  const on = await allSendFlagsOn(true);
  await withEnvGates(() => withSenderSpies(async spies => {
    const sources: string[] = [];
    await useDatabase(db);
    const channel = it.channel;
    await db.query("SELECT app.b033_liff_configure_unified($1,$2)",[channel,"1234567890-b120-test"]);
    await db.query("SELECT app.b033_channel_verify($1)",[channel]);
    for (const withBell of [true, false]) {
      const f = await lease();
      const id = await report(f.payer.s, f.lease);
      await runSenders(spies);
      const drained = { ...spies, network: [...spies.network] };
      await link(f.payer.contact, f.payer.s.userId, "tenant");
      const to = people.get(f.payer.contact)!, identityPepper = "local-mgt169-bell";
      const priorRecipients = (await db.query<{ id: string }>("SELECT id::text FROM app.b120_handoff_recipients")).rows.map(r => r.id);
      const priorDeliveries = (await db.query<{ id: string }>("SELECT id::text FROM public.deliveries")).rows.map(r => r.id);
      const before = await fingerprint();
      assert.deepEqual(await rejectReport(manager, { paymentId: id, reason: "Synthetic" }, { bell: withBell }), { ok: true });
      const after = await fingerprint();
      const diff = changed(before, after);
      t.diagnostic(`v2 ON, bell=${withBell}: tables changed: ${diff.join(", ")}`);
      const SOURCE = ["app.b010_source_events", "app.b017_old_source_transactions"];
      const allowed = [...SOURCE, ...HANDOFF, ...(withBell ? BELL_WRITES : ["public.payments", "public.audit_log", "app.usage_events"])];
      for (const table of OUTBOUND) assert.ok(before.has(table), `${table} exists`);
      assert.deepEqual(diff.filter(table => OUTBOUND.includes(table) && !SOURCE.includes(table)).sort(), [...HANDOFF].sort(), "only B-120 queues changed");
      assert.deepEqual(diff.filter(table => !allowed.includes(table)), [], "only the payment, B-010 source/provenance, B-120 queues, audit and optional bell changed");
      const events = (await db.query<{ id: string; kind: string; source: string }>(
        "SELECT id::text,kind,source FROM app.b010_source_events WHERE org_id=$1 AND payment_id=$2", [ORG_ID, id])).rows;
      assert.deepEqual(events.map(e => [e.kind, e.source]), [["payment_rejected", "payment_result_in_app_only"]]);
      sources.push(events[0].id);
      assert.equal((await db.query("SELECT app.b028_produce_event($1,'b010_source_event',$2) AS event", [ORG_ID, events[0].id])).rows[0].event, null,
        "B-028's B-010 source reader is bill-only");
      assert.deepEqual(changed(after, await fingerprint()), [], "direct B-028 source reader writes nothing");
      const rows = (await db.query(`SELECT r.principal_user_id::text,e.kind FROM app.b028_center_recipients r
        JOIN app.b028_center_events e ON e.org_id=r.org_id AND e.id=r.event_id
        JOIN app.b017_occurrences o ON o.org_id=e.org_id AND o.id=e.neutral_source_id
        WHERE o.org_id=$1 AND o.payment_id=$2`, [ORG_ID, id])).rows;
      assert.deepEqual(rows, withBell ? [{ principal_user_id: f.payer.s.userId, kind: "payment_rejected" }] : []);
      assert.equal((await bell(f.payer.s)).v3.filter(i => i.kind === "payment_rejected").length, withBell ? 1 : 0);
      assert.equal((await bell(f.co.s)).v3.filter(i => i.kind === "payment_rejected").length, 0);
      const pending = (await db.query<{ event_id: string }>("SELECT event_id::text FROM app.b037_pending(clock_timestamp(),200)")).rows;
      assert.ok(!pending.some(row => row.event_id === events[0].id), "quiet source is not discoverable even with all send flags ON");
      await runSenders(spies, async target => {
        assert.equal(target.contactId, f.payer.contact);
        return { to, identityPepper };
      });
      assert.deepEqual(spies, { ...drained, line: drained.line + 1, resolved: drained.resolved + 1 }, "exactly one B-120 LINE push and no other delivery, resolver, email, or network call");
      const recipients = (await db.query(`SELECT org_id::text,persona,contact_id::text,principal_id::text
        FROM app.b120_handoff_recipients WHERE NOT (id = ANY($1::uuid[]))`, [priorRecipients])).rows;
      assert.deepEqual(recipients, [{ org_id: ORG_ID, persona: "tenant", contact_id: f.payer.contact, principal_id: f.payer.s.userId }],
        "all new B-120 recipient rows belong to the payer");
      const deliveries = (await db.query(`SELECT org_id::text,channel,recipient_contact_id::text
        FROM public.deliveries WHERE NOT (id = ANY($1::uuid[]))`, [priorDeliveries])).rows;
      assert.deepEqual(deliveries, [{ org_id: ORG_ID, channel: "line", recipient_contact_id: f.payer.contact }],
        "all new public deliveries are LINE for the payer");
      const sent = (await db.query(`SELECT r.contact_id::text,d.status FROM app.b120_handoff_events e
        JOIN app.b120_handoff_recipients r ON r.org_id=e.org_id AND r.event_id=e.id
        JOIN app.b120_handoff_deliveries d ON d.org_id=r.org_id AND d.recipient_id=r.id
        WHERE e.org_id=$1 AND e.source_id=$2 AND e.kind='payment_rejected'`, [ORG_ID,id])).rows;
      assert.deepEqual(sent, [{contact_id:f.payer.contact,status:"sent"}]);
      assert.deepEqual(changed(after, await fingerprint()).filter(table => OUTBOUND.includes(table) && !SEND_WRITES.includes(table)), [], "pull workers write only B-120 LINE delivery tables");
      assert.deepEqual(await rejectReport(manager, { paymentId: id, reason: "Retry" }, { bell: withBell }), { ok: true });
      assert.equal((await db.query("SELECT 1 FROM app.b010_source_events WHERE payment_id=$1", [id])).rowCount, 1);
    }
    // B-120 selects the legacy gateway by brand. A later brand rollback must not expose the already committed quiet events.
    // Keep every send flag and payment_results_v2 ON; only switch brand_v3 OFF to exercise the enabled B-037 gateway.
    await setFlags(["brand_v3"], false);
    assert.equal((await db.query("SELECT app.b037_enabled($1) AS enabled", [ORG_ID])).rows[0].enabled, true);
    const before = await fingerprint();
    for (const event of sources) {
      assert.equal((await db.query("SELECT * FROM app.b037_claim($1,$2,clock_timestamp())", [ORG_ID, event])).rowCount, 0, "direct claim also skips quiet sources");
    }
    assert.deepEqual(changed(before, await fingerprint()), [], "direct B-037 claim writes no notification, claim, mark or other row");
    // A same-org, non-quiet rejection is still discoverable and claimable with the same flags.
    const f = await lease(), legacy = await report(f.payer.s, f.lease);
    await rejectPayment(manager, legacy, "Synthetic: legacy v2");
    const source = (await db.query<{ id: string; source: string }>("SELECT id::text,source FROM app.b010_source_events WHERE org_id=$1 AND payment_id=$2", [ORG_ID, legacy])).rows[0];
    assert.equal(source.source, "payment_result");
    assert.ok((await db.query<{ event_id: string }>("SELECT event_id::text FROM app.b037_pending(clock_timestamp(),200)")).rows.some(r => r.event_id === source.id));
    assert.ok((await db.query("SELECT * FROM app.b037_claim($1,$2,clock_timestamp())", [ORG_ID, source.id])).rowCount! > 0, "ordinary rejection still claims");
    assert.deepEqual(spies.network, []);
    assert.equal(spies.email, 0);
    await setFlags(["brand_v3"], true);
  }));
  await setFlags([...on, "payment_results_v2"], false);
});

// OPR-AC1/AC4: the decision closes both unattempted stages. Compare the whole
// schedule (including other reports) without rounding timestamps to JS milliseconds.
async function expectReminderClosure(paymentId: string, ownerContact: string) {
  const snapshot = async () => (await db.query<{ reminder: Record<string, unknown> }>(
    "SELECT to_jsonb(r) AS reminder FROM app.owner_payment_reminders r ORDER BY r.id"
  )).rows.map(row => row.reminder);
  const before = await snapshot();
  const stages = before.filter(r => r.org_id === ORG_ID && r.payment_id === paymentId);
  assert.deepEqual(stages.map(r => r.stage).sort(), ["day3", "reported"]);
  for (const r of stages) {
    assert.equal(r.report_id, paymentId);
    assert.equal(r.owner_contact_id, ownerContact);
    assert.equal(r.state, "pending");
    assert.equal(r.reason, null);
    assert.equal(r.completed_at, null);
    assert.equal(r.claim_id, null);
    assert.equal(r.attempted_at, null);
    assert.equal(r.retry_after, null);
    assert.equal(r.line_quota_claim_id, null);
    assert.equal(r.line_quota_channel_id, null);
    assert.equal(r.line_quota_month, null);
    assert.equal(r.line_quota_unknown, false);
  }
  return async () => {
    const after = await snapshot();
    const expected = before.map((r, i) => {
      if (!stages.includes(r)) return r;
      const completed = after[i]?.completed_at;
      assert.ok(typeof completed === "string" && Number.isFinite(Date.parse(completed)));
      return { ...r, state: "suppressed", reason: "report_closed", completed_at: completed };
    });
    assert.deepEqual(after, expected, "only this report's two stages closed, without a send or quota hold");
  };
}

test("OWN-38-AC9 P56: all send flags ON, collecting owner rejects: one LINE message for the payer, no Email", async t => {
  const on=await allSendFlagsOn(true);
  await setOwnerPaymentFlags(db,true);
  try {
    await withEnvGates(()=>withSenderSpies(async spies=>{
      const f=await lease();
      const owner=await syntheticOwner(db), coOwner=await syntheticOwner(db);
      const property=(await db.query<{id:string}>("SELECT property_id::text AS id FROM public.leases WHERE id=$1",[f.lease])).rows[0].id;
      await db.query("INSERT INTO public.property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary,effective_from) VALUES($1,$2,$3,5000,true,current_date-365),($1,$2,$4,5000,false,current_date-365)",[ORG_ID,property,owner.contact,coOwner.contact]);
      await selectOwnerAccount(db,ORG_ID,property,f.lease,owner.contact);
      const id=await report(f.payer.s,f.lease);
      await runSenders(spies);
      // Baseline queue work is drained (repeat until stable, bounded); do not
      // attribute any previously queued fixture work to owner rejection.
      for(let i=0;i<5;i++) {
        const beforeDrain={...spies,network:[...spies.network]};
        await runSenders(spies);
        if(JSON.stringify(beforeDrain)===JSON.stringify(spies))break;
        if(i===4)assert.fail("baseline sender work did not drain");
      }
      const drained={...spies,network:[...spies.network]};
      const before=await fingerprint();
      const assertRemindersClosed = await expectReminderClosure(id, owner.contact);
      assert.deepEqual(await decideOwnerPayment(owner.session,"reject",{paymentId:id,reason:"  Synthetic correction  ",bell:false}),{ok:true});
      await assertRemindersClosed();
      const after=await fingerprint(),diff=changed(before,after);
      t.diagnostic(`OWN-38 AC9 tables changed: ${diff.join(", ")}`);
      // Spec-Change: OWN-38-AC6, AC9 (CoS 12/24): the payer gets one LINE message about the owner's decision; nothing else goes out.
      const allowed=[...BELL_WRITES,...HANDOFF,"app.b010_source_events","app.b017_old_source_transactions","app.b062_rejection_actors","app.owner_payment_reminders"];
      for(const table of OUTBOUND)assert.ok(before.has(table),`${table} exists`);
      assert.deepEqual(diff.filter(table=>!allowed.includes(table)),[]);
      assert.deepEqual(diff.filter(table=>OUTBOUND.includes(table) && table !== "app.b010_source_events").sort(),[...HANDOFF].sort());
      await oneLineMessage(id,f.payer.contact);
      const events=(await db.query<{id:string;kind:string;source:string;actor_id:string}>("SELECT id::text,kind,source,actor_id::text FROM app.b010_source_events WHERE org_id=$1 AND payment_id=$2",[ORG_ID,id])).rows;
      assert.equal(events.length,1);
      assert.deepEqual([events[0].kind,events[0].source,events[0].actor_id],["payment_rejected","payment_result_in_app_only",owner.session.userId]);
      assert.deepEqual((await db.query("SELECT actor_id::text,actor_role FROM app.b062_rejection_actors WHERE org_id=$1 AND payment_id=$2",[ORG_ID,id])).rows,[{actor_id:owner.session.userId,actor_role:"owner"}]);
      const payment=(await db.query("SELECT status::text,rejected_reason,rejected_row_invoice_id::text FROM public.payments WHERE org_id=$1 AND id=$2",[ORG_ID,id])).rows[0];
      assert.equal(payment.status,"rejected");assert.equal(payment.rejected_reason,"Synthetic correction");assert.ok(payment.rejected_row_invoice_id);
      assert.equal((await bell(f.payer.s)).v3.filter(i=>i.kind==="payment_rejected").length,1);
      assert.equal((await bell(f.co.s)).v3.filter(i=>i.kind==="payment_rejected").length,0);
      assert.ok(!(await db.query<{event_id:string}>("SELECT event_id::text FROM app.b037_pending(clock_timestamp(),200)")).rows.some(e=>e.event_id===events[0].id));
      await runSenders(spies);
      assert.deepEqual(spies,drained,"no additional email, LINE, SMS, resolver or network activity");
      assert.deepEqual(changed(after,await fingerprint()).filter(table=>OUTBOUND.includes(table) && !SEND_WRITES.includes(table)),[]);
      await setFlags(["brand_v3"],false);
      assert.equal((await db.query("SELECT app.b037_enabled($1) AS enabled",[ORG_ID])).rows[0].enabled,true);
      const beforeClaim=await fingerprint();
      assert.equal((await db.query("SELECT * FROM app.b037_claim($1,$2,clock_timestamp())",[ORG_ID,events[0].id])).rowCount,0);
      assert.ok(!(await db.query<{event_id:string}>("SELECT event_id::text FROM app.b037_pending(clock_timestamp(),200)")).rows.some(e=>e.event_id===events[0].id));
      assert.deepEqual(changed(beforeClaim,await fingerprint()),[]);
      assert.deepEqual(spies,drained);
      await setFlags(["brand_v3"],true);
    }));
  } finally {
    await setOwnerPaymentFlags(db,false);
    await setFlags([...on,"payment_results_v2"],false);
  }
});

test("OWN-38-AC6: all send flags ON, collecting owner confirms: one LINE message for the payer, no Email", async t => {
  const on=await allSendFlagsOn(true);
  await setOwnerPaymentFlags(db,true);
  try {
    await withEnvGates(()=>withSenderSpies(async spies=>{
      const f=await lease();
      const owner=await syntheticOwner(db), coOwner=await syntheticOwner(db);
      const property=(await db.query<{id:string}>("SELECT property_id::text AS id FROM public.leases WHERE id=$1",[f.lease])).rows[0].id;
      await db.query("INSERT INTO public.property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary,effective_from) VALUES($1,$2,$3,5000,true,current_date-365),($1,$2,$4,5000,false,current_date-365)",[ORG_ID,property,owner.contact,coOwner.contact]);
      await selectOwnerAccount(db,ORG_ID,property,f.lease,owner.contact);
      const id=(await recordPayment(f.payer.s,{leaseId:f.lease,amountMajor:1000,paidOn:"2026-04-03",last5:"12345",reference:""})).paymentId;
      const listed=await ownerPendingPayments(owner.session,id);
      assert.equal(listed.state,"ready");
      if(listed.state!=="ready")throw Error("preview unavailable");
      const preview=listed.rows[0]?.preview;
      assert.ok(preview);
      assert.equal(preview.plan.length,1);
      assert.equal(preview.plan[0].status,"paid");
      await runSenders(spies);
      for(let i=0;i<5;i++){
        const beforeDrain={...spies,network:[...spies.network]};
        await runSenders(spies);
        if(JSON.stringify(beforeDrain)===JSON.stringify(spies))break;
        if(i===4)assert.fail("baseline sender work did not drain");
      }
      const drained={...spies,network:[...spies.network]};
      const before=await fingerprint();
      const assertRemindersClosed = await expectReminderClosure(id, owner.contact);
      assert.deepEqual(await decideOwnerPayment(owner.session,"confirm",{paymentId:id,version:preview.version}),{ok:true});
      await assertRemindersClosed();
      const after=await fingerprint(),diff=changed(before,after);
      t.diagnostic(`OWN-38 AC6 tables changed: ${diff.join(", ")}`);
      // app.owner_month_guards is the lock row that keeps an owner's report from being issued meanwhile (MGT-200).
      // Only financial records, immutable attribution, audit, OPR closure, quiet source
      // and payer's in-app bell may change. The two B010 tables are not queues:
      // verify their exact owner-direct receipt and in-app-only source below.
      const confirmationRecords=["app.b010_payment_confirmations","app.b010_source_events"];
      // Spec-Change: OWN-38-AC6, AC9 (CoS 12/24): the payer gets one LINE message about the owner's decision; nothing else goes out.
      const allowed=[...BELL_WRITES,...HANDOFF,...confirmationRecords,"app.b017_old_source_transactions","app.m176_payment_attributions","app.owner_month_guards","app.owner_payment_reminders",
        "public.invoices","public.payment_allocations","public.ledger_transactions","public.ledger_entries"];
      for(const table of OUTBOUND)assert.ok(before.has(table),`${table} exists`);
      assert.deepEqual(diff.filter(table=>!allowed.includes(table)),[]);
      assert.deepEqual(diff.filter(table=>OUTBOUND.includes(table) && !confirmationRecords.includes(table)).sort(),[...HANDOFF].sort());
      await oneLineMessage(id,f.payer.contact);
      assert.deepEqual((await db.query("SELECT status::text FROM public.payments WHERE id=$1",[id])).rows,[{status:"confirmed"}]);
      assert.deepEqual((await db.query("SELECT status::text,balance_minor::text FROM public.invoices WHERE id=$1",[preview.plan[0].invoiceId])).rows,[{status:"paid",balance_minor:"0"}]);
      assert.deepEqual((await db.query("SELECT confirmed_via,actor_user_id::text FROM app.b010_payment_confirmations WHERE org_id=$1 AND payment_id=$2",[ORG_ID,id])).rows,[{confirmed_via:"owner_direct",actor_user_id:owner.session.userId}]);
      const events=(await db.query<{id:string;kind:string;source:string;actor_id:string}>("SELECT id::text,kind,source,actor_id::text FROM app.b010_source_events WHERE org_id=$1 AND payment_id=$2",[ORG_ID,id])).rows;
      assert.equal(events.length,1);
      assert.deepEqual([events[0].kind,events[0].source,events[0].actor_id],["payment_confirmed","payment_result_in_app_only",owner.session.userId]);
      assert.equal((await bell(f.payer.s)).v3.filter(i=>i.kind==="payment_confirmed").length,1);
      assert.equal((await bell(f.co.s)).v3.filter(i=>i.kind==="payment_confirmed").length,0);
      assert.ok(!(await db.query<{event_id:string}>("SELECT event_id::text FROM app.b037_pending(clock_timestamp(),200)")).rows.some(e=>e.event_id===events[0].id));
      await runSenders(spies);
      assert.deepEqual(spies,drained,"no additional email, LINE, SMS, resolver or network activity");
      assert.deepEqual(changed(after,await fingerprint()).filter(table=>OUTBOUND.includes(table) && !SEND_WRITES.includes(table)),[]);
      await setFlags(["brand_v3"],false);
      const beforeClaim=await fingerprint();
      assert.equal((await db.query("SELECT app.b037_enabled($1) AS enabled",[ORG_ID])).rows[0].enabled,true);
      assert.equal((await db.query("SELECT * FROM app.b037_claim($1,$2,clock_timestamp())",[ORG_ID,events[0].id])).rowCount,0);
      assert.ok(!(await db.query<{event_id:string}>("SELECT event_id::text FROM app.b037_pending(clock_timestamp(),200)")).rows.some(e=>e.event_id===events[0].id));
      assert.deepEqual(changed(beforeClaim,await fingerprint()),[]);
      assert.deepEqual(spies,drained);
      await setFlags(["brand_v3"],true);
    }));
  } finally {
    await setOwnerPaymentFlags(db,false);
    await setFlags([...on,"payment_results_v2"],false);
  }
});

test("OWN-38-AC9 P56: owner rejects an ended-lease report with all send flags ON, preserving tenant history and balances", async t => {
  const on = await allSendFlagsOn(true);
  await setOwnerPaymentFlags(db, true);
  // Same M1 case as fix2: ended leases outside the management bill population.
  await setFlags(["lease_end_invoices"], false);
  try {
    await withEnvGates(() => withSenderSpies(async spies => {
      const f = await lease();
      const owner = await syntheticOwner(db), coOwner = await syntheticOwner(db);
      const property = (await db.query<{ id: string }>("SELECT property_id::text AS id FROM public.leases WHERE id=$1", [f.lease])).rows[0].id;
      await db.query("INSERT INTO public.property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary,effective_from) VALUES($1,$2,$3,5000,true,current_date-365),($1,$2,$4,5000,false,current_date-365)", [ORG_ID, property, owner.contact, coOwner.contact]);
      await selectOwnerAccount(db, ORG_ID, property, f.lease, owner.contact);

      // A genuine earlier confirmed report supplies a non-vacuous history row
      // and a partially paid bill. The second report is submitted while active.
      const prior = (await recordPayment(f.payer.s, { leaseId: f.lease, amountMajor: 200, paidOn: "2026-04-02", last5: "12345", reference: "" })).paymentId;
      const listed = await ownerPendingPayments(owner.session, prior);
      assert.equal(listed.state, "ready");
      if (listed.state !== "ready") throw Error("preview unavailable");
      const preview = listed.rows[0]?.preview;
      assert.ok(preview);
      assert.deepEqual(await decideOwnerPayment(owner.session, "confirm", { paymentId: prior, version: preview.version }), { ok: true });
      const id = await report(f.payer.s, f.lease);
      await db.query("UPDATE public.leases SET status='ended' WHERE id=$1", [f.lease]);

      const history = async (reportId?: string) => {
        const result = await tenantPaymentHistory(f.payer.s, f.lease, { view: "ended", ...(reportId ? { reportId } : {}) });
        assert.equal(result.state, "ready");
        if (result.state !== "ready") throw Error("ended lease history unavailable");
        assert.equal(result.lease.status, "ended");
        assert.equal(result.lease.canReport, false);
        return result;
      };
      const beforeHistory = await history();
      assert.equal(beforeHistory.reports.length, 2);
      assert.equal(beforeHistory.nextCursor, null);
      assert.equal(beforeHistory.reports.find(r => r.id === prior)?.status, "confirmed");
      const submitted = beforeHistory.reports.find(r => r.id === id);
      assert.ok(submitted);
      assert.equal(submitted.status, "submitted");
      assert.deepEqual(submitted.current, { amountMinor: 50000, currency: "TWD", paidOn: "2026-04-03" });
      assert.deepEqual(submitted.original, { state: "available", ...submitted.current });
      assert.ok(submitted.submittedAt);
      const beforeDetail = await history(id);
      assert.deepEqual(beforeDetail.reports, [submitted]);
      assert.equal(beforeHistory.bill.pending, true);
      assert.equal(beforeHistory.bill.balanceMinor, 80000);
      assert.equal(beforeHistory.bill.paidMinor, 20000);

      await runSenders(spies);
      for (let i = 0; i < 5; i++) {
        const beforeDrain = { ...spies, network: [...spies.network] };
        await runSenders(spies);
        if (JSON.stringify(beforeDrain) === JSON.stringify(spies)) break;
        if (i === 4) assert.fail("baseline sender work did not drain");
      }
      const drained = { ...spies, network: [...spies.network] };
      const before = await fingerprint();
      const assertRemindersClosed = await expectReminderClosure(id, owner.contact);
      assert.deepEqual(await decideOwnerPayment(owner.session, "reject", { paymentId: id, reason: "Synthetic correction" }), { ok: true });
      await assertRemindersClosed();
      const after = await fingerprint(), diff = changed(before, after);
      t.diagnostic(`OWN-38 AC9 ended lease tables changed: ${diff.join(", ")}`);
      for (const table of OUTBOUND) assert.ok(before.has(table), `${table} exists`);
      // Spec-Change: OWN-38-AC6, AC9 (CoS 12/24): the payer gets one LINE message about the owner's decision; nothing else goes out.
      const allowed = [...BELL_WRITES, ...HANDOFF, "app.b010_source_events", "app.b017_old_source_transactions", "app.b062_rejection_actors", "app.owner_payment_reminders"];
      assert.deepEqual(diff.filter(table => OUTBOUND.includes(table) && table !== "app.b010_source_events").sort(), [...HANDOFF].sort(), "one LINE message, no email, SMS or other outbound table changed");
      await oneLineMessage(id, f.payer.contact);
      assert.deepEqual(diff.filter(table => !allowed.includes(table)), [], "no invoice, allocation, ledger, balance or other financial table changed");
      assert.deepEqual((await db.query("SELECT kind,source,actor_id::text FROM app.b010_source_events WHERE org_id=$1 AND payment_id=$2", [ORG_ID, id])).rows,
        [{ kind: "payment_rejected", source: "payment_result_in_app_only", actor_id: owner.session.userId }]);

      // The ended-lease list AND exact-report reader must retain the original
      // amount/date/time and every other row; only the decision and pending
      // indicator may change. "rejected" is the tenant-facing 不通過 state.
      const rejected = { ...submitted, status: "rejected", rejectionReason: "Synthetic correction" };
      assert.deepEqual(await history(), {
        ...beforeHistory,
        bill: { ...beforeHistory.bill, pending: false },
        reports: beforeHistory.reports.map(r => r.id === id ? rejected : r),
      });
      assert.deepEqual(await history(id), {
        ...beforeDetail,
        bill: { ...beforeDetail.bill, pending: false },
        reports: [rejected],
      });
      await runSenders(spies);
      assert.deepEqual(spies, drained, "no additional LINE, email, SMS, resolver or network activity");
      assert.deepEqual(changed(after, await fingerprint()).filter(table => OUTBOUND.includes(table) && !SEND_WRITES.includes(table)), [], "the run writes only the LINE message's own tables");
    }));
  } finally {
    await setOwnerPaymentFlags(db, false);
    await setFlags([...on, "payment_results_v2"], false);
  }
});

test("J3 bell control: under the same flags the legacy (non-3.0) rejection does reach the outbound producer, so the zero above is meaningful", async t => {
  const on = await allSendFlagsOn();
  await withEnvGates(async () => {
    const f = await lease();
    const id = await report(f.payer.s, f.lease);
    const before = await fingerprint();
    await rejectPayment(manager, id, "Synthetic: legacy");
    const grew = changed(before, await fingerprint()).filter(table => OUTBOUND.includes(table));
    t.diagnostic(`legacy rejection with the same flags changed: ${grew.join(", ")}`);
    assert.ok(grew.includes("app.b028_notification_events"), `the legacy writer queues a notification event with these flags: ${grew}`);
    // ...and the same sender run that found nothing after the 3.0 不通過 does pick that event up.
    await withSenderSpies(async spies => {
      await runSenders(spies);
      t.diagnostic(`senders after the legacy rejection: captured ${spies.captured}, LINE ${spies.line}, network ${spies.network.length}`);
      assert.ok(spies.captured + spies.line > 0, "a live sender path exists under these flags");
      assert.deepEqual(spies.network, [], "captured transports only");
    });
  });
  await setFlags(on, false);
});
