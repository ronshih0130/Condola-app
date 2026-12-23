// Gate 4B MED2 / PLT-55: disposable database only, captured LINE transport.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { resetAndSeed } from "./seed";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { asApiRole } from "./esign/line-source-guard.test";
import { insertTestAuthSession } from "./test-auth-session";
import type { Session } from "./types";
import { providerUserHash } from "./line/webhook";
import { createCapturedLineTransport } from "./line/transport";
import { confirmPayment } from "./domain";
import { runLinePushes } from "./line/push-runner";
import type { LineRecipientResolver } from "./line/rent-pushes";

// Spec-Change: PLT-55 / G4: the paged worker is the older app's. This database must still serve it after a way back.
import { P01_HANDOFF_KINDS, runHandoffPushes } from "./line/test-older-handoff-pushes";
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const env = { LINE_PLATFORM_ENABLED: "true", LINE_PUSH_QUOTA_GUARD: "true", LINE_LIVE_TRANSPORT: "true" };
const ready = { ...env, B137_LINE_PUSH_ENABLED: "true", LINE_PUSH_MONTHLY_LIMIT: "50" };
const origin = "https://example.invalid";
const flags = ["line_platform", "line_push", "notification_delivery_v2", "line_rent_push",
  "rent_reminders_v2", "payment_results_v2", "line_repair_push", "line_dispatch_push",
  "line_tenant_portal", "line_owner_portal", "line_vendor_portal", "notification_center_v2",
  "handoff_notifications_v3", "handover_records", "repair_approvals"];
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
let channel: string, provider: string, rent: { contact: string; user: string; invoice: string; due: string };
const originalFetch = globalThis.fetch;
let fetchCalls = 0;

async function flag(key: string, on = true) {
  await db.query(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($3::text))) ON CONFLICT(key) DO UPDATE SET value=excluded.value
    || CASE WHEN platform_settings.value ? 'allowed_contact_ids' THEN jsonb_build_object('allowed_contact_ids',platform_settings.value->'allowed_contact_ids') ELSE '{}'::jsonb END`, [key, on, ORG_ID]);
  await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1", [ORG_ID,key,on]);
}
/** CoS 12/15: runLinePushes requires line_push allowed_contact_ids. Raw JSON so malformed values can be tested. */
async function allowContacts(value: unknown) {
  await db.query("UPDATE platform_settings SET value=CASE WHEN $1::jsonb IS NULL THEN value-'allowed_contact_ids' ELSE jsonb_set(value,'{allowed_contact_ids}',$1::jsonb) END WHERE key='line_push'",
    [value === undefined ? null : JSON.stringify(value)]);
}
async function linkContact(contact: string, user: string, persona: "tenant" | "owner" | "vendor") {
  const to = "U" + randomBytes(16).toString("hex"), identityPepper = randomBytes(32).toString("hex");
  await db.query("DELETE FROM line_account_links WHERE contact_id=$1", [contact]);
  const identity = (await db.query(`INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona,friend_state)
    VALUES($1,$2,$3,$4,true) RETURNING id`, [channel,providerUserHash(provider,to,identityPepper),user,persona])).rows[0].id;
  await db.query(`INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status,linked_at,is_friend,login_identity_id,
    identity_verified_at,notification_opt_in,consented_at,consent_text_key,persona)
    VALUES($1,$2,$3,'linked',now(),true,$4,now(),true,now(),'line.binding.v1',$5)`, [ORG_ID,contact,channel,identity,persona]);
  return { to, identityPepper };
}
async function link() { return linkContact(rent.contact, rent.user, "tenant"); }
test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url, lock_timeout: 5_000 }); await db.connect();
  globalThis.fetch = async () => { fetchCalls++; throw new Error("network forbidden in MED2"); };
});
test.beforeEach(async () => {
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try {
    process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
    await resetAndSeed();
  } finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
  await db.query("UPDATE organizations SET feature_flags=feature_flags-'brand_v3' WHERE id=$1", [ORG_ID]);
  for (const f of flags) await flag(f);
  // Every org contact is allowed by default; the allowlist tests narrow or break it.
  await allowContacts((await db.query("SELECT id::text FROM contacts WHERE org_id=$1", [ORG_ID])).rows.map(r => r.id));
  const ch = (await db.query("SELECT id,line_provider_id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0];
  channel = ch.id; provider = ch.line_provider_id;
  await db.query("SELECT app.b033_liff_configure($1,'local-tenant','local-vendor','local-owner')", [channel]);
  await db.query("SELECT app.b033_channel_verify($1)", [channel]);
  await db.query("SELECT app.b033_org_budget_set($1,$2,date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date,180)", [channel,ORG_ID]);
  rent = (await db.query(`SELECT c.id contact,c.user_id::text "user",i.id::text invoice,i.due_date::text due FROM invoices i
    JOIN leases l ON l.id=i.lease_id JOIN lease_parties lp ON lp.lease_id=l.id AND lp.role='primary' JOIN contacts c ON c.id=lp.contact_id
    WHERE i.org_id=$1 AND c.user_id=$2 AND l.status='active' AND i.status IN ('open','partially_paid') AND i.balance_minor>0 ORDER BY i.due_date LIMIT 1`,
    [ORG_ID,USERS.tenant2])).rows[0];
  assert.ok(rent);
});
test.after(async () => {
  globalThis.fetch = originalFetch;
  await db?.end(); await clone?.cleanup();
  assert.equal(fetchCalls, 0);
});

async function v3Org() {
  await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"brand_v2\":true,\"brand_v3\":true}'::jsonb WHERE id=$1", [ORG_ID]);
  await db.query("UPDATE contacts SET email=$2,locale='zh-TW' WHERE id=$1", [rent.contact,"synthetic@example.invalid"]);
  await db.query("SELECT set_config('app.b120_env_v2','true',false)");
}
async function confirmedPayment() {
  await flag("notification_events_v2");
  const inv = (await db.query("SELECT lease_id::text lease, property_id::text property FROM invoices WHERE id=$1", [rent.invoice])).rows[0];
  const payment = (await db.query(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by)
    VALUES($1,$2,$3,$4,'TWD',1000,current_date,'bank_transfer','submitted','tenant_portal',$5) RETURNING id::text`, [ORG_ID,inv.property,inv.lease,rent.contact,rent.user])).rows[0].id as string;
  const manager: Session = { userId: USERS.manager, sessionId: await insertTestAuthSession(db, USERS.manager),
    email: "synthetic@example.invalid", name: "Local", kind: "staff", role: "manager",
    orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
  const previous = process.env.BRAND_V2;
  try { process.env.BRAND_V2 = "true"; await confirmPayment(manager, payment); }
  finally { if (previous === undefined) delete process.env.BRAND_V2; else process.env.BRAND_V2 = previous; }
  assert.equal((await db.query("SELECT 1 FROM app.b120_handoff_events WHERE kind='payment_confirmed' AND source_id=$1", [payment])).rowCount, 1);
  return payment;
}
async function handoffRows(kind: string) {
  return (await db.query(`SELECT d.*, e.kind FROM app.b120_handoff_deliveries d JOIN app.b120_handoff_recipients r ON r.org_id=d.org_id AND r.id=d.recipient_id
    JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id WHERE d.org_id=$1 AND e.kind=$2 ORDER BY d.claim_id`, [ORG_ID, kind])).rows;
}


const v3Env = { ...ready, BRAND_V2: "true" };

// Synthetic older admissions with valid authorization sources. Suppress only the
// fixture tables' user triggers in the disposable clone, avoiding 101 financial
// postings while keeping foreign-key checks enabled.
async function backlog(kind: "payment_confirmed" | "payment_report_withdrawn", count = 101, org = ORG_ID) {
  const other = (await db.query(`SELECT c.id contact,c.user_id principal,i.id invoice,i.lease_id lease,i.property_id property
    FROM invoices i JOIN lease_parties lp ON lp.org_id=i.org_id AND lp.lease_id=i.lease_id AND lp.role='primary'
    JOIN contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
    WHERE i.org_id=$1 AND c.user_id=$2 AND c.id<>$3 ORDER BY i.id LIMIT 1`, [org, USERS.tenant, rent.contact])).rows[0];
  assert.ok(other, "MED2 fixture: distinct unbound tenant");
  await db.query("UPDATE contacts SET email='unbound@example.invalid', locale='zh-TW' WHERE id=$1", [other.contact]);
  await db.query("DELETE FROM line_account_links WHERE contact_id=$1", [other.contact]);
  const actor = org === ORG_ID ? USERS.manager : USERS.coastAdmin;
  const fixtureTables = ["public.payments", "public.payment_allocations", "app.b117_report_changes"];
  await db.query("BEGIN");
  try {
    for (const table of fixtureTables) await db.query(`ALTER TABLE ${table} DISABLE TRIGGER USER`);
    for (let i=0; i<count; i++) {
      const payment = randomUUID(), event = randomUUID(), recipient = randomUUID();
      await db.query(`INSERT INTO payments(id,org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by,confirmed_by,confirmed_at)
        VALUES($1,$2,$3,$4,$5,'TWD',1,current_date,'bank_transfer','confirmed','tenant_portal',$6,$7,now())`,
        [payment,org,other.property,other.lease,other.contact,other.principal,actor]);
      await db.query(`INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES($1,$2,$3,1)`, [org,payment,other.invoice]);
      if (kind === "payment_report_withdrawn") await db.query(`INSERT INTO app.b117_report_changes(org_id,actor_id,request_id,payment_id,kind,digest)
        VALUES($1,$2,$3,$4,'withdraw','synthetic')`, [org,actor,randomUUID(),payment]);
      await db.query(`INSERT INTO app.b120_handoff_events(id,org_id,kind,source_table,source_id,actor_id,lease_id)
        VALUES($1,$2,$3,$4,$5,$6,$7)`, [event,org,kind,kind === "payment_confirmed" ? "payments" : "b117_report_changes",payment,actor,other.lease]);
      await db.query(`INSERT INTO app.b120_handoff_recipients(id,org_id,event_id,persona,contact_id,principal_id,preference_key)
        VALUES($1,$2,$3,'tenant',$4,$5,'handoff_result')`, [recipient,org,event,other.contact,other.principal]);
      await db.query("INSERT INTO app.b120_handoff_deliveries(org_id,recipient_id) VALUES($1,$2)", [org,recipient]);
    }
    for (const table of fixtureTables) await db.query(`ALTER TABLE ${table} ENABLE TRIGGER USER`);
    await db.query("COMMIT");
  } catch (error) { await db.query("ROLLBACK"); throw error; }
  const legacy = await db.query("SELECT * FROM app.b120_pending($1,true,100)", [org]);
  assert.equal(legacy.rowCount, Math.min(count,100), "MED2 fixture: backlog is authorized");
  return other.contact as string;
}

async function rowsForContact(contact: string) {
  return (await db.query(`SELECT d::text delivery,r::text recipient,e::text event FROM app.b120_handoff_deliveries d
    JOIN app.b120_handoff_recipients r ON r.org_id=d.org_id AND r.id=d.recipient_id
    JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id
    WHERE d.org_id=$1 AND r.contact_id=$2 ORDER BY d.claim_id`, [ORG_ID,contact])).rows;
}
async function prepare(kind: "payment_confirmed" | "payment_report_withdrawn") {
  await v3Org();
  const skipped = await backlog(kind);
  const target = await link();
  await confirmedPayment();
  const transport = createCapturedLineTransport({ mode: "accepted" });
  const resolver: LineRecipientResolver = async ({contactId}) => contactId === rent.contact ? target : null;
  return { skipped, target, transport, resolver };
}
async function run(fixture: Awaited<ReturnType<typeof prepare>>) {
  return runLinePushes({ env: v3Env, transport: fixture.transport, resolver: fixture.resolver, origin,
    limits: { maxClaimsPerRunner: 100 } });
}

for (const [name, kind] of [["MED2_100_OTHER_KINDS_THEN_PAYMENT", "payment_report_withdrawn"],
  ["MED2_100_UNBOUND_THEN_BOUND", "payment_confirmed"]] as const) {
  test(name, { timeout: 60_000 }, async () => {
    const fixture = await prepare(kind);
    const before = await rowsForContact(fixture.skipped);
    await run(fixture);
    if (kind === "payment_report_withdrawn") {
      assert.equal(fixture.transport.calls.length, 1, `${name}: eligible recipient starved`);
    }
    for (let i=0; i<2; i++) await run(fixture);
    assert.equal(fixture.transport.calls.length, 1, `${name}: eligible recipient starved`);
    assert.deepEqual(await rowsForContact(fixture.skipped), before, "MED2_SKIPPED_ROWS_UNCHANGED");
    const sent = await handoffRows("payment_confirmed");
    assert.equal(sent.filter(r => r.status === "sent").length, 1);
  });
}

test("MED2_SKIPPED_ROWS_UNCHANGED", { timeout: 60_000 }, async () => {
  const fixture = await prepare("payment_confirmed");
  const before = await rowsForContact(fixture.skipped);
  const emailBefore = (await db.query("SELECT count(*)::int n FROM app.b028_delivery_attempts WHERE source_kind='b120_handoff'")).rows[0].n;
  for (let i=0; i<4; i++) await run(fixture);
  assert.deepEqual(await rowsForContact(fixture.skipped), before);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b028_delivery_attempts WHERE source_kind='b120_handoff'")).rows[0].n, emailBefore);
  assert.equal(fixture.transport.calls.length, 1, "MED2_SKIPPED_ROWS_UNCHANGED: eligible recipient starved");
});

async function page(kinds = ["payment_confirmed"], limit = 100, org = ORG_ID, activeOrg?: string) {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query("BEGIN");
    await asApiRole(client, "service_role");
    if (activeOrg) await client.query("SELECT set_config('app.active_org_id',$1,true)", [activeOrg]);
    const result = await client.query<{claim_id: string; recipient_id: string}>(
      "SELECT * FROM app.b120_pending_line($1,true,$2,$3)", [org,kinds,limit]);
    await client.query("COMMIT");
    return result.rows;
  } finally { await client.end(); }
}

test("MED2_CONCURRENT_PAGES_WRAP_AND_LEGACY", { timeout: 60_000 }, async () => {
  const fixture = await prepare("payment_confirmed");
  // Attempt times must not move older admissions behind the newer unattempted row.
  await db.query(`UPDATE app.b120_handoff_deliveries d SET attempted_at=now()
    FROM app.b120_handoff_recipients r WHERE r.org_id=d.org_id AND r.id=d.recipient_id AND r.contact_id=$1`, [fixture.skipped]);
  const legacy = (await db.query("SELECT * FROM app.b120_pending($1,true,100)", [ORG_ID])).rows;
  const immutableOrder = (await db.query(`SELECT d.claim_id,d.recipient_id FROM app.b120_handoff_deliveries d
    JOIN app.b120_handoff_recipients r ON r.org_id=d.org_id AND r.id=d.recipient_id
    JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id
    WHERE d.org_id=$1 AND d.status='pending' AND e.kind='payment_confirmed'
    ORDER BY e.admitted_at,d.claim_id LIMIT 100`, [ORG_ID])).rows;
  // A first insert may hold the cursor through the authorized scan for longer
  // than its 2s lock budget. Drain both clients before any failure can reach reset.
  const pages = await Promise.allSettled([page(), page()]);
  const completed = pages.flatMap(p => p.status === "fulfilled" ? [p.value] : []);
  const failed = pages.filter(p => p.status === "rejected");
  if (failed.length) {
    const error = failed[0].reason;
    if (failed.length !== 1 || error?.code !== "55P03" ||
        !/\b(?:INSERT INTO|FROM) app\.b120_line_cursors\b/i.test(error.where ?? "")) throw error;
    // Model the next pass only after the winner has committed. Never retry a
    // second failure, an unrelated lock or an empty/overlapping successful page.
    assert.equal(completed[0].length, 100, "a timed-out allocation must not consume the first page");
    completed.push(await page());
  }
  const [a, b] = completed;
  assert.deepEqual([a.length,b.length].sort((x,y)=>x-y), [2,100]);
  assert.equal(new Set([...a,...b].map(r => r.claim_id)).size, 102);
  assert.deepEqual(await page(), immutableOrder, "cursor wraps in immutable admission order");
  assert.deepEqual((await db.query("SELECT * FROM app.b120_pending($1,true,100)", [ORG_ID])).rows, legacy);
});

test("MED2_LOCKED_CURSOR_SKIPS_ONLY_ITS_ORG", { timeout: 60_000 }, async () => {
  await v3Org(); await confirmedPayment();
  await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"brand_v2\":true,\"brand_v3\":true}'::jsonb WHERE id=$1", [ORG2_ID]);
  for (const key of ["line_platform", "line_push", "notification_delivery_v2", "handoff_notifications_v3", "payment_results_v2"]) {
    await db.query("UPDATE platform_settings SET value=jsonb_set(value,'{allowed_org_ids}',value->'allowed_org_ids'||jsonb_build_array($2::text)) WHERE key=$1", [key,ORG2_ID]);
    await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG2_ID,key]);
  }
  await backlog("payment_confirmed", 1, ORG2_ID);
  // MED2 keys cursors by (org_id, allowed_kinds, env_v2). Lock the runner's full scope
  // even though this fixture has only a payment_confirmed event.
  const lockedPage = await page([...P01_HANDOFF_KINDS]);
  assert.equal(lockedPage.length, 1);
  const before = await handoffRows("payment_confirmed");
  const blocker = new Client({ connectionString: process.env.DATABASE_URL });
  await blocker.connect();
  try {
    await blocker.query("BEGIN");
    const locked = await blocker.query("SELECT * FROM app.b120_line_cursors WHERE org_id=$1 FOR UPDATE", [ORG_ID]);
    assert.equal(locked.rowCount, 1);
    assert.deepEqual(new Set(locked.rows[0].allowed_kinds), P01_HANDOFF_KINDS);
    assert.equal(locked.rows[0].env_v2, v3Env.BRAND_V2 === "true");
    const transport = createCapturedLineTransport({ mode: "accepted" });
    const result = await runLinePushes({ env: v3Env, transport, resolver: async () => null, origin });
    assert.deepEqual(result.runners.find(r => r.runner === "handoff"), {
      runner: "handoff", orgs: 2, processed: 1, sent: 0, noRecipient: 1, outcomes: { no_recipient: 1 },
    });
    assert.equal(transport.calls.length, 0);
    assert.deepEqual(await handoffRows("payment_confirmed"), before);
    const cursor = await db.query("SELECT after_claim_id FROM app.b120_line_cursors WHERE org_id=$1", [ORG2_ID]);
    assert.ok(cursor.rows[0]?.after_claim_id, "other org allocated and processed its page");
  } finally {
    await blocker.query("ROLLBACK");
    await blocker.end();
  }
});

test("MED2_EMPTY_SCOPE_AND_GATEWAY_PRIVILEGES", { timeout: 60_000 }, async () => {
  await prepare("payment_confirmed");
  assert.deepEqual(await page([]), []);
  const transport = createCapturedLineTransport({ mode: "accepted" });
  assert.deepEqual(await runHandoffPushes(ORG_ID, { env: v3Env, transport, lineOnlyKinds: new Set<string>(),
    resolveRecipient: async () => { throw new Error("empty scope must not resolve"); } }), []);
  await allowContacts([]);
  await runLinePushes({ env: v3Env, transport, origin });
  assert.equal(transport.calls.length, 0);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b120_line_cursors")).rows[0].n, 0);
  for (const role of ["anon", "authenticated", "service_role"]) {
    const grants = (await db.query(`SELECT has_function_privilege($1,'app.b120_pending_line(uuid,boolean,text[],integer)','EXECUTE') executable,
      has_table_privilege($1,'app.b120_line_cursors','SELECT') readable`, [role])).rows[0];
    assert.equal(grants.executable, role === "service_role");
    assert.equal(grants.readable, false);
  }
  assert.deepEqual(await page(["payment_confirmed"], 100, ORG2_ID), []);
  assert.deepEqual(await page(["payment_confirmed"], 100, ORG_ID, ORG2_ID), []);
});

test("MED2_AUTHORIZATION_REVOKED_AFTER_DISCOVERY", { timeout: 60_000 }, async () => {
  await v3Org(); const target = await link(); await confirmedPayment();
  await db.query(`INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,principal_id,handoff_result)
    VALUES($1,'tenant',$2,$3,true)`, [ORG_ID,rent.contact,rent.user]);
  const [delivery] = await handoffRows("payment_confirmed");
  const transport = createCapturedLineTransport({ mode: "accepted" });
  let revoked = false;
  const results = await runHandoffPushes(ORG_ID, { env: v3Env, transport, lineOnlyKinds: P01_HANDOFF_KINDS,
    resolveRecipient: async () => {
      // Context holds SHARE locks on platform_settings and the org until this callback
      // returns. Revoking the existing preference avoids those locks and commits
      // before dispatch checks the PLT-55 preference gate ahead of b120_authorized.
      const updated = await db.query(`UPDATE app.b120_handoff_preferences SET handoff_result=false
        WHERE org_id=$1 AND persona='tenant' AND contact_id=$2 AND handoff_result`, [ORG_ID,rent.contact]);
      revoked = updated.rowCount === 1;
      return target;
    } });
  assert.ok(revoked, "resolver reached and authorization revoked before dispatch");
  assert.deepEqual(results, [{ claimId: delivery.claim_id, status: "suppressed" }]);
  assert.equal(transport.calls.length, 0);
  const [stored] = await handoffRows("payment_confirmed");
  assert.equal(stored.claim_id, delivery.claim_id);
  assert.equal(stored.status, "suppressed");
  assert.equal(stored.reason, "suppressed_by_preference");
});

test("MED2_UNKNOWN_AND_REPLAY", { timeout: 60_000 }, async () => {
  await v3Org(); const target = await link(); await confirmedPayment();
  const timeout = createCapturedLineTransport({ mode: "timeout" });
  const deps = { env: v3Env, lineOnlyKinds: P01_HANDOFF_KINDS, resolveRecipient: async () => target };
  await runHandoffPushes(ORG_ID, { ...deps, transport: timeout });
  assert.equal(timeout.calls.length, 1);
  assert.equal((await handoffRows("payment_confirmed"))[0].status, "pending");
  assert.equal((await db.query("SELECT status FROM app.b033_push_reservations WHERE org_id=$1", [ORG_ID])).rows[0].status, "unknown");
  const accepted = createCapturedLineTransport({ mode: "accepted" });
  // Immediate replay may defer while the unknown reservation is active, but cannot fork its identity.
  await runHandoffPushes(ORG_ID, { ...deps, transport: accepted });
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b033_push_reservations WHERE org_id=$1", [ORG_ID])).rows[0].n, 1);
  const first = timeout.calls[0];
  assert.ok(first.method === "push");
  for (const call of accepted.calls) {
    assert.ok(call.method === "push");
    assert.equal(call.request.headers["X-Line-Retry-Key"], first.request.headers["X-Line-Retry-Key"]);
  }
});


test("MED2_BUSY_RETRY_DOES_NOT_STARVE_NEW_ADMISSION", { timeout: 60_000 }, async () => {
  await v3Org();
  const contactA = await backlog("payment_confirmed", 1);
  const targetA = await linkContact(contactA, USERS.tenant, "tenant");
  const targetC = await link();
  const timeout = createCapturedLineTransport({ mode: "timeout" });
  const accepted = createCapturedLineTransport({ mode: "accepted" });
  const resolveRecipient: LineRecipientResolver = async ({contactId}) =>
    contactId === contactA ? targetA : contactId === rent.contact ? targetC : null;
  const deps = { env: v3Env, lineOnlyKinds: P01_HANDOFF_KINDS, resolveRecipient,
    limit: 1, transport: { push: (request: Parameters<typeof timeout.push>[0]) =>
      request.to === targetA.to ? timeout.push(request) : accepted.push(request) } };
  // A times out once, then its reservation is busy. Each context attempt still
  // updates attempted_at, which would move an attempt-time cursor past new admissions.
  for (let i=0; i<2; i++) await runHandoffPushes(ORG_ID, deps);
  assert.ok(timeout.calls.length >= 1, "A reached the timeout transport");
  const [deliveryA] = await handoffRows("payment_confirmed");
  assert.equal(deliveryA.status, "pending");
  assert.ok(deliveryA.attempted_at);

  await confirmedPayment();
  for (let i=0; i<3; i++) await runHandoffPushes(ORG_ID, deps);
  assert.equal(accepted.calls.length, 1, "C must be sent exactly once despite A remaining busy");
  const call = accepted.calls[0];
  assert.ok(call.method === "push");
  assert.equal(call.request.to, targetC.to);
  const rows = await handoffRows("payment_confirmed");
  assert.equal(rows.find(r => r.claim_id === deliveryA.claim_id)?.status, "pending");
  assert.equal(rows.find(r => r.claim_id !== deliveryA.claim_id)?.status, "sent");
});


test("MED2_SETTLED_REPLAY", { timeout: 60_000 }, async () => {
  await v3Org(); const target = await link(); await confirmedPayment();
  const transport = createCapturedLineTransport({ mode: "accepted" });
  const deps = { env: v3Env, lineOnlyKinds: P01_HANDOFF_KINDS, resolveRecipient: async () => target };
  await runHandoffPushes(ORG_ID, { ...deps, transport });
  assert.equal(transport.calls.length, 1);
  const [delivery] = await handoffRows("payment_confirmed");
  assert.equal(delivery.status, "sent");
  await db.query("UPDATE app.b120_handoff_deliveries SET status='pending' WHERE org_id=$1 AND claim_id=$2", [ORG_ID,delivery.claim_id]);
  await runHandoffPushes(ORG_ID, { ...deps, transport });
  assert.equal(transport.calls.length, 1);
  assert.equal((await handoffRows("payment_confirmed"))[0].status, "sent");
});

test("MED2_CONCURRENT_RUNNERS_DEDUPE", { timeout: 60_000 }, async () => {
  await v3Org(); const target = await link(); await confirmedPayment();
  const transport = createCapturedLineTransport({ mode: "accepted" });
  let entered!: () => void;
  let release!: () => void;
  const dispatching = new Promise<void>(resolve => { entered = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  const deps = { env: v3Env, lineOnlyKinds: P01_HANDOFF_KINDS, resolveRecipient: async () => target,
    limit: 1, timeoutMs: 10_000, transport: { async push(request: Parameters<typeof transport.push>[0]) {
      entered();
      await released;
      return transport.push(request);
    } } };
  const first = runHandoffPushes(ORG_ID, deps);
  let second: Awaited<typeof first>;
  try {
    await Promise.race([dispatching, first.then(() => { throw new Error("first runner never dispatched"); })]);
    // The first provider call is in flight, so the second page wraps to the same pending claim.
    // Use the immediate captured transport for the second runner to expose a duplicate send.
    second = await runHandoffPushes(ORG_ID, { ...deps, transport });
    assert.equal(second.length, 1);
    assert.equal(second[0].status, "busy");
  } finally {
    release();
    await first;
  }
  assert.equal(second[0].claimId, (await first)[0].claimId);
  assert.equal(transport.calls.length, 1);
  assert.equal((await handoffRows("payment_confirmed"))[0].status, "sent");
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b033_push_reservations WHERE org_id=$1", [ORG_ID])).rows[0].n, 1);
});
