// B-137 phase 0: disposable database only; no provider or Email adapter.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { resetAndSeed } from "./seed";
import { ORG_ID, USERS } from "./ids";
import { svc } from "./db";
import { saveRepairRecord } from "./repairs";
import { dispatchVendor, approveVendorSharing, __setVendorLinkKillSwitchForTests } from "./vendor-repair";
import { insertTestAuthSession } from "./test-auth-session";
import type { Session } from "./types";
import { providerUserHash } from "./line/webhook";
import { createCapturedLineTransport } from "./line/transport";
import { claimRentPushes, dispatchRentPush } from "./line/rent-pushes";
import { confirmPayment } from "./domain";
import { noRecipientResolver, runLinePushes, type LinePushRun } from "./line/push-runner";
import type { LineRecipientResolver } from "./line/rent-pushes";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
// Guard NOT ready: no explicit LINE_PUSH_MONTHLY_LIMIT (the implicit 180 default does not count).
const env = { B137_LINE_PUSH_ENABLED: "true", LINE_PLATFORM_ENABLED: "true", LINE_PUSH_QUOTA_GUARD: "true", LINE_LIVE_TRANSPORT: "true" };
const ready = { ...env, LINE_PUSH_MONTHLY_LIMIT: "50" };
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
function at(offset = 0) { return new Date(Date.parse(`${rent.due}T04:00:00Z`) + offset * 86_400_000); }
async function schedule(offset = 0) {
  const event = (await svc(null, c => c.query("SELECT app.b010_schedule_rent($1,$2,$3)::text AS id", [ORG_ID,rent.invoice,at(offset).toISOString()]))).rows[0].id;
  assert.ok(event, "committed rent occurrence");
  return event;
}
async function openClaims(now: Date) {
  return (await db.query("SELECT * FROM app.b037_open($1,200) WHERE org_id=$2", [now.toISOString(),ORG_ID])).rows;
}
// Full row fingerprints also catch terminal transitions, leases, cursor advancement,
// fallback attempts, or mutation of existing Email rows, not merely new row counts.
const tables = ["public.notifications", "public.deliveries", "public.email_log",
  "app.b028_recipient_claims", "app.b028_delivery_attempts", "app.b028_delivery_attempt_events",
  "app.b037_rent_push_claims", "app.b037_event_marks", "app.b136_rent_admissions", "app.b136_rent_event_owners",
  "app.b038_repair_pushes", "app.b038_repair_cursors", "app.b039_dispatch_events",
  "app.b120_handoff_events", "app.b120_handoff_recipients", "app.b120_handoff_deliveries",
  "app.b033_push_reservations", "app.b033_push_fallbacks", "public.line_push_usage", "public.audit_log"];
async function snapshot() {
  const out: Record<string,string> = {};
  for (const table of tables) {
    out[table] = (await db.query(`SELECT count(*)::text||':'||md5(coalesce(string_agg(t::text,'|' ORDER BY t::text),'')) AS s FROM ${table} t`)).rows[0].s;
  }
  return out;
}

/** Populates the actual repair and dispatch queues using existing producers. */
async function populate() {
  const staff: Session = { userId: USERS.admin, sessionId: await insertTestAuthSession(db, USERS.admin),
    email: "synthetic@example.invalid", name: "Local", kind: "staff", role: "admin",
    orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
  const ticket = (await db.query("SELECT id FROM maintenance_tickets WHERE org_id=$1 AND ticket_number=1001", [ORG_ID])).rows[0].id;
  await saveRepairRecord(staff, ticket, { status: "in_progress", note: "Synthetic repair", internal: false, vendorName: "",
    estimated: "", finalCost: "", costBearer: "undecided", scheduledOn: "", completedOn: "", postExpense: false });
  assert.ok((await svc(null, c => c.query("SELECT app.b038_repair_enqueue($1) n", [ORG_ID]))).rows[0].n > 0);
  await flag("vendor_dispatch"); await flag("vendor_link");
  __setVendorLinkKillSwitchForTests(true);
  try {
    // The producer consults its own process environment. Set only within the disposable fixture.
    const previous = process.env.LINE_PLATFORM_ENABLED;
    try {
      process.env.LINE_PLATFORM_ENABLED = "true";
      const dispatchTicket = randomUUID();
      await db.query(`INSERT INTO maintenance_tickets(id,org_id,property_id,ticket_number,category,title,description,status)
        SELECT $1,$2,id,(SELECT coalesce(max(ticket_number),0)+1 FROM maintenance_tickets WHERE org_id=$2),
        'plumbing','Synthetic repair','Synthetic repair','open'
        FROM properties WHERE org_id=$2 AND archived_at IS NULL ORDER BY id LIMIT 1`, [dispatchTicket,ORG_ID]);
      const vendorId = (await db.query("SELECT id FROM contacts WHERE org_id=$1 AND is_vendor AND archived_at IS NULL LIMIT 1", [ORG_ID])).rows[0].id;
      const job = await dispatchVendor(staff, dispatchTicket, { vendorId, vendorName: "",
        vendorPhone: "", contactWindow: "Monday" }, "https://example.invalid");
      await approveVendorSharing(staff, dispatchTicket, job.jobId, { description: "Synthetic repair", attachmentIds: [] });
    } finally {
      if (previous === undefined) delete process.env.LINE_PLATFORM_ENABLED; else process.env.LINE_PLATFORM_ENABLED = previous;
    }
  } finally { __setVendorLinkKillSwitchForTests(null); }
  assert.ok((await db.query("SELECT 1 FROM app.b038_repair_pushes WHERE org_id=$1 AND state='queued'", [ORG_ID])).rowCount);
  assert.ok((await db.query("SELECT 1 FROM app.b039_dispatch_events WHERE org_id=$1 AND status='pending'", [ORG_ID])).rowCount);
}

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
  globalThis.fetch = async () => { fetchCalls++; throw new Error("network forbidden in B-137"); };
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

test("B137_RUNNER_GUARD_NOT_READY: every flag on but the guard not ready: claims stay open, zero DB writes and zero HTTP", async () => {
  await link();
  await schedule();
  assert.ok(await claimRentPushes(at(), env));
  const pending = await openClaims(at());
  assert.ok(pending.length > 0);

  await populate();
  const before = await snapshot(), transport = createCapturedLineTransport({ mode: "accepted" });
  for (const notReady of [env, { ...ready, LINE_PUSH_QUOTA_GUARD: "false" }, { ...ready, LINE_PUSH_QUOTA_GUARD: undefined },
    { ...ready, LINE_PUSH_MONTHLY_LIMIT: "181" }, { ...ready, LINE_LIVE_TRANSPORT: undefined }]) {
    for (const resolver of [noRecipientResolver, undefined]) {
      const result = await runLinePushes({ env: notReady, transport, resolver, origin, now: at() });
      assert.equal(result.runners.length, 6);
      assert.ok(result.runners.every(r => "skipped" in r && r.skipped === "guard_not_ready"), "B137_RUNNER_GUARD_NOT_READY");
    }
    // Default (live) transport as the cron route uses it.
    await runLinePushes({ env: notReady, origin, now: at() });
  }
  assert.equal(transport.calls.length, 0, "B137_RUNNER_GUARD_NOT_READY zero sends");
  assert.equal(fetchCalls, 0, "B137_RUNNER_GUARD_NOT_READY zero HTTP");
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual(await openClaims(at()), pending);
});

/** A 3.0 (brand_v3) org like staging Org1, with a planned LINE rent admission and pending B-120 handoff work. */
async function v3Org() {
  await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"brand_v2\":true,\"brand_v3\":true}'::jsonb WHERE id=$1", [ORG_ID]);
  await db.query("UPDATE contacts SET email=$2,locale='zh-TW' WHERE id=$1", [rent.contact,"synthetic@example.invalid"]);
  await db.query("SELECT set_config('app.b120_env_v2','true',false)");
}
/** A published handover: B-120 pending work for the rent tenant that is NOT the 「確認收款」 event. */
async function handover() {
  const lease = (await db.query("SELECT lease_id FROM invoices WHERE id=$1", [rent.invoice])).rows[0].lease_id;
  await db.query("INSERT INTO app.handover_records(org_id,lease_id,phase) VALUES($1,$2,'move_in') ON CONFLICT(org_id,lease_id,phase) DO NOTHING", [ORG_ID,lease]);
  const record = (await db.query("SELECT id FROM app.handover_records WHERE org_id=$1 AND lease_id=$2 AND phase='move_in'", [ORG_ID,lease])).rows[0].id;
  await db.query("INSERT INTO app.handover_versions(org_id,lease_id,record_id,revision,note,created_by) SELECT $1,$2,$3,coalesce(max(revision),0)+1,'',$4 FROM app.handover_versions WHERE record_id=$3", [ORG_ID,lease,record,USERS.admin]);
}
async function v3Setup() {
  const target = await link();
  await v3Org();
  const event = await schedule(-3);
  const pending = async () => (await db.query("SELECT * FROM app.b136_pending_line($1,$2,100)", [ORG_ID,at(-3).toISOString()])).rows;
  const admissions = await pending();
  assert.ok(admissions.length > 0);
  await handover();
  const handoffs = async () => (await db.query("SELECT * FROM app.b120_pending($1,true,100)", [ORG_ID])).rows;
  const pendingHandoffs = await handoffs();
  assert.ok(pendingHandoffs.length > 0);
  assert.ok((await db.query("SELECT id FROM app.b136_rent_admissions WHERE event_id=$1 AND line_planned", [event])).rowCount);
  return { target, event, pending, admissions, handoffs, pendingHandoffs };
}
const v3Env = { ...ready, BRAND_V2: "true" };
const v3Tables = ["public.email_log", "app.b028_recipient_claims", "app.b028_delivery_attempts", "app.b028_delivery_attempt_events",
  "app.b033_push_fallbacks", "app.b120_handoff_events", "app.b120_handoff_recipients", "app.b120_handoff_deliveries"];

test("B137_RUNNER_V3_UNTOUCHED: on a 3.0 org only v3 rent runs; without a recipient nothing is sent and handoff and Email are untouched", async () => {
  const v3 = await v3Setup();
  const before = await snapshot(), emailBefore = await emailDeliveries(), transport = createCapturedLineTransport({ mode: "accepted" });
  const result = await runLinePushes({ env: v3Env, transport, resolver: noRecipientResolver, origin, now: at(-3) });
  // B-120 owns 3.0 orgs: the legacy lane gates are off. Handoff reads the handover row and rolls it back.
  assert.deepEqual(ran(result), ["flag_off", "ran", "flag_off", "flag_off", "ran", "flag_off"]);
  assert.equal(transport.calls.length, 0);
  assert.ok(result.noRecipient > 0);
  const after = await snapshot();
  for (const table of [...v3Tables, "app.b033_push_reservations", "public.deliveries"]) assert.equal(after[table], before[table], table);
  assert.equal(await emailDeliveries(), emailBefore);
  assert.deepEqual((await v3.pending()).map(r => r.admission_id), v3.admissions.map(r => r.admission_id), "admission stays pending");
  assert.deepEqual(await v3.handoffs(), v3.pendingHandoffs);
});

test("B137_P01_V3_RENT_SENDS: a 3.0 org with flags on and an allowlisted bound tenant makes exactly one rent push", async () => {
  const v3 = await v3Setup();
  const before = await snapshot(), transport = createCapturedLineTransport({ mode: "accepted" });
  const result = await runLinePushes({ env: v3Env, transport, resolver: mapResolver(new Map([[rent.contact, v3.target]])), origin, now: at(-3) });
  assert.deepEqual(ran(result), ["flag_off", "ran", "flag_off", "flag_off", "ran", "flag_off"]);
  assert.equal(transport.calls.length, 1, "B137_P01_V3_RENT_SENDS exactly one transport call");
  const call = transport.calls[0];
  assert.ok(call.method === "push" && call.request.to === v3.target.to, "B137_P01_V3_RENT_SENDS to the bound tenant");
  const claim = (await db.query("SELECT claim_id::text id FROM app.b037_rent_push_claims WHERE org_id=$1 AND event_id=$2", [ORG_ID, v3.event])).rows;
  assert.ok(call.method === "push" && claim.some(r => r.id === call.request.headers["X-Line-Retry-Key"]), "B137_P01_V3_RENT_SENDS this event's claim");
  assert.equal(result.sent, 1);
  const after = await snapshot();
  for (const table of v3Tables) assert.equal(after[table], before[table], `B137_P01_V3_RENT_SENDS no Email/handoff: ${table}`);
  assert.deepEqual(await v3.handoffs(), v3.pendingHandoffs);
});

test("B137_P01_V3_RENT_NOT_ALLOWLISTED: a bound tenant outside allowed_contact_ids gets nothing and no fallback", async () => {
  const v3 = await v3Setup();
  await allowContacts([randomUUID()]);
  const before = await snapshot(), emailBefore = await emailDeliveries(), transport = createCapturedLineTransport({ mode: "accepted" });
  const result = await runLinePushes({ env: v3Env, transport, resolver: mapResolver(new Map([[rent.contact, v3.target]])), origin, now: at(-3) });
  assert.deepEqual(ran(result), ["flag_off", "ran", "flag_off", "flag_off", "ran", "flag_off"]);
  assert.equal(transport.calls.length, 0, "B137_P01_V3_RENT_NOT_ALLOWLISTED zero sends");
  assert.ok(result.noRecipient > 0);
  const after = await snapshot();
  for (const table of [...v3Tables, "app.b033_push_reservations", "public.deliveries"])
    assert.equal(after[table], before[table], `B137_P01_V3_RENT_NOT_ALLOWLISTED no fallback: ${table}`);
  assert.equal(await emailDeliveries(), emailBefore);
  assert.deepEqual((await v3.pending()).map(r => r.admission_id), v3.admissions.map(r => r.admission_id), "admission stays pending");
});

for (const revoked of ["line_rent_push", "rent_reminders_v2"]) {
  test(`B-137 legacy rent rechecks ${revoked} after prepare before transport`, async () => {
    const target = await link();
    const event = await schedule();
    assert.ok(await claimRentPushes(at(), env));
    const claim = (await db.query("SELECT claim_id FROM app.b037_rent_push_claims WHERE event_id=$1 AND recipient_contact_id=$2 AND state='claimed'", [event,rent.contact])).rows[0];
    assert.ok(claim);
    const before = await snapshot();
    const transport = createCapturedLineTransport({ mode: "accepted" });
    let resolved = 0;
    await dispatchRentPush(ORG_ID, claim.claim_id, at(), transport, async () => {
      resolved++;
      await flag(revoked, false);
      return target;
    }, env);
    assert.equal(resolved, 1, "eligible preparation must reach the resolver");
    assert.equal(transport.calls.length, 0);
    const after = await snapshot();
    for (const table of ["public.deliveries", "public.email_log", "app.b028_recipient_claims",
      "app.b028_delivery_attempts", "app.b033_push_fallbacks", "app.b033_push_reservations"]) {
      assert.equal(after[table], before[table], table);
    }
    await flag(revoked);
    assert.ok((await openClaims(at())).some(row => row.claim_id === claim.claim_id), "revoked claim stays retryable");
  });
}

// ---- B-137 phase 0 wiring (CoS 12/15): B-037/B-038/B-039 through runLinePushes behind every gate. ----
const LANE_FLAGS = { legacyRent: "line_rent_push", repair: "line_repair_push", dispatch: "line_dispatch_push" } as const;
const laneTables = {
  legacyRent: ["app.b037_rent_push_claims", "app.b037_event_marks"],
  repair: ["app.b038_repair_pushes", "app.b038_repair_cursors"],
  dispatch: ["app.b039_dispatch_events"],
} as const;
// No Email and no LINE fallback may appear for a skipped or off lane.
const fallbackTables = ["public.email_log", "app.b028_recipient_claims", "app.b028_delivery_attempts",
  "app.b028_delivery_attempt_events", "app.b033_push_fallbacks"];
// Spec-Change: RD-08 / OPR-AC1–AC6 adds an independently gated, default-OFF owner lane.
const ran = (result: LinePushRun) => result.runners.map(r => "skipped" in r ? r.skipped : "ran");
/** Resolver over the bindings this test made; an unknown contact resolves to null. */
function mapResolver(targets: Map<string, { to: string; identityPepper: string }>): LineRecipientResolver {
  return async ({ contactId }) => targets.get(contactId) ?? null;
}
async function emailDeliveries() {
  return (await db.query("SELECT count(*)::int n FROM deliveries WHERE org_id=$1 AND channel='email'", [ORG_ID])).rows[0].n;
}
/** Links the rent tenant and every tenant-persona repair recipient with a user; owners stay unbound. */
async function linkRecipients() {
  const targets = new Map<string, { to: string; identityPepper: string }>();
  targets.set(rent.contact, await link());
  const repair = (await db.query(`SELECT DISTINCT p.recipient_contact_id::text contact, c.user_id::text "user" FROM app.b038_repair_pushes p
    JOIN contacts c ON c.id=p.recipient_contact_id WHERE p.org_id=$1 AND p.persona='tenant' AND c.user_id IS NOT NULL`, [ORG_ID])).rows;
  for (const row of repair) if (!targets.has(row.contact)) targets.set(row.contact, await linkContact(row.contact, row.user, "tenant"));
  return targets;
}

/** Binds the dispatched vendor (B-039 reads the link at run time) and adds it to the resolver map. */
async function linkVendor(targets: Map<string, { to: string; identityPepper: string }>) {
  const contact = (await db.query("SELECT vendor_contact_id::text id FROM app.b039_dispatch_events WHERE org_id=$1 AND status='pending' LIMIT 1", [ORG_ID])).rows[0]?.id;
  assert.ok(contact);
  // Vendor LINE identities map through a B-026 vendor account, not contacts.user_id.
  await flag("vendor_account");
  const user = randomUUID();
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [user, `b137-vendor-${user}@example.invalid`]);
  const invite = (await db.query(`INSERT INTO app.b026_vendor_account_invites(org_id,contact_id,user_id,token_hash,created_by,expires_at,claimed_at)
    VALUES($1,$2,$3,$4,$5,now()+interval '1 day',now()) RETURNING id`, [ORG_ID, contact, user, randomBytes(32).toString("hex"), USERS.admin])).rows[0].id;
  await db.query("INSERT INTO app.b026_vendor_accounts(org_id,contact_id,user_id,invite_id) VALUES($1,$2,$3,$4)", [ORG_ID, contact, user, invite]);
  const target = await linkContact(contact, user, "vendor");
  targets.set(contact, target);
  return target;
}

test("B137_RUNNER_ALL_FLAGS_OFF: absent or disabled push flags mean zero sends, zero writes and zero HTTP", async () => {
  await link();
  await schedule();
  assert.ok(await claimRentPushes(at(), env));
  await populate();
  const keys = ["line_push", "notification_delivery_v2", ...Object.values(LANE_FLAGS)];
  for (const mode of ["disabled", "absent"] as const) {
    for (const key of keys) {
      if (mode === "absent") await db.query("DELETE FROM platform_settings WHERE key=$1", [key]);
      else await flag(key, false);
    }
    const before = await snapshot(), transport = createCapturedLineTransport({ mode: "accepted" });
    const result = await runLinePushes({ env: ready, transport, resolver: async () => ({ to: "U" + "0".repeat(32), identityPepper: "x" }), origin, now: at() });
    // An absent line_push row also removes its required allowlist, which refuses the run first.
    assert.deepEqual(ran(result), mode === "absent" ? Array(6).fill("allowlist_required")
      : ["flag_off", "flag_off", "flag_off", "flag_off", "flag_off", "flag_off"], `B137_RUNNER_ALL_FLAGS_OFF ${mode}`);
    assert.equal(transport.calls.length, 0, `B137_RUNNER_ALL_FLAGS_OFF zero sends (${mode})`);
    assert.deepEqual(await snapshot(), before, `B137_RUNNER_ALL_FLAGS_OFF zero writes (${mode})`);
  }
  // Default resolver and live transport, as the cron route calls it.
  await runLinePushes({ env: ready, origin, now: at() });
  assert.equal(fetchCalls, 0, "B137_RUNNER_ALL_FLAGS_OFF zero HTTP");
});

for (const lane of Object.keys(LANE_FLAGS) as (keyof typeof LANE_FLAGS)[]) {
  test(`B137_RUNNER_ONLY_ITS_KIND: only ${LANE_FLAGS[lane]} on sends only its own kind`, async () => {
    // Bind first: a rent claim made before the binding has no link to send to.
    await populate();
    const targets = await linkRecipients();
    await schedule();
    assert.ok(await claimRentPushes(at(), env));
    for (const [other, key] of Object.entries(LANE_FLAGS)) if (other !== lane) await flag(key, false);
    const before = await snapshot(), emailBefore = await emailDeliveries();
    const transport = createCapturedLineTransport({ mode: "accepted" });
    const result = await runLinePushes({ env: ready, transport, resolver: mapResolver(targets), origin, now: at() });
    assert.deepEqual(ran(result), (["legacyRent", "v3Rent", "repair", "dispatch", "handoff", "ownerPaymentReminder"] as const).map(name =>
      name === lane ? "ran" : "flag_off"), `B137_RUNNER_ONLY_ITS_KIND ${lane}`);
    const after = await snapshot();
    for (const [other, list] of Object.entries(laneTables)) if (other !== lane) for (const table of list)
      assert.equal(after[table], before[table], `B137_RUNNER_ONLY_ITS_KIND ${lane} leaves ${table}`);
    for (const table of fallbackTables) assert.equal(after[table], before[table], `B137_RUNNER_ONLY_ITS_KIND ${lane} no fallback ${table}`);
    assert.equal(await emailDeliveries(), emailBefore, `B137_RUNNER_ONLY_ITS_KIND ${lane} no Email delivery`);
    // Every send carries a claim id of this lane's own queue as its retry key.
    const ownClaims = new Set((await db.query(lane === "legacyRent"
      ? "SELECT claim_id::text id FROM app.b037_rent_push_claims WHERE org_id=$1"
      : lane === "repair" ? "SELECT claim_id::text id FROM app.b038_repair_pushes WHERE org_id=$1"
        : "SELECT claim_id::text id FROM app.b039_dispatch_events WHERE org_id=$1", [ORG_ID])).rows.map(r => r.id));
    const sends = transport.calls.filter(c => c.method === "push");
    assert.ok(sends.every(c => c.method === "push" && ownClaims.has(c.request.headers["X-Line-Retry-Key"])), `B137_RUNNER_ONLY_ITS_KIND ${lane} own claims only`);
    assert.equal(result.sent, sends.length);
    if (lane === "dispatch") {
      // The vendor is not bound in this fixture: skipped, never a fallback.
      assert.equal(sends.length, 0);
      assert.ok(result.noRecipient > 0, "B137_RUNNER_ONLY_ITS_KIND dispatch without recipient is skipped");
      assert.ok((await db.query("SELECT 1 FROM app.b039_dispatch_events WHERE org_id=$1 AND status='pending'", [ORG_ID])).rowCount);
    } else {
      assert.ok(sends.length > 0, `B137_RUNNER_ONLY_ITS_KIND ${lane} sends through the transport`);
      for (const c of sends) if (c.method === "push") assert.ok([...targets.values()].some(t => t.to === c.request.to));
    }
  });
}

test("B137_RUNNER_MISSING_RECIPIENT: bound but unresolvable recipients are skipped with no reservation, LINE call or Email", async () => {
  await populate();
  await linkRecipients();
  await schedule();
  assert.ok(await claimRentPushes(at(), env));
  const pending = await openClaims(at());
  assert.ok(pending.length > 0);
  const queued = (await db.query("SELECT notification_id FROM app.b038_repair_pushes WHERE org_id=$1 AND state='queued' ORDER BY 1", [ORG_ID])).rows;
  // The default resolver has no LINE_RECIPIENT_ENCRYPTION_KEY here; the explicit null resolver is the same case.
  for (const resolver of [undefined, noRecipientResolver]) {
    const before = await snapshot(), emailBefore = await emailDeliveries();
    const transport = createCapturedLineTransport({ mode: "accepted" });
    const result = await runLinePushes({ env: ready, transport: resolver ? transport : undefined, resolver, origin, now: at() });
    assert.deepEqual(ran(result), ["ran", "flag_off", "ran", "ran", "flag_off", "flag_off"]);
    assert.equal(result.sent, 0);
    assert.ok(result.noRecipient > 0, "B137_RUNNER_MISSING_RECIPIENT counted as skipped");
    assert.equal(transport.calls.length, 0, "B137_RUNNER_MISSING_RECIPIENT zero sends");
    const after = await snapshot();
    for (const table of [...fallbackTables, "app.b033_push_reservations", "public.line_push_usage"])
      assert.equal(after[table], before[table], `B137_RUNNER_MISSING_RECIPIENT no fallback or reservation: ${table}`);
    assert.equal(await emailDeliveries(), emailBefore, "B137_RUNNER_MISSING_RECIPIENT no Email delivery");
    assert.deepEqual((await openClaims(at())).map(r => r.claim_id).sort(), pending.map(r => r.claim_id).sort(), "rent claims stay open");
    // Repair rows close as a plain state write: a requeue would age into b038_repair_claim's 5-minute SLA Email.
    assert.deepEqual((await db.query(`SELECT notification_id FROM app.b038_repair_pushes WHERE org_id=$1 AND state='done'
      AND reason='skipped_no_recipient' ORDER BY 1`, [ORG_ID])).rows, queued, "B137_RUNNER_MISSING_RECIPIENT repair rows closed without Email");
  }
  // The closed rows are not re-claimed: a later run past the B-038 SLA writes no Email or fallback for them.
  // (A requeue instead would reach b038_repair_claim's SLA close, which queues Email; see the red run in the commit.)
  await db.query("UPDATE app.b038_repair_pushes SET created_at=created_at-interval '10 minutes' WHERE org_id=$1", [ORG_ID]);
  const before = await snapshot(), emailBefore = await emailDeliveries();
  await runLinePushes({ env: ready, transport: createCapturedLineTransport({ mode: "accepted" }), resolver: noRecipientResolver, origin, now: at() });
  for (const table of fallbackTables) assert.equal((await snapshot())[table], before[table], `B137_RUNNER_MISSING_RECIPIENT past SLA: ${table}`);
  assert.equal(await emailDeliveries(), emailBefore, "B137_RUNNER_MISSING_RECIPIENT past SLA no Email delivery");
  assert.equal(fetchCalls, 0, "B137_RUNNER_MISSING_RECIPIENT zero HTTP");
});

test("B137_RUNNER_UNBOUND_TENANT: a rent claim whose tenant has no LINE binding stays open with no LINE fallback or Email", async () => {
  await db.query("DELETE FROM line_account_links WHERE contact_id=$1", [rent.contact]);
  await schedule();
  assert.ok(await claimRentPushes(at(), env));
  const pending = await openClaims(at());
  assert.ok(pending.length > 0);
  for (const key of ["line_repair_push", "line_dispatch_push"]) await flag(key, false);
  const before = await snapshot(), emailBefore = await emailDeliveries();
  const transport = createCapturedLineTransport({ mode: "accepted" });
  const result = await runLinePushes({ env: ready, transport, resolver: async () => ({ to: "U" + "0".repeat(32), identityPepper: "x" }), origin, now: at() });
  assert.equal(transport.calls.length, 0);
  assert.ok(result.noRecipient > 0, "B137_RUNNER_UNBOUND_TENANT counted as skipped");
  const after = await snapshot();
  for (const table of [...fallbackTables, "public.deliveries", "app.b033_push_reservations"])
    assert.equal(after[table], before[table], `B137_RUNNER_UNBOUND_TENANT no fallback: ${table}`);
  assert.equal(await emailDeliveries(), emailBefore);
  assert.deepEqual((await openClaims(at())).map(r => r.claim_id).sort(), pending.map(r => r.claim_id).sort(), "B137_RUNNER_UNBOUND_TENANT claim stays open");
});

test("B137_CONTACT_ALLOWLIST_REQUIRED: unset, empty or malformed allowed_contact_ids refuses the run; only listed contacts are sent", async () => {
  const targets = new Map([[rent.contact, await link()]]);
  await schedule();
  assert.ok(await claimRentPushes(at(), env));
  for (const value of [undefined, [], "all", { [rent.contact]: true }, [rent.contact, "not-a-uuid"], [123], [null], null]) {
    await allowContacts(value);
    const transport = createCapturedLineTransport({ mode: "accepted" });
    const before = await snapshot();
    const result = await runLinePushes({ env: ready, transport, resolver: mapResolver(targets), origin, now: at() });
    assert.deepEqual(ran(result), Array(6).fill("allowlist_required"), `B137_CONTACT_ALLOWLIST_REQUIRED refuses ${JSON.stringify(value)}`);
    assert.equal(transport.calls.length, 0, `B137_CONTACT_ALLOWLIST_REQUIRED zero sends ${JSON.stringify(value)}`);
    assert.deepEqual(await snapshot(), before, `B137_CONTACT_ALLOWLIST_REQUIRED zero writes ${JSON.stringify(value)}`);
  }
  // A valid list without this contact: the run proceeds and the contact is skipped as no recipient.
  await allowContacts([randomUUID()]);
  let transport = createCapturedLineTransport({ mode: "accepted" });
  const before = await snapshot();
  let result = await runLinePushes({ env: ready, transport, resolver: mapResolver(targets), origin, now: at() });
  assert.equal(transport.calls.length, 0, "B137_CONTACT_ALLOWLIST_REQUIRED unlisted contact not sent");
  assert.ok(result.noRecipient > 0);
  for (const table of [...fallbackTables, "app.b033_push_reservations"]) assert.equal((await snapshot())[table], before[table], table);
  await allowContacts([rent.contact.toUpperCase()]);
  transport = createCapturedLineTransport({ mode: "accepted" });
  result = await runLinePushes({ env: ready, transport, resolver: mapResolver(targets), origin, now: at() });
  assert.equal(transport.calls.length, 1, "B137_CONTACT_ALLOWLIST_REQUIRED listed contact is sent");
  assert.equal(result.sent, 1);
  assert.equal(transport.calls[0].method === "push" && transport.calls[0].request.to, targets.get(rent.contact)!.to);
  assert.equal(fetchCalls, 0);
});

test("B137_B038_SKIPPED_NO_RECIPIENT: a repair row without a recipient closes as skipped_no_recipient with no Email or fallback", async () => {
  await populate();
  for (const key of ["line_rent_push", "line_dispatch_push"]) await flag(key, false);
  const queued = (await db.query("SELECT notification_id FROM app.b038_repair_pushes WHERE org_id=$1 AND state='queued' ORDER BY 1", [ORG_ID])).rows;
  assert.ok(queued.length > 0);
  const before = await snapshot(), emailBefore = await emailDeliveries();
  const transport = createCapturedLineTransport({ mode: "accepted" });
  const result = await runLinePushes({ env: ready, transport, resolver: noRecipientResolver, origin, now: at() });
  assert.deepEqual(ran(result), ["flag_off", "flag_off", "ran", "flag_off", "flag_off", "flag_off"]);
  assert.equal(transport.calls.length, 0);
  assert.equal(result.noRecipient, queued.length);
  const repairRun = result.runners.find(r => r.runner === "repair");
  assert.ok(repairRun && "outcomes" in repairRun);
  assert.deepEqual(repairRun.outcomes, { skipped_no_recipient: queued.length }, "B137_B038_SKIPPED_NO_RECIPIENT app status is skipped_no_recipient for every row");
  const rows = (await db.query("SELECT notification_id,state,outcome,reason FROM app.b038_repair_pushes WHERE org_id=$1 AND notification_id=ANY($2::uuid[]) ORDER BY 1",
    [ORG_ID, queued.map(r => r.notification_id)])).rows;
  // The only closer without SQL changes is b038_repair_complete (accepted|fallback|requeue); the reason carries the truth.
  assert.ok(rows.every(r => r.state === "done" && r.reason === "skipped_no_recipient"), "B137_B038_SKIPPED_NO_RECIPIENT closed with reason");
  const after = await snapshot();
  for (const table of [...fallbackTables, "public.deliveries", "app.b033_push_reservations"])
    assert.equal(after[table], before[table], `B137_B038_SKIPPED_NO_RECIPIENT no Email/fallback: ${table}`);
  assert.equal(await emailDeliveries(), emailBefore);
});

test("B137_STAGING_B038_OFF: with line_repair_push off, B-037 and B-039 run and B-038 is untouched", async () => {
  await populate();
  const targets = await linkRecipients();
  const vendor = await linkVendor(targets);
  await schedule();
  assert.ok(await claimRentPushes(at(), env));
  await flag("line_repair_push", false);
  const before = await snapshot();
  const transport = createCapturedLineTransport({ mode: "accepted" });
  const result = await runLinePushes({ env: ready, transport, resolver: mapResolver(targets), origin, now: at() });
  assert.deepEqual(ran(result), ["ran", "flag_off", "flag_off", "ran", "flag_off", "flag_off"], "B137_STAGING_B038_OFF lanes");
  const after = await snapshot();
  for (const table of laneTables.repair) assert.equal(after[table], before[table], `B137_STAGING_B038_OFF leaves ${table}`);
  for (const table of fallbackTables) assert.equal(after[table], before[table], `B137_STAGING_B038_OFF no fallback ${table}`);
  assert.ok(result.sent > 0, "B137_STAGING_B038_OFF rent sends");
  const claims = async (sql: string) => new Set((await db.query(sql, [ORG_ID])).rows.map(r => r.id));
  const rentClaims = await claims("SELECT claim_id::text id FROM app.b037_rent_push_claims WHERE org_id=$1");
  const dispatchClaims = await claims("SELECT claim_id::text id FROM app.b039_dispatch_events WHERE org_id=$1");
  const key = (c: (typeof transport.calls)[number]) => c.method === "push" ? c.request.headers["X-Line-Retry-Key"] : "";
  assert.ok(transport.calls.every(c => rentClaims.has(key(c)) || dispatchClaims.has(key(c))), "B137_STAGING_B038_OFF only rent and dispatch claims");
  const dispatchSends = transport.calls.filter(c => dispatchClaims.has(key(c)));
  assert.ok(dispatchSends.length > 0, "B137_STAGING_B038_OFF B-039 sends");
  assert.ok(dispatchSends.every(c => c.method === "push" && c.request.to === vendor.to), "B137_STAGING_B038_OFF to the bound vendor");
  assert.ok(transport.calls.some(c => rentClaims.has(key(c))), "B137_STAGING_B038_OFF B-037 sends");
});

test("B137_LANE_ALLOWLIST_DENIED: bound repair and dispatch recipients outside allowed_contact_ids get nothing and no fallback", async () => {
  await populate();
  const targets = await linkRecipients();
  await linkVendor(targets);
  await flag("line_rent_push", false);
  await allowContacts([randomUUID()]);
  const before = await snapshot(), emailBefore = await emailDeliveries(), transport = createCapturedLineTransport({ mode: "accepted" });
  const result = await runLinePushes({ env: ready, transport, resolver: mapResolver(targets), origin, now: at() });
  assert.deepEqual(ran(result), ["flag_off", "flag_off", "ran", "ran", "flag_off", "flag_off"]);
  assert.equal(transport.calls.length, 0, "B137_LANE_ALLOWLIST_DENIED zero sends");
  for (const runner of ["repair", "dispatch"]) {
    const lane = result.runners.find(r => r.runner === runner);
    assert.ok(lane && "noRecipient" in lane && lane.noRecipient > 0 && lane.sent === 0, `B137_LANE_ALLOWLIST_DENIED ${runner} skipped`);
  }
  const after = await snapshot();
  for (const table of [...fallbackTables, "app.b033_push_reservations", "public.line_push_usage"])
    assert.equal(after[table], before[table], `B137_LANE_ALLOWLIST_DENIED no fallback: ${table}`);
  assert.equal(await emailDeliveries(), emailBefore);
});

test("B137_GATES_BEFORE_ALLOWLIST: platform off and guard not ready refuse before the allowlist is read", async () => {
  await allowContacts(undefined);
  const transport = createCapturedLineTransport({ mode: "accepted" });
  for (const [label, e, reason] of [["platform", { ...ready, LINE_PLATFORM_ENABLED: "false" }, "platform_off"],
    ["guard", env, "guard_not_ready"]] as const) {
    const result = await runLinePushes({ env: e, transport, resolver: noRecipientResolver, origin, now: at() });
    assert.ok(result.runners.every(r => "skipped" in r && r.skipped === reason), `B137_GATES_BEFORE_ALLOWLIST ${label}`);
  }
  assert.equal(transport.calls.length, 0);
});

// ---- B-137 P0.1: B-120 「確認收款」 (payment_confirmed) handoff, LINE only. ----
/** Staff confirms a tenant-reported payment (the same path as 代屋主確認收款): B-120 admits payment_confirmed for the payer. */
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

test("B137_P01_HANDOFF_OWNER_SENDS: the 「確認收款」 result reaches the bound, allowlisted payer once; the handover row is untouched", async () => {
  const target = await link();
  await v3Org(); await handover(); await confirmedPayment();
  const otherBefore = await handoffRows("handover_published");
  assert.ok(otherBefore.length > 0 && otherBefore.every(r => r.status === "pending"));
  const before = await snapshot(), emailBefore = await emailDeliveries(), transport = createCapturedLineTransport({ mode: "accepted" });
  const result = await runLinePushes({ env: v3Env, transport, resolver: mapResolver(new Map([[rent.contact, target]])), origin });
  assert.deepEqual(ran(result), ["flag_off", "flag_off", "flag_off", "flag_off", "ran", "flag_off"]);
  assert.equal(transport.calls.length, 1, "B137_P01_HANDOFF_OWNER_SENDS exactly one transport call");
  const call = transport.calls[0];
  assert.ok(call.method === "push" && call.request.to === target.to, "B137_P01_HANDOFF_OWNER_SENDS to the payer");
  assert.equal(result.sent, 1);
  assert.deepEqual((await handoffRows("payment_confirmed")).map(r => r.status), ["sent"]);
  assert.deepEqual(await handoffRows("handover_published"), otherBefore, "other B-120 events untouched");
  const after = await snapshot();
  for (const table of fallbackTables) assert.equal(after[table], before[table], `B137_P01_HANDOFF_OWNER_SENDS no Email: ${table}`);
  assert.equal(await emailDeliveries(), emailBefore, "B137_P01_HANDOFF_OWNER_SENDS no Email delivery (the LINE delivery row is expected)");
});

test("B137_P01_HANDOFF_NO_RECIPIENT_NO_EMAIL: an unbound or unlisted payer gets no LINE, no B-120 Email and no write at all", async () => {
  await v3Org(); await confirmedPayment();
  const cases = [["unbound", noRecipientResolver, async () => undefined],
    ["not allowlisted", null, async () => { await allowContacts([randomUUID()]); }]] as const;
  for (const [label, given, prepare] of cases) {
    // The unbound case runs first, before the payer has any LINE binding at all.
    const resolver = given ?? mapResolver(new Map([[rent.contact, await link()]]));
    await prepare();
    const rowsBefore = await handoffRows("payment_confirmed");
    assert.deepEqual(rowsBefore.map(r => r.status), ["pending"]);
    const before = await snapshot(), emailBefore = await emailDeliveries(), transport = createCapturedLineTransport({ mode: "accepted" });
    const result = await runLinePushes({ env: v3Env, transport, resolver, origin });
    assert.deepEqual(ran(result), ["flag_off", "flag_off", "flag_off", "flag_off", "ran", "flag_off"], label);
    assert.equal(transport.calls.length, 0, `B137_P01_HANDOFF_NO_RECIPIENT_NO_EMAIL zero sends (${label})`);
    assert.equal(result.noRecipient, 1, `B137_P01_HANDOFF_NO_RECIPIENT_NO_EMAIL counted as no recipient (${label})`);
    assert.deepEqual(await handoffRows("payment_confirmed"), rowsBefore, `B137_P01_HANDOFF_NO_RECIPIENT_NO_EMAIL delivery row unchanged (${label})`);
    assert.deepEqual(await snapshot(), before, `B137_P01_HANDOFF_NO_RECIPIENT_NO_EMAIL zero writes (${label})`);
    assert.equal(await emailDeliveries(), emailBefore);
  }
});

test("B137_P01_HANDOFF_PUSH_GATE: a 3.0 org with notification_delivery_v2 off never enters the handoff lane", async () => {
  const target = await link();
  await v3Org(); await confirmedPayment();
  await flag("notification_delivery_v2", false);
  const before = await snapshot(), transport = createCapturedLineTransport({ mode: "accepted" });
  const result = await runLinePushes({ env: v3Env, transport, resolver: mapResolver(new Map([[rent.contact, target]])), origin });
  assert.deepEqual(ran(result), ["flag_off", "flag_off", "flag_off", "flag_off", "flag_off", "flag_off"], "B137_P01_HANDOFF_PUSH_GATE lane off");
  assert.equal(transport.calls.length, 0);
  assert.deepEqual(await snapshot(), before, "B137_P01_HANDOFF_PUSH_GATE zero writes");
});

test("B137_P01_HANDOFF_SENT_REPLAY: if b120_sent never committed, the next run marks it sent without a second push", async () => {
  const target = await link();
  await v3Org(); await confirmedPayment();
  const resolver = mapResolver(new Map([[rent.contact, target]]));
  const first = createCapturedLineTransport({ mode: "accepted" });
  await runLinePushes({ env: v3Env, transport: first, resolver, origin });
  assert.equal(first.calls.length, 1);
  // Simulate b120_sent failing after the provider accepted.
  await db.query("UPDATE app.b120_handoff_deliveries SET status='pending' WHERE org_id=$1 AND claim_id=$2", [ORG_ID, (await handoffRows("payment_confirmed"))[0].claim_id]);
  const second = createCapturedLineTransport({ mode: "accepted" });
  const result = await runLinePushes({ env: v3Env, transport: second, resolver, origin });
  assert.equal(second.calls.length, 0, "B137_P01_HANDOFF_SENT_REPLAY no second push");
  assert.equal(result.sent, 1);
  assert.deepEqual((await handoffRows("payment_confirmed")).map(r => r.status), ["sent"], "B137_P01_HANDOFF_SENT_REPLAY marked sent");
});

test("B137_P01_HANDOFF_OTHER_EVENTS_UNTOUCHED: a sendable handover event is neither sent, withheld, emailed nor re-timed", async () => {
  const target = await link();
  await v3Org(); await handover();
  const otherBefore = await handoffRows("handover_published");
  assert.ok(otherBefore.length > 0);
  const before = await snapshot(), transport = createCapturedLineTransport({ mode: "accepted" });
  const result = await runLinePushes({ env: v3Env, transport, resolver: mapResolver(new Map([[rent.contact, target]])), origin });
  assert.deepEqual(ran(result), ["flag_off", "flag_off", "flag_off", "flag_off", "ran", "flag_off"]);
  assert.equal(transport.calls.length, 0, "B137_P01_HANDOFF_OTHER_EVENTS_UNTOUCHED zero sends");
  assert.deepEqual(await handoffRows("handover_published"), otherBefore, "B137_P01_HANDOFF_OTHER_EVENTS_UNTOUCHED delivery rows");
  assert.deepEqual(await snapshot(), before, "B137_P01_HANDOFF_OTHER_EVENTS_UNTOUCHED zero writes");
});


test("B137_CRON_ACTIVATION: OFF leaves due rows untouched; explicit ON processes one due rent item with capture only", async () => {
  const v3 = await v3Setup();
  const resolver = mapResolver(new Map([[rent.contact, v3.target]]));
  const transport = createCapturedLineTransport({ mode: "accepted" });
  const before = await snapshot();
  for (const activation of [undefined, "false", "TRUE"]) {
    const result = await runLinePushes({ env: { ...v3Env, B137_LINE_PUSH_ENABLED: activation }, transport, resolver, origin, now: at(-3) });
    assert.equal(result.claimed, 0);
    assert.equal(result.processed, 0);
    assert.equal(result.sent, 0);
    assert.equal(transport.calls.length, 0);
    assert.deepEqual(await snapshot(), before);
  }
  const result = await runLinePushes({ env: v3Env, transport, resolver, origin, now: at(-3) });
  assert.equal(result.sent, 1);
  assert.equal(transport.calls.length, 1);
  assert.equal(fetchCalls, 0);
});
