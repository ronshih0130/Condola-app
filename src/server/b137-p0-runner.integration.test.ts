// B-137 phase 0: disposable database only; no provider or Email adapter.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { resetAndSeed } from "./seed";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { svc } from "./db";
import { asApiRole } from "./esign/line-source-guard.test";
import { saveRepairRecord } from "./repairs";
import { dispatchVendor, approveVendorSharing, __setVendorLinkKillSwitchForTests } from "./vendor-repair";
import { insertTestAuthSession } from "./test-auth-session";
import type { Session } from "./types";
import { createCapturedLineTransport } from "./line/transport";
import { dispatchLinePush } from "./line/quota";
import { SHARED_FIRST_RELEASE_LINE_EVENTS } from "./line/first-release-events";
import { claimRentPushes, dispatchRentPush } from "./line/rent-pushes";
import { confirmPayment } from "./domain";
import { noRecipientResolver, runLinePushes, type LinePushRun } from "./line/push-runner";
import type { LineRecipientResolver } from "./line/rent-pushes";
import { P01_HANDOFF_KINDS, runHandoffPushes as olderHandoffPushes } from "./line/test-older-handoff-pushes";
import { it, link as connect, people, pepper, rows as endOf, shown, switches, useDatabase, workerSwitchesOn } from "./test-line-now";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
// Guard NOT ready: no explicit LINE_PUSH_MONTHLY_LIMIT (the implicit 180 default does not count).
const env = { B137_LINE_PUSH_ENABLED: "true", LINE_PLATFORM_ENABLED: "true", LINE_PUSH_QUOTA_GUARD: "true", LINE_LIVE_TRANSPORT: "true" };
const ready = { ...switches, ...env, LINE_PUSH_MONTHLY_LIMIT: "50" };
// Spec-Change: PLT-55 / G4: a payment result goes out right after the save, by line-now.ts, and stays open only for a person who is
// connected and listed at the save, with the Worker's switches on. LINE isn't asked about handover records yet: they end with
// the save. Nobody gets an Email for either. The operator's functions still serve the older app after a way back, so the
// attempts they settle are made by that app's worker (test-older-handoff-pushes.ts).
workerSwitchesOn();
const origin = "https://example.invalid";
const flags = ["line_platform", "line_push", "notification_delivery_v2", "line_rent_push",
  "rent_reminders_v2", "payment_results_v2", "line_repair_push", "line_dispatch_push",
  "line_tenant_portal", "line_owner_portal", "line_vendor_portal", "notification_center_v2",
  "handoff_notifications_v3", "handover_records", "repair_approvals"];
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
let channel: string, rent: { contact: string; user: string; invoice: string; due: string };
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
  const { rows: [listed] } = await db.query("SELECT value->'allowed_contact_ids' ids FROM platform_settings WHERE key='line_push'");
  await db.query("DELETE FROM line_account_links WHERE contact_id=$1", [contact]);
  await connect(contact, user, persona);
  await allowContacts([...listed.ids, contact]);
  return { to: people.get(contact)!, identityPepper: pepper };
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
  return { staff, ticket };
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
  await useDatabase(db);
  channel = it.channel;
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
async function v3Setup(lineOnly = false) {
  const target = await link();
  await v3Org();
  if (lineOnly) await db.query("UPDATE public.contacts SET email=NULL WHERE org_id=$1 AND id=$2", [ORG_ID, rent.contact]);
  const event = await schedule(-3);
  const pending = async () => (await db.query("SELECT * FROM app.b136_pending_line($1,$2,100)", [ORG_ID,at(-3).toISOString()])).rows;
  const admissions = await pending();
  assert.ok(admissions.length > 0);
  await handover();
  const handoffs = () => handoffRows("handover_published");
  const endedHandoffs = await handoffs();
  assert.ok(endedHandoffs.length > 0);
  assert.ok((await db.query("SELECT id FROM app.b136_rent_admissions WHERE event_id=$1 AND line_planned", [event])).rowCount);
  return { target, event, pending, admissions, handoffs, endedHandoffs };
}
const v3Env = { ...ready, BRAND_V2: "true" };
const v3Tables = ["public.email_log", "app.b028_recipient_claims", "app.b028_delivery_attempts", "app.b028_delivery_attempt_events",
  "app.b033_push_fallbacks", "app.b120_handoff_events", "app.b120_handoff_recipients", "app.b120_handoff_deliveries"];

test("B137_RUNNER_V3_UNTOUCHED: on a 3.0 org only v3 rent runs; without a recipient nothing is sent and handoff and Email are untouched", async () => {
  const v3 = await v3Setup();
  const before = await snapshot(), emailBefore = await emailDeliveries(), transport = createCapturedLineTransport({ mode: "accepted" });
  const result = await runLinePushes({ env: v3Env, transport, resolver: noRecipientResolver, origin, now: at(-3) });
  // B-120 owns 3.0 orgs: the legacy lane gates are off. The handover row has ended, so nothing is due there.
  assert.deepEqual(ran(result), ["flag_off", "ran", "flag_off", "flag_off", "flag_off", "flag_off"]);
  assert.equal(transport.calls.length, 0);
  assert.ok(result.noRecipient > 0);
  const after = await snapshot();
  for (const table of [...v3Tables, "app.b033_push_reservations", "public.deliveries"]) assert.equal(after[table], before[table], table);
  assert.equal(await emailDeliveries(), emailBefore);
  assert.deepEqual((await v3.pending()).map(r => r.admission_id), v3.admissions.map(r => r.admission_id), "admission stays pending");
  assert.deepEqual(await v3.handoffs(), v3.endedHandoffs);
});

test("B137_P01_V3_RENT_SENDS: a 3.0 org with flags on and an allowlisted bound tenant makes exactly one rent push", async () => {
  const v3 = await v3Setup();
  const before = await snapshot(), transport = createCapturedLineTransport({ mode: "accepted" });
  const result = await runLinePushes({ env: v3Env, transport, resolver: mapResolver(new Map([[rent.contact, v3.target]])), origin, now: at(-3) });
  assert.deepEqual(ran(result), ["flag_off", "ran", "flag_off", "flag_off", "flag_off", "flag_off"]);
  assert.equal(transport.calls.length, 1, "B137_P01_V3_RENT_SENDS exactly one transport call");
  const call = transport.calls[0];
  assert.ok(call.method === "push" && call.request.to === v3.target.to, "B137_P01_V3_RENT_SENDS to the bound tenant");
  const claim = (await db.query("SELECT claim_id::text id FROM app.b037_rent_push_claims WHERE org_id=$1 AND event_id=$2", [ORG_ID, v3.event])).rows;
  assert.ok(call.method === "push" && claim.some(r => r.id === call.request.headers["X-Line-Retry-Key"]), "B137_P01_V3_RENT_SENDS this event's claim");
  assert.equal(result.sent, 1);
  const after = await snapshot();
  for (const table of v3Tables) assert.equal(after[table], before[table], `B137_P01_V3_RENT_SENDS no Email/handoff: ${table}`);
  assert.deepEqual(await v3.handoffs(), v3.endedHandoffs);
});

test("B137_P01_V3_RENT_NOT_ALLOWLISTED: a bound tenant outside allowed_contact_ids gets nothing and no fallback", async () => {
  const v3 = await v3Setup();
  await allowContacts([randomUUID()]);
  const before = await snapshot(), emailBefore = await emailDeliveries(), transport = createCapturedLineTransport({ mode: "accepted" });
  const result = await runLinePushes({ env: v3Env, transport, resolver: mapResolver(new Map([[rent.contact, v3.target]])), origin, now: at(-3) });
  assert.deepEqual(ran(result), ["flag_off", "ran", "flag_off", "flag_off", "flag_off", "flag_off"]);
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
    // Spec-Change: LINE never sends the repair progress (`ticket_status`) any more; its Email row is queued instead.
    for (const table of fallbackTables) if (lane !== "repair" || !["app.b028_delivery_attempts", "app.b028_delivery_attempt_events", "app.b033_push_fallbacks"].includes(table))
      assert.equal(after[table], before[table], `B137_RUNNER_ONLY_ITS_KIND ${lane} no fallback ${table}`);
    assert.equal(await emailDeliveries(), emailBefore + (lane === "repair" ? 1 : 0), `B137_RUNNER_ONLY_ITS_KIND ${lane} Email delivery rows`);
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
    } else if (lane === "repair") {
      assert.equal(sends.length, 0, "B137_RUNNER_ONLY_ITS_KIND repair: nothing by LINE");
      assert.deepEqual((await db.query(`SELECT d.source_kind,d.channel,d.status,n.payload->>'kind' AS kind,f.reason,
          (SELECT array_agg(x.channel||' '||x.status ORDER BY x.channel::text) FROM deliveries x WHERE x.notification_id=n.id) AS history
        FROM app.b028_delivery_attempts d
        JOIN notifications n ON n.id=d.source_id LEFT JOIN app.b033_push_fallbacks f ON f.notification_id=n.id WHERE d.org_id=$1`, [ORG_ID])).rows, [{ source_kind: "line_notification", channel: "email", status: "queued", kind: "ticket_status", reason: "line_unavailable", history: ["email queued", "line skipped"] }]);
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
    const result = await runLinePushes({ env: { ...ready, LINE_RECIPIENT_ENCRYPTION_KEY: undefined }, transport: resolver ? transport : undefined, resolver, origin, now: at() });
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
async function confirmedPayment(amount = 1000, daysAgo = 0) {
  await flag("notification_events_v2");
  const inv = (await db.query("SELECT lease_id::text lease, property_id::text property FROM invoices WHERE id=$1", [rent.invoice])).rows[0];
  const payment = (await db.query(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by)
    VALUES($1,$2,$3,$4,'TWD',$6,current_date-$7::int,'bank_transfer','submitted','tenant_portal',$5) RETURNING id::text`, [ORG_ID,inv.property,inv.lease,rent.contact,rent.user,amount,daysAgo])).rows[0].id as string;
  const manager: Session = { userId: USERS.manager, sessionId: await insertTestAuthSession(db, USERS.manager),
    email: "synthetic@example.invalid", name: "Local", kind: "staff", role: "manager",
    orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
  const previous = process.env.BRAND_V2;
  try { process.env.BRAND_V2 = "true"; await confirmPayment(manager, payment, { recordedShown: await shown(payment, db) }); }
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
  assert.ok(otherBefore.length > 0 && otherBefore.every(r => r.status === "withheld" && r.reason === "line_not_sent"));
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

test("B137_P01_HANDOFF_NO_RECIPIENT_NO_EMAIL: an unbound or unlisted payer gets no LINE and no Email, and the run writes nothing", async () => {
  await v3Org();
  for (const [label, prepare] of [["unbound", () => db.query("DELETE FROM line_account_links WHERE contact_id=$1", [rent.contact])],
    ["not allowlisted", async () => { await link(); await allowContacts([randomUUID()]); }]] as const) {
    await prepare();
    const payment = await confirmedPayment();
    assert.deepEqual(await endOf({ source: payment }), ["payment_confirmed:withheld/line_not_sent"], label);
    const before = await snapshot(), emailBefore = await emailDeliveries(), transport = createCapturedLineTransport({ mode: "accepted" });
    let resolutions = 0;
    const result = await runLinePushes({ env: v3Env, transport, resolver: async () => { resolutions++; return null; }, origin });
    assert.deepEqual(ran(result), ["flag_off", "flag_off", "flag_off", "flag_off", "flag_off", "flag_off"], label);
    assert.equal(resolutions + transport.calls.length, 0, `B137_P01_HANDOFF_NO_RECIPIENT_NO_EMAIL zero sends (${label})`);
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
  // Spec-Change: PLT-55 / G4: LINE's yes is on record, so the run only writes the end down. It counts no message as sent.
  assert.equal(result.sent, 0);
  assert.deepEqual((await handoffRows("payment_confirmed")).map(r => r.status), ["sent"], "B137_P01_HANDOFF_SENT_REPLAY marked sent");
});

test("B137_P01_HANDOFF_OTHER_EVENTS_UNTOUCHED: a handover event is neither sent, withheld, emailed nor re-timed", async () => {
  const target = await link();
  await v3Org(); await handover();
  const otherBefore = await handoffRows("handover_published");
  assert.ok(otherBefore.length > 0);
  const before = await snapshot(), transport = createCapturedLineTransport({ mode: "accepted" });
  const result = await runLinePushes({ env: v3Env, transport, resolver: mapResolver(new Map([[rent.contact, target]])), origin });
  assert.deepEqual(ran(result), ["flag_off", "flag_off", "flag_off", "flag_off", "flag_off", "flag_off"]);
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

// Gate b r5. Use this suite's real producer, dispatcher and capture transport.
// Only advance the clocks on already-created records in the disposable clone.
type Operation = "line_drain_v3_rent" | "line_drain_handoff" | "line_settle_uncertain";
type Plan = { item_kind: string; item_ref: string; plan_digest: string; result: string; code: string; total: number; audit_id: string };
const settle: Operation = "line_settle_uncertain";
const drain: Operation = "line_drain_handoff";
const drainRent: Operation = "line_drain_v3_rent";
const hasDrain = async () => (await db.query("SELECT to_regprocedure('app.line_settle_uncertain(uuid,uuid,timestamptz,text[],boolean,text)') IS NOT NULL ok")).rows[0].ok;

async function quietGate() {
  // updated_at is reset on UPDATE. Seed an aged closed setting via INSERT.
  await db.query("UPDATE public.platform_settings SET key='fixture-'||gen_random_uuid() WHERE key IN ('line_push','owner_payment_reminders')");
  await db.query(`INSERT INTO public.platform_settings(key,value,updated_at)
    VALUES('line_push','{"enabled":false,"allowed_org_ids":[]}',now()-interval '10 minutes'),
          ('owner_payment_reminders','{"enabled":false}',now()-interval '10 minutes')`);
  await db.query("UPDATE public.notifications SET created_at=now()-interval '20 minutes' WHERE org_id=$1", [ORG_ID]);
  await db.query("UPDATE app.b120_handoff_deliveries SET attempted_at=now()-interval '18 minutes' WHERE org_id=$1 AND attempted_at IS NOT NULL", [ORG_ID]);
  await db.query(`UPDATE app.b037_rent_push_claims SET created_at=now()-interval '20 minutes',updated_at=now()-interval '18 minutes',
    attempted_at=CASE WHEN attempted_at IS NOT NULL THEN now()-interval '18 minutes' END WHERE org_id=$1`, [ORG_ID]);
  await db.query(`UPDATE app.b033_push_reservations SET created_at=now()-interval '19 minutes',started_at=now()-interval '18 minutes',
    completed_at=CASE WHEN completed_at IS NOT NULL THEN now()-interval '17 minutes' END,
    notification_deadline=now()-interval '15 minutes' WHERE org_id=$1`, [ORG_ID]);
  await db.query("UPDATE public.deliveries SET queued_at=now()-interval '18 minutes' WHERE org_id=$1", [ORG_ID]);
  await db.query("UPDATE app.b033_push_fallbacks SET created_at=now()-interval '17 minutes' WHERE org_id=$1", [ORG_ID]);
  return (await db.query("SELECT now()-interval '7 minutes' q")).rows[0].q as Date;
}

const ourGate = (on: boolean) => db.query("UPDATE platform_settings SET value=$1::jsonb WHERE key='line_push'",
  [JSON.stringify({ enabled: on, allowed_org_ids: [ORG_ID] })]);

async function verifyRun(client: Client, run: string) {
  await client.query("SET LOCAL statement_timeout='30s'");
  await client.query("SELECT set_config('app.line_drain_verified_run',$1,true)", [run]);
}

async function maintenance(op: Operation, run: string, quiet: Date, plan?: Plan, refs?: string[], org: string = ORG_ID) {
  return svc(null, async c => {
    await c.query("SELECT set_config('app.active_org_id',$1,true)", [org]);
    if (plan) await verifyRun(c, run);
    return (await c.query<Plan>(`SELECT * FROM app.${op}($1,$2,$3,$4,$5,$6)`,
      [org, run, quiet, plan ? [plan.item_ref] : refs ?? null, !plan, plan?.plan_digest ?? null])).rows;
  });
}
async function census(quiet: Date, org: string = ORG_ID) {
  await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    await asApiRole(db, "service_role");
    await db.query("SELECT set_config('app.active_org_id',$1,true)", [org]);
    return (await db.query("SELECT app.line_pending_readout($1,$2) AS report", [org, quiet])).rows[0].report;
  } finally { await db.query("ROLLBACK"); }
}
async function unaffected() {
  const data: string[] = [];
  for (const name of ["public.line_push_usage", "app.b033_org_push_budgets", "app.b033_push_fallbacks", "app.b033_quota_alerts",
    "app.owner_payment_reminders","app.b120_handoff_preferences","app.b136_rent_event_owners",
    "app.b028_delivery_attempts", "app.b028_delivery_attempt_events", "app.b028_recipient_claims", "public.email_log",
    "app.b028_center_events", "app.b028_center_recipients", "app.b136_rent_admissions", "app.b120_handoff_recipients",
    "app.b120_handoff_events", "app.b120_line_cursors", "public.platform_settings", "public.organizations", "public.payments",
    "public.deliveries WHERE channel='email'"]) {
    data.push((await db.query(`SELECT md5(coalesce(string_agg(t::text,'|' ORDER BY t::text),'')) fp FROM (SELECT * FROM ${name}) t`)).rows[0].fp);
  }
  return data;
}
async function proveApply(op: Operation, quiet: Date, expected: string[],
  { corrected, lane = op === drainRent || expected.includes("b037_rent_push_claims") ? "v3Rent" : "handoff" }:
    { corrected?: "suppressed" | "withheld"; lane?: "v3Rent" | "handoff" } = {}) {
  const run = randomUUID(), before = await unaffected(), original = await snapshot();
  const plans = await maintenance(op, run, quiet);
  assert.deepEqual(plans.map(p => p.result), [op === settle ? "would_settle" : "would_drain"]);
  const [plan] = plans;
  assert.match(plan.item_ref, /^sha256\/[a-f0-9]{64}$/);
  assert.match(plan.plan_digest, /^[a-f0-9]{64}$/);
  assert.deepEqual(await snapshot(), original);
  assert.equal(plan.item_kind, lane);
  const owner = lane === "v3Rent" ? "b037_rent_push_claims" : "b120_handoff_deliveries";
  const ref = (table: string, id: string) => "sha256/" + createHash("sha256").update(ORG_ID + "/" + table + "/" + id).digest("hex");
  const evidence = (await db.query(`SELECT d.claim_id,d.notification_id,r.id reservation_id,r.status reservation,
      r.has_unknown,x.id delivery_id
    FROM app.${owner} d LEFT JOIN app.b033_push_reservations r USING(org_id,claim_id)
    LEFT JOIN public.deliveries x ON x.org_id=d.org_id AND x.b033_claim_id=d.claim_id AND x.channel='line'
    WHERE d.org_id=$1`,[ORG_ID])).rows.find(row=>ref("app."+owner,row.claim_id)===plan.item_ref);
  assert.ok(evidence);
  const sent = evidence.reservation === "settled";
  const expectedRows: Record<string, [string, string, string, string[]]> = {
    [owner]: [plan.item_ref, corrected ?? (lane === "handoff" ? "pending" : "claimed"), sent ? "sent" : "suppressed",
      [...(lane === "handoff" ? ["status","attempted_at"] : ["state","updated_at"]), ...(!sent || corrected ? ["reason"] : [])]],
    notifications: [ref("public.notifications",evidence.notification_id),"queued","cancelled",["status"]],
    deliveries: [ref("public.deliveries",evidence.delivery_id),"queued","failed",["status","error"]],
    b033_push_reservations: [ref("app.b033_push_reservations",evidence.reservation_id),evidence.reservation,"expired",
      ["status","completed_at",...(!evidence.has_unknown ? ["has_unknown"] : []),...(evidence.reservation==="dispatching" ? ["owner_token"] : [])]],
  };
  const [result] = await maintenance(op, run, quiet, plan);
  assert.equal(result.result, op === settle ? "settled" : "drained");
  const audits = (await db.query(`SELECT id,table_name,row_id,actor_role,actor_user_id,event_type,reason,action,old_row,new_row,changed_cols
    FROM public.audit_log WHERE org_id=$1 AND request_id=$2`, [ORG_ID,run])).rows;
  assert.deepEqual(audits.map(a => a.table_name).sort(), expected.sort());
  assert.ok(audits.some(a => a.id === result.audit_id));
  for (const a of audits) {
    assert.equal(a.actor_role, "service_role");
    assert.equal(a.actor_user_id, null);
    assert.equal(a.action, "update");
    assert.equal(a.event_type, op === settle ? "line_pending_settled" : "line_pending_drained");
    assert.equal(a.reason, op === settle ? "operator_settle" : "operator_drain");
    const [row,from,to,columns]=expectedRows[a.table_name];
    assert.equal(a.row_id,row);
    assert.deepEqual(a.old_row,{lane,status:from});
    assert.deepEqual(a.new_row,{lane,status:to});
    assert.deepEqual(a.changed_cols.sort(),columns.sort());
  }
  const after = await snapshot();
  for (const id of [run,randomUUID()]) assert.equal((await maintenance(op,id,quiet,plan))[0].result,"already_terminal");
  assert.deepEqual(await snapshot(), after);
  assert.deepEqual(await unaffected(), before);
  assert.equal(fetchCalls, 0);
}

/** The operator's functions stay for the messages that keep their older way: an Email could be filed for them, and an operator settles
 * what LINE left open. Here a payment result stands for one of them, so everything in `work` treats it like that. */
async function olderWay<T>(work: () => Promise<T>): Promise<T> {
  const now = (await db.query("SELECT pg_get_functiondef('app.line_now_kind(text)'::regprocedure) f")).rows[0].f;
  await db.query(`CREATE OR REPLACE FUNCTION app.line_now_kind(p_kind text) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE SET search_path=pg_catalog,pg_temp AS $$ SELECT 'inform' $$`);
  try { return await work(); } finally { await db.query(now); }
}
// Spec-Change: PLT-55 / G4: these tests are about that older way. What they expect stays as it was.
const olderTest = (name: string, work: () => Promise<void>) => test(name, () => olderWay(work));
async function capturedHandoff(mode: "accepted" | "failed" | "timeout", noAddress = false) {
  const target = await link();
  await v3Org(); await confirmedPayment();
  if (noAddress) await db.query("UPDATE public.contacts SET email=NULL WHERE id=$1", [rent.contact]);
  const transport = createCapturedLineTransport({ mode });
  await olderHandoffPushes(ORG_ID, { env: v3Env, transport, origin, resolveRecipient: async () => target, lineOnlyKinds: P01_HANDOFF_KINDS });
  assert.equal(transport.calls.length, 1);
  return (await handoffRows("payment_confirmed"))[0];
}
async function durableAttempt() {
  return (await db.query(`SELECT d.status owner,r.status reservation,r.has_unknown,r.owner_token IS NULL cleared,
    x.status delivery FROM app.b120_handoff_deliveries d JOIN app.b033_push_reservations r USING(org_id,claim_id)
    JOIN public.deliveries x ON x.org_id=d.org_id AND x.b033_claim_id=d.claim_id AND x.channel='line'
    WHERE d.org_id=$1`, [ORG_ID])).rows;
}
async function expireCapturedHandoff() {
  await db.query("UPDATE app.b033_push_reservations SET notification_deadline=now()-interval '1 second' WHERE org_id=$1",[ORG_ID]);
  const { bindFirstReleaseLinePolicy } = await import("./line/first-release-events");
  await svc(null,async c => {
    await bindFirstReleaseLinePolicy(c);
    assert.equal((await c.query("SELECT app.b120_expire($1,true) n",[ORG_ID])).rows[0].n,1);
  });
}
for (const mode of ["failed","timeout"] as const) olderTest(`PLT-55 H1 queued after real B-120 ${mode} fallback`, async () => {
  await capturedHandoff(mode);
  if (mode === "timeout") await expireCapturedHandoff();
  const initial = await durableAttempt();
  assert.deepEqual(initial,[{owner:"email",reservation:mode==="timeout"?"expired":"released",delivery:"queued",cleared:true,has_unknown:mode==="timeout"}]);
  const quiet = await quietGate();
  if (await hasDrain()) {
    const report = await census(quiet);
    assert.equal(report.lanes.handoff.pending_total,1);
    assert.equal(report.queued_fallback_email,1);
    await proveApply(settle,quiet,["deliveries"]);
    assert.equal((await census(quiet)).lanes.handoff.pending_total,0);
  }
  const after = await durableAttempt();
  if (after[0].delivery==="queued" && after[0].owner==="email") assert.fail("LINE_DRAIN_H1_QUEUED");
  assert.deepEqual(after,[{...initial[0],delivery:"failed"}]);
});

for (const mode of ["failed","timeout","expired","accepted"] as const) olderTest(`PLT-55 H2 no Email or missed handoff mark, ${mode}`,async()=>{
  const d = await capturedHandoff(mode==="expired"?"timeout":mode,true);
  if (mode==="expired") await expireCapturedHandoff();
  if (mode==="accepted") {
    assert.equal(d.status,"sent");
    await db.query("UPDATE app.b120_handoff_deliveries SET status='pending' WHERE claim_id=$1",[d.claim_id]);
  }
  assert.equal((await durableAttempt())[0].owner,"pending");
  await flag("handoff_notifications_v3",false); await flag("handoff_notifications_v3");
  assert.equal((await db.query("SELECT app.b120_authorized($1,$2,true) ok",[ORG_ID,d.recipient_id])).rows[0].ok,false);
  const quiet=await quietGate();
  if (await hasDrain()) {
    await proveApply(settle,quiet,mode==="accepted"?["b120_handoff_deliveries"]:
      ["b120_handoff_deliveries","deliveries",...(mode==="timeout"?["b033_push_reservations"]:[])]);
    assert.equal((await census(quiet)).lanes.handoff.pending_total,0);
  }
  const [row]=await durableAttempt();
  if (row.owner==="pending") assert.fail("LINE_DRAIN_H2_STRANDED");
  assert.deepEqual(row,{owner:mode==="accepted"?"sent":"suppressed",reservation:mode==="accepted"?"settled":mode==="failed"?"released":"expired",
    delivery:mode==="accepted"?"sent":"failed",cleared:true,has_unknown:mode==="timeout" || mode==="expired"});
});

test("G4 H2 post-day B-136 uncertainty retains both holds and independent Email",async()=>{
  const v3=await v3Setup(), transport=createCapturedLineTransport({mode:"timeout"});
  await runLinePushes({env:v3Env,transport,origin,now:at(-3),resolver:mapResolver(new Map([[rent.contact,v3.target]]))});
  assert.equal(transport.calls.length,1);
  const state=async()=> (await db.query(`SELECT c.state,r.status,r.has_unknown,x.status delivery FROM app.b037_rent_push_claims c
    JOIN app.b033_push_reservations r USING(org_id,claim_id) JOIN public.deliveries x ON x.org_id=c.org_id AND x.b033_claim_id=c.claim_id
    WHERE c.org_id=$1 AND c.event_id=$2 AND x.channel='line'`,[ORG_ID,v3.event])).rows;
  assert.deepEqual(await state(),[{state:"claimed",status:"unknown",has_unknown:true,delivery:"queued"}]);
  assert.equal((await db.query("SELECT * FROM app.b136_pending_line($1,$2,100)",[ORG_ID,at(-2)])).rowCount,0);
  assert.equal((await openClaims(at(-2))).length,0);
  await flag("notification_delivery_v2",false); await flag("notification_delivery_v2");
  assert.equal((await v3.pending()).length,0);
  const quiet=await quietGate();
  if (await hasDrain()) {
    await proveApply(settle,quiet,["b037_rent_push_claims","b033_push_reservations","deliveries"]);
    assert.equal((await census(quiet)).lanes.v3Rent.pending_total,0);
    assert.equal((await census(quiet)).retained_expired,1);
  }
  if ((await state())[0].status==="unknown") assert.fail("LINE_DRAIN_H2_RENT");
  assert.deepEqual(await state(),[{state:"suppressed",status:"expired",has_unknown:true,delivery:"failed"}]);
});

test("G4 H2 payment closes discovery during an uncertain B-136 attempt",async()=>{
  const v3=await v3Setup(), transport=createCapturedLineTransport({mode:"timeout"});
  await runLinePushes({env:v3Env,transport,origin,now:at(-3),resolver:mapResolver(new Map([[rent.contact,v3.target]]))});
  assert.equal(transport.calls.length,1);
  const balance=async()=>Number((await db.query("SELECT balance_minor FROM public.invoices WHERE id=$1",[rent.invoice])).rows[0].balance_minor);
  await confirmedPayment(await balance());
  assert.equal(await balance(),0);
  assert.equal((await v3.pending()).length,0);
  const quiet=await quietGate();
  if (await hasDrain()) await proveApply(settle,quiet,["b037_rent_push_claims","b033_push_reservations","deliveries"]);
  const {state,status}=(await db.query(`SELECT c.state,r.status FROM app.b037_rent_push_claims c
    JOIN app.b033_push_reservations r USING(org_id,claim_id) WHERE c.org_id=$1 AND c.event_id=$2`,[ORG_ID,v3.event])).rows[0];
  if (status==="unknown") assert.fail("LINE_DRAIN_H2_PAID");
  assert.deepEqual([state,status],["suppressed","expired"]);
});

/** PLT-77-AC3 as the staff page does it, without its session checks: the join record, its cancellation, then the notices. */
async function cancelJoin() {
  await db.query("BEGIN");
  try {
    await db.query("SELECT set_config('app.active_org_id',$1,true)",[ORG_ID]);
    const join=(await db.query("SELECT coalesce(app.plt77_current_join($1,$2),app.plt77_record_join($1,$2,$3,'unknown','legacy',NULL,NULL)) id",
      [ORG_ID,rent.contact,rent.user])).rows[0].id;
    const cancelled=(await db.query(`INSERT INTO app.plt77_join_cancellations(org_id,contact_id,join_id,user_id,cancelled_by,reason,request_id,
      left_kinds,tenant_lease_ids,owner_lease_ids) VALUES($1,$2,$3,$4,$5,'Fixture',gen_random_uuid(),app.plt77_left_data($1,$2,$4,'infinity'),'{}','{}')
      RETURNING id`,[ORG_ID,rent.contact,join,rent.user,USERS.admin])).rows[0].id;
    await db.query("SELECT app.plt77_drop_notices($1,$2,$3,$4)",[ORG_ID,rent.contact,rent.user,cancelled]);
    await db.query("COMMIT");
  } catch (error) { await db.query("ROLLBACK"); throw error; }
}
for (const lane of ["handoff","v3Rent"] as const) olderTest(`PLT-77-AC3 / PLT-55 H2 a join cancelled while LINE owes an answer can be settled, ${lane}`, async () => {
  if (lane==="handoff") await capturedHandoff("timeout",true);
  else {
    const v3=await v3Setup(true), transport=createCapturedLineTransport({mode:"timeout"});
    await runLinePushes({env:v3Env,transport,origin,now:at(-3),resolver:mapResolver(new Map([[rent.contact,v3.target]]))});
    assert.equal(transport.calls.length,1);
  }
  await cancelJoin();
  const state=async()=> (await db.query(`SELECT coalesce(d.status,c.state) owner,r.status reservation,x.status delivery,x.error,n.status notice
    FROM app.b033_push_reservations r JOIN public.deliveries x ON x.org_id=r.org_id AND x.b033_claim_id=r.claim_id AND x.channel='line'
    JOIN public.notifications n ON n.id=r.notification_id LEFT JOIN app.b120_handoff_deliveries d ON d.claim_id=r.claim_id
    LEFT JOIN app.b037_rent_push_claims c ON c.claim_id=r.claim_id WHERE r.org_id=$1`,[ORG_ID])).rows;
  const before={owner:"suppressed",reservation:"unknown",delivery:"skipped",error:"join_cancelled",notice:"cancelled"};
  assert.deepEqual(await state(),[before]);
  const quiet=await quietGate();
  assert.equal((await census(quiet)).lanes[lane].held,1);
  await proveApply(settle,quiet,["b033_push_reservations"],{lane});
  assert.deepEqual(await state(),[{...before,reservation:"expired"}]);
  assert.equal((await census(quiet)).lanes[lane].pending_total,0);
});
for (const email of [false,true]) olderTest(`PLT-77-AC3 / PLT-55 an expired attempt stays closed after the join is cancelled, ${email?"with":"without"} an Email`, async () => {
  await capturedHandoff("timeout",!email);
  await expireCapturedHandoff();
  assert.equal((await durableAttempt())[0].owner,email?"email":"pending");
  await cancelJoin();
  assert.deepEqual(await durableAttempt(),[{owner:"suppressed",reservation:"expired",delivery:"skipped",cleared:true,has_unknown:true}]);
  const report=await census(await quietGate());
  assert.equal(report.lanes.handoff.pending_total,0,JSON.stringify(report.blockers));
  assert.equal(report.unattributed,0);
});

olderTest("PLT-55 H2 dispatching waits for the deadline, expires once and rejects late success", async () => {
  const d = await capturedHandoff("timeout", true);
  const worker = randomUUID(), run = randomUUID();
  assert.equal((await db.query("SELECT app.b033_push_start($1,$2) state", [d.claim_id,worker])).rows[0].state, "dispatching");
  const quiet = await quietGate();
  const [plan] = await maintenance(settle,run,quiet);
  assert.equal(plan.result,"would_settle");
  await db.query("UPDATE app.b033_push_reservations SET notification_deadline=now()+interval '1 hour' WHERE claim_id=$1", [d.claim_id]);
  const before = await snapshot();
  assert.equal((await maintenance(settle,run,quiet,plan))[0].result,"blocked");
  assert.deepEqual(await snapshot(),before);
  await proveApply(settle,await quietGate(),["deliveries","b033_push_reservations","b120_handoff_deliveries"]);
  assert.equal((await db.query("SELECT app.b033_push_settle($1,$2) ok",[d.claim_id,worker])).rows[0].ok,false);
  assert.deepEqual(await durableAttempt(),[{owner:"suppressed",reservation:"expired",delivery:"failed",cleared:true,has_unknown:true}]);
});

test("PLT-55 H1/H2 losing a companion audit rolls back the reservation, owner and delivery", async () => {
  await capturedHandoff("timeout",true);
  const quiet=await quietGate(), run=randomUUID();
  const [plan]=await maintenance(settle,run,quiet);
  assert.equal(plan.result,"would_settle");
  const before=await snapshot();
  await db.query("BEGIN");
  try {
    await db.query(`CREATE FUNCTION app.fixture_skip_receipt() RETURNS trigger LANGUAGE plpgsql AS
       $$ BEGIN RETURN NULL; END $$;
      CREATE TRIGGER fixture_skip_receipt BEFORE INSERT ON public.audit_log FOR EACH ROW
       WHEN (NEW.table_name='deliveries' AND NEW.event_type='line_pending_settled')
       EXECUTE FUNCTION app.fixture_skip_receipt()`);
    await asApiRole(db, "service_role");
    await db.query("SELECT set_config('app.active_org_id',$1,true)", [ORG_ID]);
    await verifyRun(db,run);
    await db.query("SAVEPOINT before_apply");
    await assert.rejects(db.query("SELECT * FROM app.line_settle_uncertain($1,$2,$3,$4,false,$5)",
      [ORG_ID,run,quiet,[plan.item_ref],plan.plan_digest]),{code:"P0002"});
    await db.query("ROLLBACK TO SAVEPOINT before_apply");
    await db.query("RESET ROLE");
    assert.deepEqual(await snapshot(),before);
  } finally { await db.query("ROLLBACK"); }
});

test("PLT-55 H3 stale worker cannot authorize or overwrite suppression after settlement",async()=>{
  const d=await capturedHandoff("accepted");
  assert.equal(d.status,"sent");
  await db.query("UPDATE app.b120_handoff_deliveries SET status='suppressed',reason='operator_drain' WHERE claim_id=$1",[d.claim_id]);
  const check=await hasDrain() ? "app.b120_line_authorized($1,$2,$3,true)" : "app.b120_authorized($1,$2,true) AND $3::uuid IS NOT NULL";
  const ok=await svc(null,async c=>{
    await c.query("SELECT set_config('app.active_org_id',$1,true)",[ORG_ID]);
    const auth=(await c.query(`SELECT ${check} ok`,[ORG_ID,d.recipient_id,d.claim_id])).rows[0].ok;
    await c.query("SELECT app.b120_sent($1,$2)",[ORG_ID,d.claim_id]);
    return auth;
  });
  const [after]=await durableAttempt();
  if (ok && after.owner==="sent") assert.fail("LINE_DRAIN_H3_OVERWRITE");
  assert.equal(ok,false);
  assert.equal(after.owner,"suppressed");
});

olderTest("PLT-55 H3 a worker paused after resolution loses authority even if LINE reopens", async () => {
  const target=await link();
  await v3Org(); await confirmedPayment();
  const transport=createCapturedLineTransport({mode:"accepted"});
  let resumed=false;
  await olderHandoffPushes(ORG_ID,{
    env:v3Env, transport,
    resolveRecipient: async () => {
      // The general worker has committed its context and has no reservation yet.
      if (await hasDrain()) {
        await proveApply(drain,await quietGate(),["b120_handoff_deliveries","notifications"]);
        await flag("line_push");
        await allowContacts([rent.contact]);
      }
      resumed=true;
      return target;
    },
  });
  assert.equal(resumed,true);
  if (transport.calls.length) assert.fail("LINE_DRAIN_H3_STALE_WORKER");
  assert.equal((await handoffRows("payment_confirmed"))[0].status,"suppressed");
  assert.equal((await db.query("SELECT 1 FROM app.b033_push_reservations WHERE org_id=$1",[ORG_ID])).rowCount,0);
});

test("G4 / PLT-55 applying with a worker lock, open or recent gate, recent attempt or stale digest fails closed",async()=>{
  await link(); await v3Org(); await confirmedPayment();
  const [d]=await handoffRows("payment_confirmed");
  assert.ok((await db.query("SELECT app.b120_context($1,$2,true) ctx",[ORG_ID,d.recipient_id])).rows[0].ctx);
  const quiet=await quietGate(), run=randomUUID();
  const [plan]=await maintenance(drain,run,quiet);
  assert.equal(plan.result,"would_drain");
  await db.query(`UPDATE public.organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true}'::jsonb WHERE id=$1`,[ORG2_ID]);
  assert.equal((await maintenance(drain,run,quiet,plan,undefined,ORG2_ID))[0].result,"not_found");
  await assert.rejects(maintenance(drain,run,new Date(),plan), { cause: { code: "22023" } });
  // Spec-Change: PLT-55 / G4: our own switch only. A company that turns LINE off ends its open messages by itself.
  await ourGate(true);
  await assert.rejects(maintenance(drain,run,quiet,plan), { cause: { code: "55000" } });
  await ourGate(false);
  await assert.rejects(maintenance(drain,run,quiet,plan), { cause: { code: "55000" } });
  await quietGate();
  await db.query("BEGIN");
  try {
    await boundRace(db);
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,33))",[d.claim_id]);
    await assert.rejects(maintenance(drain,run,quiet,plan), { cause: { code: "55P03" } });
  } finally { await db.query("ROLLBACK"); }
  const [fresh]=await maintenance(drain,run,quiet);
  assert.equal((await maintenance(drain,randomUUID(),quiet,fresh))[0].result,"changed");
  await db.query("UPDATE app.b120_handoff_deliveries SET attempted_at=$2 WHERE claim_id=$1",[d.claim_id,quiet]);
  assert.equal((await maintenance(drain,run,quiet))[0].result,"blocked");
  assert.equal((await maintenance(drain,run,quiet,fresh))[0].result,"blocked");
  assert.equal((await db.query("SELECT id FROM public.audit_log WHERE request_id=$1",[run])).rowCount,0);
  await proveApply(drain,await quietGate(),["b120_handoff_deliveries","notifications"]);
  await flag("line_push");
  await allowContacts([rent.contact]);
  const stale=await svc(null,async c=>{
    await c.query("SELECT set_config('app.active_org_id',$1,true)",[ORG_ID]);
    return (await c.query("SELECT app.b120_line_authorized($1,$2,$3,true) ok",[ORG_ID,d.recipient_id,d.claim_id])).rows[0].ok;
  });
  assert.equal(stale,false);
  const transport=createCapturedLineTransport({mode:"accepted"});
  let resolutions=0;
  await runLinePushes({env:v3Env,transport,origin,resolver:async()=>{ resolutions++; return null; }});
  assert.equal(resolutions+transport.calls.length,0);
});

test("G4 existing rent drains only the claim and its exclusive notice, no independent Email changes", async()=>{
  const v3=await v3Setup();
  const claim=(await db.query("SELECT app.b136_claim_line($1,$2,$3) id",[ORG_ID,v3.admissions[0].admission_id,at(-3)])).rows[0].id;
  assert.ok(claim);
  const quiet=await quietGate();
  await proveApply(drainRent,quiet,["b037_rent_push_claims","notifications"]);
  assert.deepEqual((await db.query(`SELECT c.state,c.reason,n.status FROM app.b037_rent_push_claims c
    JOIN public.notifications n ON n.id=c.notification_id AND n.org_id=c.org_id WHERE c.claim_id=$1`,[claim])).rows,
    [{state:"suppressed",reason:"operator_drain",status:"cancelled"}]);
  await flag("line_push");
  assert.equal((await v3.pending()).length,0);
});

test("PLT-55 M1 deterministic first 100, full total and progress without a notification",async()=>{
  await link(); await v3Org();
  // Dates 8 days apart: equal amounts within 7 days would ask whether they are the same payment (MGT-226).
  for (let i=0;i<101;i++) await confirmedPayment(1, i*8);
  const quiet=await quietGate(), run=randomUUID();
  const first=await maintenance(drain,run,quiet);
  assert.equal(first.length,100);
  assert.ok(first.every(r=>Number(r.total)===101 && r.result==="would_drain"));
  assert.deepEqual(first,await maintenance(drain,run,quiet));
  assert.equal(new Set(first.map(r=>r.item_ref)).size,100);
  assert.equal((await census(quiet)).lanes.handoff.pending_total,101);
  assert.equal((await maintenance(drain,run,quiet,first[0]))[0].result,"drained");
  const next=await maintenance(drain,run,quiet);
  assert.equal(next.length,100);
  assert.ok(next.every(r=>Number(r.total)===100 && r.item_ref!==first[0].item_ref));
  assert.equal((await db.query("SELECT id FROM public.audit_log WHERE request_id=$1",[run])).rowCount,1);
});

test("Gate b deferred queues, B028, orphan LINE evidence and same-snapshot brand proof",async()=>{
  const {staff,ticket}=await populate();
  await saveRepairRecord(staff,ticket,{status:"on_hold",note:"Fixture",internal:false,vendorName:"",
    estimated:"",finalCost:"",costBearer:"undecided",scheduledOn:"",completedOn:"",postExpense:false});
  await v3Org();
  await confirmedPayment();
  await db.query("SELECT app.b028_delivery_enqueue($1,'line_notification',gen_random_uuid(),'test','line')",[ORG_ID]);
  const quiet=await quietGate();
  const report=await census(quiet);
  assert.deepEqual(Object.keys(report.lanes).sort(),["b028Line","dispatch","handoff","legacyRent","ownerPaymentReminder","repair","v3Rent"]);
  for (const lane of ["dispatch","repair","b028Line"]) assert.ok(report.lanes[lane].gate_pending>0);
  assert.equal(report.brand.unreachable_by_brand,true);
  assert.ok(report.repair_discoverable>0);
  assert.equal(report.lanes.repair.unreachable_by_brand,report.repair_discoverable);
  assert.ok(report.lanes.legacyRent.unreachable_by_brand>0);
  assert.equal(report.lanes.legacyRent.gate_pending,0);
  assert.equal(report.clear,false);
  // Only deliberately ownerless evidence has no producer.
  const orphan=(await db.query(`INSERT INTO public.notifications(org_id,event_type,template_key,recipient_contact_id,locale,dedupe_key)
    VALUES($1,'fixture','b120.fixture',$2,'zh-TW','b120:'||gen_random_uuid()) RETURNING id`,[ORG_ID,rent.contact])).rows[0].id;
  assert.equal((await census(quiet)).unattributed,report.unattributed+1);
  await db.query("INSERT INTO public.deliveries(org_id,notification_id,channel) VALUES($1,$2,'line')",[ORG_ID,orphan]);
  assert.equal((await census(quiet)).unattributed,report.unattributed+1);
  await db.query("UPDATE public.organizations SET feature_flags=feature_flags-'brand_v3' WHERE id=$1",[ORG_ID]);
  const v2=await census(quiet);
  assert.equal(v2.brand.unreachable_by_brand,false);
  assert.equal(v2.lanes.repair.unreachable_by_brand,0);
  assert.ok(v2.lanes.repair.gate_pending>report.lanes.repair.gate_pending);
  assert.ok(v2.lanes.legacyRent.gate_pending>0);
});

test("PLT-55 every LINE flag OFF preserves the handover bell and the payment Email through provider start",async()=>{
  await v3Org();
  for (const key of flags.filter(f=>f.startsWith("line_"))) await flag(key,false);
  await handover(); await confirmedPayment();
  const bells=async()=> (await db.query(`SELECT r.id FROM app.b028_center_recipients r JOIN app.b028_center_events c
    ON c.org_id=r.org_id AND c.id=r.event_id JOIN app.b120_handoff_events e ON e.org_id=c.org_id AND e.id=c.b120_event_id
    WHERE e.org_id=$1 AND e.kind='handover_published' ORDER BY r.id`,[ORG_ID])).rows;
  const before=await bells();
  assert.ok(before.length);
  const {runHandoffPushes}=await import("./line/handoff-pushes");
  const {createCaptureAdapter,runDeliveryAttempts}=await import("./notification-delivery");
  const env={...v3Env,LINE_PLATFORM_ENABLED:"false"};
  const transport=createCapturedLineTransport({mode:"accepted"}), email=createCaptureAdapter("email");
  let resolutions=0;
  for(let i=0;i<2;i++){
    await runHandoffPushes(ORG_ID,{env,transport,resolveRecipient:async()=>{ resolutions++;return null; }});
    await runDeliveryAttempts(ORG_ID,email,100,{env,origin});
  }
  const [owner]=await handoffRows("payment_confirmed");
  assert.deepEqual([owner.status,owner.reason,owner.email_attempt_id],["suppressed","line_off",null]);
  // Spec-Change: PLT-55 / G4: the result was saved while LINE was off, so its older Email goes out, once, and not a B-120 one.
  assert.equal(email.captures.length,1);
  assert.deepEqual((await db.query("SELECT source_kind FROM app.b028_delivery_attempts WHERE id=$1",[email.captures[0].attemptId])).rows,[{source_kind:"b028_event"}]);
  assert.deepEqual(await bells(),before);
  assert.equal(resolutions+transport.calls.length,0);
});

// Review regressions on a disposable clone. The actual dispatcher commits
// reservation + queued delivery before entering the injected transport.
async function preparedRent(lineOnly = false) {
  const { admissions } = await v3Setup(lineOnly);
  const claim = (await db.query("SELECT app.b136_claim_line($1,$2,$3) id",
    [ORG_ID, admissions[0].admission_id, at(-3)])).rows[0].id;
  const prepare = async () => (await db.query("SELECT * FROM app.b037_prepare($1,$2,$3)",
    [ORG_ID, claim, at(-3)])).rows[0];
  const first = await prepare();
  assert.equal(first.state, "eligible");
  return { claim, notice: first.notification_id, prepare };
}

// The gateway points at the B-010 recipient claim. Independently find the
// provider attempt via the admission, without consulting the gateway result.
async function rentEmail(claim: string, planned = true) {
  const { rows } = await db.query(`SELECT a.id admission,a.email_planned,rc.id recipient,d.id attempt
    FROM app.b037_rent_push_claims c
    JOIN app.b010_source_events e ON e.org_id=c.org_id AND e.id=c.event_id AND e.kind=c.kind AND e.lease_id=c.lease_id
    JOIN app.b136_rent_admissions a ON a.org_id=e.org_id AND a.event_id=e.id AND a.invoice_id=e.invoice_id
      AND a.kind=e.kind AND a.contact_id=c.recipient_contact_id AND a.line_planned
    LEFT JOIN app.b028_recipient_claims rc ON rc.org_id=a.org_id AND rc.event_id=a.event_id
      AND rc.contact_id=a.contact_id AND rc.channel='email'
    LEFT JOIN app.b028_delivery_attempts d ON d.org_id=a.org_id AND d.source_kind='b136_rent'
      AND d.source_id=a.id AND d.recipient_key='tenant:'||a.contact_id AND d.channel='email'
    WHERE c.org_id=$1 AND c.claim_id=$2 AND a.invoice_id=$3 AND a.contact_id=$4`,
  [ORG_ID, claim, rent.invoice, rent.contact]);
  assert.equal(rows.length, 1);
  const { admission, email_planned, recipient, attempt } = rows[0];
  assert.deepEqual([email_planned, !!recipient, !!attempt], [planned, planned, planned]);
  if (planned) assert.notEqual(recipient, attempt);
  const bytes = async () => (await db.query(`SELECT pg_catalog.record_send(d) AS data, d.xmin::text AS version
    FROM app.b028_delivery_attempts d WHERE d.org_id=$1 AND d.id=$2`, [ORG_ID, attempt])).rows;
  const before = await bytes();
  assert.equal(before.length, planned ? 1 : 0);
  return { admission, recipient, attempt, unchanged: async () => assert.deepEqual(await bytes(), before) };
}

for (const refusal of ["line_quota", "line_guard"]) test(`G4 missed rent mark after ${refusal} without a reservation`, async () => {
  const { claim, notice } = await preparedRent();
  const email = await rentEmail(claim);
  const decision = await db.query("SELECT * FROM app.b037_push_fallback($1,$2,$3,$4,$5)",
    [channel, claim, ORG_ID, notice, refusal]);
  assert.deepEqual(decision.rows, [{ state: "skipped", reason: refusal, email_claim: email.recipient }]);
  assert.deepEqual((await db.query("SELECT rent_independent,email_claim_id FROM app.b033_push_fallbacks WHERE claim_id=$1",
    [claim])).rows, [{ rent_independent: true, email_claim_id: email.recipient }]);
  const quiet = await quietGate();
  assert.equal((await db.query("SELECT app.b037_mark($1,$2) state", [ORG_ID, claim])).rows[0].state, "disabled");
  assert.equal((await maintenance(drainRent, randomUUID(), quiet))[0].result, "blocked");
  const run = randomUUID(), [plan] = await maintenance(settle, run, quiet);
  assert.equal(plan?.result, "would_settle", "LINE_DRAIN_MISSED_REFUSAL");
  assert.equal((await census(quiet)).queued_fallback_email, 0);
  await email.unchanged();
  await db.query("UPDATE public.deliveries SET error='different' WHERE b033_claim_id=$1", [claim]);
  assert.equal((await maintenance(settle, run, quiet, plan))[0].code, "conflict");
  await db.query("UPDATE public.deliveries SET error=$2 WHERE b033_claim_id=$1", [claim, refusal]);
  await proveApply(settle, quiet, ["b037_rent_push_claims"]);
  await email.unchanged();
  assert.deepEqual((await db.query(`SELECT c.state,c.reason,r.status reservation,x.status delivery,x.error
    FROM app.b037_rent_push_claims c LEFT JOIN app.b033_push_reservations r USING(org_id,claim_id)
    JOIN public.deliveries x ON x.b033_claim_id=c.claim_id AND x.channel='line' WHERE c.claim_id=$1`, [claim])).rows,
  [{ state: "suppressed", reason: "operator_settle", reservation: null, delivery: "skipped", error: refusal }]);
  assert.equal((await census(quiet)).lanes.v3Rent.gate_pending, 0);
});

test("G4 LINE-only admission settles a missed refusal with no Email claim or attempt", async () => {
  const { claim, notice } = await preparedRent(true);
  await rentEmail(claim, false);
  const decision = await db.query("SELECT * FROM app.b037_push_fallback($1,$2,$3,$4,'line_quota')",
    [channel, claim, ORG_ID, notice]);
  assert.deepEqual(decision.rows, [{ state: "skipped", reason: "line_quota", email_claim: null }]);
  const quiet = await quietGate();
  await proveApply(settle, quiet, ["b037_rent_push_claims"]);
  await rentEmail(claim, false);
  assert.equal((await census(quiet)).queued_fallback_email, 0);
});

async function startedRent() {
  const { claim, notice, prepare } = await preparedRent(), worker = randomUUID();
  await svc(null, async c => {
    assert.equal((await c.query("SELECT status FROM app.b033_push_reserve($1,$2,$3,$4,50)",
      [channel, claim, ORG_ID, notice])).rows[0].status, "reserved");
    assert.equal((await c.query("SELECT app.b033_push_start($1,$2) state", [claim, worker])).rows[0].state, "dispatching");
    await c.query(`INSERT INTO public.deliveries(org_id,notification_id,recipient_contact_id,line_channel_id,
      channel,provider,status,error,counts_toward_quota,b033_claim_id)
      VALUES($1,$2,$3,$4,'line','line_captured','queued','line_dispatching',false,$5)`,
    [ORG_ID, notice, rent.contact, channel, claim]);
  });
  return { claim, notice, prepare, worker };
}

// Exercise preview and stale approval in the fixture transaction. Use an
// explicit reference since the default page omits unreserved conflicts.
async function refuseRentLink(run: string, quiet: Date, plan: Plan, corrupt: () => Promise<void>, queuedFallbacks = 0) {
  await db.query("BEGIN");
  try {
    await corrupt();
    const before = await snapshot(), other = await unaffected();
    await verifyRun(db, run);
    await asApiRole(db, "service_role");
    await db.query("SELECT set_config('app.active_org_id',$1,true)", [ORG_ID]);
    const report = (await db.query("SELECT app.line_pending_readout($1,$2) report", [ORG_ID, quiet])).rows[0].report;
    assert.equal(report.blockers.conflict, 1);
    assert.equal(report.clear, false);
    assert.equal(report.queued_fallback_email, queuedFallbacks);
    for (const dry of [true, false]) {
      const result = await db.query(`SELECT result,code,plan_digest,audit_id
        FROM app.line_settle_uncertain($1,$2,$3,$4,$5,$6)`,
      [ORG_ID, run, quiet, [plan.item_ref], dry, dry ? null : plan.plan_digest]);
      assert.deepEqual(result.rows, [{ result: "blocked", code: "conflict", plan_digest: null, audit_id: null }]);
    }
    await db.query("RESET ROLE");
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual(await unaffected(), other);
  } finally { await db.query("ROLLBACK"); }
}

test("G4 missed mark refuses wrong recipient, attempt, channel or admission evidence without writes", async () => {
  const { claim, notice } = await preparedRent(), email = await rentEmail(claim);
  await db.query("SELECT * FROM app.b037_push_fallback($1,$2,$3,$4,'line_guard')", [channel, claim, ORG_ID, notice]);
  const quiet = await quietGate(), run = randomUUID(), [plan] = await maintenance(settle, run, quiet);
  assert.equal(plan?.result, "would_settle");
  const replace = async (id: string | null) => {
    await db.query("UPDATE app.b033_push_fallbacks SET email_claim_id=$2 WHERE claim_id=$1", [claim, id]);
  };
  await refuseRentLink(run, quiet, plan, () => replace(null));
  await refuseRentLink(run, quiet, plan, () => replace(email.attempt));
  await refuseRentLink(run, quiet, plan, async () => {
    const wrong = await db.query(`INSERT INTO app.b028_recipient_claims(org_id,event_id,contact_id,channel)
      SELECT c.org_id,c.event_id,t.id,'email' FROM app.b037_rent_push_claims c JOIN public.contacts t ON t.org_id=c.org_id
      WHERE c.claim_id=$1 AND t.id<>c.recipient_contact_id AND NOT EXISTS
        (SELECT FROM app.b028_recipient_claims rc WHERE rc.event_id=c.event_id AND rc.contact_id=t.id)
      LIMIT 1 RETURNING id`, [claim]);
    await replace(wrong.rows[0].id);
  });
  for (const org of [ORG2_ID, ORG_ID]) await refuseRentLink(run, quiet, plan, async () => {
    const wrong = await db.query(`INSERT INTO app.b028_delivery_attempts(org_id,source_kind,source_id,recipient_key,channel)
      VALUES($1,$2,$3,$4,'email') RETURNING id`, org === ORG_ID
      ? [org, "line_notification", notice, "contact:" + rent.contact]
      : [org, "b136_rent", randomUUID(), "tenant:" + rent.contact]);
    await replace(wrong.rows[0].id);
  }, org === ORG_ID ? 1 : 0);
  // A valid recipient claim alone cannot stand in for the independent plan.
  for (const [mutation, id] of [
    ["UPDATE app.b033_push_fallbacks SET rent_independent=false WHERE claim_id=$1", claim],
    ["UPDATE app.b136_rent_admissions SET email_planned=false WHERE id=$1", email.admission],
    ["UPDATE app.b028_recipient_claims SET principal_user_id=NULL WHERE id=$1", email.recipient],
    ["UPDATE app.b028_delivery_attempts SET recipient_key='tenant:'||gen_random_uuid() WHERE id=$1", email.attempt],
    ["UPDATE app.b028_delivery_attempts SET source_id=gen_random_uuid() WHERE id=$1", email.attempt],
    ["UPDATE app.b028_delivery_attempts SET source_kind='b028_event' WHERE id=$1", email.attempt],
  ]) await refuseRentLink(run, quiet, plan, async () => {
    assert.equal((await db.query(mutation, [id])).rowCount, 1);
  });
});

for (const status of ["released", "expired"]) test(`G4 missed rent mark after real ${status} preserves independent Email`, async () => {
  const { claim, notice, worker } = await startedRent(), email = await rentEmail(claim);
  const released = status === "released";
  if (released) {
    const decision = await db.query("SELECT * FROM app.b037_push_fallback($1,$2,$3,$4,'line_failed',$5)",
      [channel, claim, ORG_ID, notice, worker]);
    assert.deepEqual(decision.rows, [{ state: "skipped", reason: "line_failed", email_claim: email.recipient }]);
  } else {
    await db.query("UPDATE app.b033_push_reservations SET notification_deadline=now()-interval '1 second' WHERE claim_id=$1", [claim]);
    const { bindFirstReleaseLinePolicy } = await import("./line/first-release-events");
    await svc(null, async c => {
      await bindFirstReleaseLinePolicy(c);
      assert.equal((await c.query("SELECT app.b033_push_expire($1) n", [ORG_ID])).rows[0].n, 1);
    });
  }
  const expected = released ? email.recipient : null;
  assert.deepEqual((await db.query(`SELECT r.status,r.fallback_claim_id,f.email_claim_id,f.rent_independent
    FROM app.b033_push_reservations r JOIN app.b033_push_fallbacks f USING(org_id,claim_id) WHERE r.claim_id=$1`,
  [claim])).rows, [{ status, fallback_claim_id: expected, email_claim_id: expected, rent_independent: true }]);
  const quiet = await quietGate(), run = randomUUID(), [plan] = await maintenance(settle, run, quiet);
  assert.equal(plan?.result, "would_settle");
  await email.unchanged();
  await refuseRentLink(run, quiet, plan, async () => {
    await db.query("UPDATE app.b033_push_reservations SET fallback_claim_id=$2 WHERE claim_id=$1",
      [claim, released ? null : email.recipient]);
    if (!released) await db.query("UPDATE app.b033_push_fallbacks SET email_claim_id=$2 WHERE claim_id=$1", [claim, email.recipient]);
  });
  await proveApply(settle, quiet, ["b037_rent_push_claims"]);
  await email.unchanged();
  const report = await census(quiet);
  assert.equal(report.queued_fallback_email, 0);
  assert.equal(report.lanes.v3Rent.gate_pending, 0);
});

test("G4 a completed refusal mark stays terminal when local capture failed and independent Email succeeded", async () => {
  const { claim, notice } = await preparedRent(), ids = await rentEmail(claim);
  await db.query("UPDATE app.b028_recipient_claims SET state='failed',failure_code='capture_failed' WHERE id=$1", [ids.recipient]);
  await db.query("UPDATE app.b028_delivery_attempts SET status='accepted',attempt=1 WHERE id=$1", [ids.attempt]);
  const email = await rentEmail(claim);
  await db.query("SELECT * FROM app.b037_push_fallback($1,$2,$3,$4,'line_guard')", [channel, claim, ORG_ID, notice]);
  assert.equal((await db.query("SELECT app.b037_mark($1,$2) state", [ORG_ID, claim])).rows[0].state, "fallback");
  assert.deepEqual((await db.query("SELECT email_owner,email_claim_id FROM app.b037_rent_push_claims WHERE claim_id=$1",
    [claim])).rows, [{ email_owner: "b010_claim", email_claim_id: email.recipient }]);
  const quiet = await quietGate(), report = await census(quiet);
  assert.equal(report.queued_fallback_email, 0);
  assert.equal(report.lanes.v3Rent.gate_pending, 0);
  await email.unchanged();
  await db.query("UPDATE app.b037_rent_push_claims SET email_claim_id=$2 WHERE claim_id=$1", [claim, email.attempt]);
  assert.equal((await census(quiet)).blockers.conflict, 1, "a terminal mark cannot hide a wrong link");
});

test("G4 payment and second prepare cancel a dispatch whose owner dies", async () => {
  const { claim, prepare, worker } = await startedRent();
  await confirmedPayment(Number((await db.query("SELECT balance_minor FROM invoices WHERE id=$1", [rent.invoice])).rows[0].balance_minor));
  assert.equal((await prepare()).reason, "paid");
  const evidence = async () => (await db.query(`SELECT c.state,c.reason,n.status notice,r.status reservation,x.status delivery,x.error
    FROM app.b037_rent_push_claims c JOIN public.notifications n ON n.id=c.notification_id
    JOIN app.b033_push_reservations r ON r.claim_id=c.claim_id JOIN public.deliveries x ON x.b033_claim_id=c.claim_id
    WHERE c.claim_id=$1 AND x.channel='line'`, [claim])).rows[0];
  const before = await evidence();
  assert.deepEqual(before, { state: "suppressed", reason: "paid", notice: "cancelled", reservation: "dispatching",
    delivery: "failed", error: "line_unknown_suppressed" });
  // Counterfactual: the worker returns accepted. quota.ts updates only
  // queued deliveries. Do not erase the resulting conflicting records.
  await db.query("BEGIN");
  try {
    assert.equal((await db.query("SELECT app.b033_push_settle($1,$2) ok", [claim, worker])).rows[0].ok, true);
    assert.equal((await db.query(`UPDATE public.deliveries SET status='sent',sent_at=now(),error=NULL,counts_toward_quota=true
      WHERE b033_claim_id=$1 AND channel='line' AND status='queued'`, [claim])).rowCount, 0);
    await db.query("SELECT set_config('app.active_org_id',$1,true)", [ORG_ID]);
    const preview = await db.query("SELECT result,code FROM app.line_settle_uncertain($1,$2,now())", [ORG_ID,randomUUID()]);
    assert.deepEqual(preview.rows, [{ result: "blocked", code: "accepted_rent_conflict" }]);
    const boundary = await quietGate();
    const report = (await db.query("SELECT app.line_pending_readout($1,$2) report", [ORG_ID, boundary])).rows[0].report;
    assert.equal(report.gate_closed && report.opr_switch_off, true);
    assert.equal(report.blockers.accepted_rent_conflict, 1);
    assert.equal(report.clear, false);
  } finally { await db.query("ROLLBACK"); }
  const quiet = await quietGate();
  assert.equal((await maintenance(settle, randomUUID(), quiet))[0].result, "would_settle", "LINE_DRAIN_CANCELLED");
  await proveApply(settle, quiet, ["b033_push_reservations"], { lane: "v3Rent" });
  assert.deepEqual(await evidence(), { ...before, reservation: "expired" });
  assert.equal((await db.query("SELECT app.b033_push_settle($1,$2) ok", [claim, worker])).rows[0].ok, false);
  assert.equal((await census(quiet)).lanes.v3Rent.gate_pending, 0);
});

async function preparedHandoff() {
  const target = await link();
  await v3Org();
  await confirmedPayment();
  const [d] = await handoffRows("payment_confirmed");
  const ctx = (await db.query("SELECT app.b120_context($1,$2,true) ctx", [ORG_ID, d.recipient_id])).rows[0].ctx;
  const request = { orgId: ORG_ID, claimId: ctx.claimId, notificationId: ctx.notificationId, channelId: channel,
    persona: "tenant" as const, ...target, messages: [{ type: "text" as const, text: "Fixture" }] };
  const authorize = async (c: Client) => {
    await c.query("SELECT set_config('app.active_org_id',$1,true)", [ORG_ID]);
    return (await c.query("SELECT app.b120_line_authorized($1,$2,$3,true) ok",
      [ORG_ID, d.recipient_id, d.claim_id])).rows[0].ok ? "ok" as const : "off" as const;
  };
  return { d, request, authorize };
}

for (const owner of ["suppressed", "withheld"] as const) for (const missed of [false, true]) {
  olderTest(`PLT-55 in-flight acceptance after ${owner}, ${missed ? "operator repair" : "old Worker mark"}`, async () => {
    const { d, request, authorize } = await preparedHandoff();
    const capture = createCapturedLineTransport({ mode: "accepted" });
    let inFlight;
    const result = await dispatchLinePush(request, { push: async req => {
      if (owner === "suppressed") {
        await db.query(`INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,principal_id,handoff_result)
          VALUES($1,'tenant',$2,$3,false)`, [ORG_ID, rent.contact, rent.user]);
        await db.query("SELECT * FROM app.f14_suppress_handoff_queue($1,true,$2::jsonb)",
          [ORG_ID, JSON.stringify(SHARED_FIRST_RELEASE_LINE_EVENTS)]);
      } else {
        await db.query("SELECT app.b120_withhold($1,$2,true)", [ORG_ID, d.recipient_id]);
      }
      [inFlight] = await durableAttempt();
      return capture.push(req);
    } }, v3Env, { authorize, fallbackGateway: "b120" });
    assert.deepEqual(inFlight, { owner, reservation: "dispatching", delivery: "queued", has_unknown: false, cleared: false });
    assert.equal(result.status, "accepted");
    assert.equal((await durableAttempt())[0].owner, owner);
    if (owner === "suppressed") await db.query("UPDATE app.b120_handoff_preferences SET handoff_result=true WHERE org_id=$1", [ORG_ID]);
    assert.equal(await svc(null, authorize), "off");
    if (missed) {
      const quiet = await quietGate();
      assert.equal((await maintenance(settle, randomUUID(), quiet))[0].result, "would_settle", "LINE_DRAIN_MISSED_SUCCESS");
      await proveApply(settle, quiet, ["b120_handoff_deliveries"], { corrected: owner });
      assert.equal((await census(quiet)).lanes.handoff.gate_pending, 0);
      await flag("line_push");
      await allowContacts([rent.contact]);
    } else {
      // Old general and LINE-only queries, without a new org pin or rollout acknowledgment.
      await svc(null, async c => {
        await c.query("SELECT set_config('app.active_org_id',$1,true)", [ORG2_ID]);
        await c.query("SELECT app.b120_sent($1,$2)", [ORG_ID, d.claim_id]);
      });
      assert.equal((await durableAttempt())[0].owner, owner);
      await svc(null, async c => {
        assert.equal((await c.query("SELECT app.b120_authorized($1,$2,$3) ok", [ORG_ID,d.recipient_id,true])).rows[0].ok, true);
        assert.equal((await c.query(`SELECT app.b120_authorized($1,$2,$3) AND NOT EXISTS (
          SELECT FROM unnest($4::text[]) AS required(key) WHERE NOT EXISTS (
            SELECT FROM public.organizations o JOIN public.platform_settings f ON f.key=required.key
            WHERE o.id=$1 AND o.feature_flags->required.key='true'::jsonb AND f.value->'enabled'='true'::jsonb
              AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text))) ok`,
        [ORG_ID,d.recipient_id,true,["line_rent_push"]])).rows[0].ok, true);
        await c.query("SELECT app.b120_sent($1,$2)", [ORG_ID, d.claim_id]);
      });
    }
    const [marked] = await handoffRows("payment_confirmed");
    assert.deepEqual([marked.status, marked.reason], ["sent", null], "LINE_DRAIN_CORRECT_SUCCESS");
    await runLinePushes({ env: v3Env, transport: capture, origin, resolver: async () => request });
    assert.equal(capture.calls.length, 1);
    assert.equal((await db.query("SELECT attempt_count FROM app.b033_push_reservations WHERE claim_id=$1", [d.claim_id])).rows[0].attempt_count, 1);
  });
}

for (const mode of ["failed", "timeout"] as const) olderTest(`PLT-55 H1 direct late Email after ${mode} without fallback pointers`, async () => {
  const d = await capturedHandoff(mode, true);
  if (mode === "timeout") await expireCapturedHandoff();
  await db.query("UPDATE contacts SET email='later@example.invalid' WHERE id=$1", [rent.contact]);
  const email = (await db.query("SELECT app.b120_email($1,$2,true,'line_unavailable') id", [ORG_ID, d.recipient_id])).rows[0].id;
  assert.ok(email);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b033_push_fallbacks WHERE claim_id=$1", [d.claim_id])).rows[0].n, 0);
  const quiet = await quietGate(), run = randomUUID();
  const [plan] = await maintenance(settle, run, quiet);
  assert.equal(plan.result, "would_settle", "LINE_DRAIN_LATE_EMAIL");
  await db.query("UPDATE app.b120_handoff_deliveries SET reason='line_failed' WHERE claim_id=$1", [d.claim_id]);
  assert.equal((await maintenance(settle, run, quiet, plan))[0].code, "conflict");
  await db.query("UPDATE app.b120_handoff_deliveries SET reason='line_unavailable' WHERE claim_id=$1", [d.claim_id]);
  await db.query("UPDATE app.b120_handoff_deliveries SET email_attempt_id=NULL WHERE claim_id=$1", [d.claim_id]);
  assert.equal((await maintenance(settle, run, quiet, plan))[0].code, "conflict");
  await db.query("UPDATE app.b120_handoff_deliveries SET email_attempt_id=$2 WHERE claim_id=$1", [d.claim_id, email]);
  await proveApply(settle, quiet, ["deliveries"]);
  const report = await census(quiet);
  assert.equal(report.lanes.handoff.gate_pending, 0);
  assert.equal(report.queued_fallback_email, 1);
  assert.equal((await handoffRows("payment_confirmed"))[0].email_attempt_id, email);
});

// Spec-Change: docs/design/line-pending-drain.md#why-old-workers-matter
async function boundRace(c: Client) {
  await c.query("SET LOCAL statement_timeout='10s'");
  await c.query("SET LOCAL lock_timeout='2s'");
}

async function competingDrain(worker: Client, run: string, quiet: Date, plan: Plan) {
  const pid = (await worker.query("SELECT pg_backend_pid() pid")).rows[0].pid;
  // Read the raw PostgreSQL message here. svc would redact it.
  await db.query("BEGIN");
  try {
    await asApiRole(db, "service_role");
    await verifyRun(db, run);
    await boundRace(db);
    const other = await db.query("SELECT pg_backend_pid() pid,set_config('app.active_org_id',$1,true)", [ORG_ID]);
    assert.notEqual(other.rows[0].pid, pid);
    const result = await db.query<Plan>("SELECT * FROM app.line_drain_handoff($1,$2,$3,$4,false,$5)",
      [ORG_ID, run, quiet, [plan.item_ref], plan.plan_digest]);
    await db.query("COMMIT");
    return result.rows[0];
  } catch (error) { await db.query("ROLLBACK"); throw error; }
}

test("PLT-55 H3 lock 33 excludes a second session's real apply", async () => {
  const { request, authorize } = await preparedHandoff();
  const quiet = await quietGate(), run = randomUUID();
  const [plan] = await maintenance(drain, run, quiet);
  assert.equal(plan.result, "would_drain");
  // Hold only the dispatcher's claim lock. The settings SHARE lock would
  // prevent the other backend from even reaching the claim check.
  await svc(null, async c => {
    await boundRace(c);
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,33))", [request.claimId]);
    await assert.rejects(competingDrain(c, run, quiet, plan), { code: "55P03", message: "LINE claim busy" });
  });
  const capture = createCapturedLineTransport({ mode: "accepted" });
  const result = await dispatchLinePush(request, capture, v3Env, { fallbackGateway: "b120", authorize });
  assert.equal(result.status, "skipped");
  assert.equal(capture.calls.length, 0);
  assert.equal((await db.query("SELECT FROM public.audit_log WHERE request_id=$1", [run])).rowCount, 0);
  await proveApply(drain, quiet, ["b120_handoff_deliveries", "notifications"]);
});

test("PLT-55 H3 old Worker begins while closed, resumes after drain and reopening inside its deadline", async () => {
  const { d, request } = await preparedHandoff();
  // quietGate ages created_at, leaving scheduled_for (the later B-033 clock) intact.
  const quiet = await quietGate(), run = randomUUID();
  const [plan] = await maintenance(drain, run, quiet);
  assert.equal(plan.result, "would_drain");
  const { load } = await import("./line/test-first-release-events");
  const { handoffTransaction } = await import("./line/handoff-policy");
  const capture = createCapturedLineTransport({ mode: "accepted" });
  let transactions = 0, authorized = false, refusal: unknown;
  let drained: Awaited<ReturnType<typeof snapshot>> | undefined, unchanged: string[] | undefined;
  // Pause the real decision transaction immediately after BEGIN, before
  // quota.context reads the gate. The second transaction is the real fallback.
  const worker = load<typeof import("./line/quota")>("line/quota", {
    "./handoff-policy": { handoffTransaction: () => (_: null, fn: (c: Client) => Promise<unknown>) =>
      handoffTransaction(v3Env)(null, async c => {
        await boundRace(c);
        if (++transactions === 1) {
          const applied = await competingDrain(c, run, quiet, plan);
          assert.equal(applied.result, "drained");
          await db.query("BEGIN");
          try {
            await boundRace(db);
            await flag("line_push");
            await allowContacts([rent.contact]);
            drained = await snapshot();
            unchanged = await unaffected();
            await db.query("COMMIT");
          } catch (error) { await db.query("ROLLBACK"); throw error; }
        }
        try { return await fn(c); } catch (error) { refusal = error; throw error; }
      }) },
  });
  const result = await worker.dispatchLinePush(request, capture, v3Env, { fallbackGateway: "b120", authorize: async c => {
    const row = (await c.query(`SELECT app.b120_authorized($1,$2,true) ok, status,
      now()<greatest(created_at,scheduled_for)+interval '5 minutes' live
      FROM public.notifications WHERE org_id=$1 AND id=$3`, [ORG_ID, d.recipient_id, request.notificationId])).rows[0];
    assert.deepEqual(row, { ok: true, status: "cancelled", live: true });
    authorized = true;
    return "ok";
  } });
  assert.equal(authorized, true);
  assert.match(String(refusal), /Notification unavailable/, "LINE_DRAIN_CANCELLED_RESERVE");
  assert.equal((refusal as { code: string }).code, "22023");
  assert.equal(transactions, 2);
  assert.deepEqual(result, { status: "disabled" });
  assert.equal(capture.calls.length, 0);
  assert.deepEqual(await snapshot(), drained);
  assert.deepEqual(await unaffected(), unchanged);
  const [owner] = await handoffRows("payment_confirmed");
  assert.deepEqual([owner.status, owner.reason, owner.email_attempt_id], ["suppressed", "operator_drain", null]);
  const policy = JSON.stringify(SHARED_FIRST_RELEASE_LINE_EVENTS);
  await db.query("BEGIN");
  try {
    await boundRace(db);
    await db.query("SELECT set_config('app.f14_line_events',$1,true)", [policy]);
    assert.equal((await db.query("SELECT FROM app.f14_b120_pending($1,true,100) WHERE claim_id=$2",
      [ORG_ID, d.claim_id])).rowCount, 0);
    assert.equal((await db.query("SELECT FROM app.b120_pending_line($1,true,ARRAY['payment_confirmed'],100,$2) WHERE claim_id=$3",
      [ORG_ID, policy, d.claim_id])).rowCount, 0);
  } finally { await db.query("ROLLBACK"); }
});

test("PLT-55 rollout proof is external even at clear=true and every apply requires the verified run", async () => {
  const { d } = await preparedHandoff();
  const quiet = await quietGate(), run = randomUUID();
  const [plan] = await maintenance(drain, run, quiet);
  assert.equal(plan.result, "would_drain");
  assert.equal((await census(quiet)).clear, false);
  for (const proof of [null, randomUUID(), run]) {
    await db.query("BEGIN");
    try {
      await asApiRole(db, "service_role");
      await db.query("SELECT set_config('app.active_org_id',$1,true)", [ORG_ID]);
      if (proof) await verifyRun(db, proof);
      if (proof === run) await db.query("SET LOCAL statement_timeout=0");
      for (const op of [drain, drainRent, settle]) {
        await db.query("SAVEPOINT rollout");
        await assert.rejects(db.query(`SELECT * FROM app.${op}($1,$2,$3,$4,false,$5)`,
          [ORG_ID,run,quiet,[plan.item_ref],plan.plan_digest]), { code: "55000" });
        await db.query("ROLLBACK TO SAVEPOINT rollout");
      }
    } finally { await db.query("ROLLBACK"); }
  }
  for (const enabled of [true, "false", false, null]) {
    await db.query("UPDATE public.platform_settings SET key='fixture-'||gen_random_uuid() WHERE key='owner_payment_reminders'");
    if (enabled !== null) await db.query("INSERT INTO public.platform_settings(key,value) VALUES('owner_payment_reminders',$1)",
      [JSON.stringify({ enabled })]);
    await assert.rejects(maintenance(drain, run, quiet, plan), { cause: { code: "55000" } });
  }
  assert.equal((await db.query("SELECT FROM public.audit_log WHERE request_id=$1", [run])).rowCount, 0);
  const verified = await quietGate();
  await proveApply(drain, verified, ["b120_handoff_deliveries", "notifications"]);
  const report = await census(verified);
  assert.equal(report.clear, true);
  assert.equal(report.worker_verification, "external_required");
  assert.equal(report.old_invocations_ended, null);
  assert.equal(report.worker_version, null);
  // After reopening, an obsolete worker's recipient-only predicate still
  // passes. The new hook refuses and the old mark cannot manufacture success.
  await flag("line_push");
  await svc(null, async c => {
    await c.query("SELECT set_config('app.active_org_id',$1,true)", [ORG_ID]);
    assert.deepEqual((await c.query(`SELECT app.b120_authorized($1,$2,true) prior,
      app.b120_line_authorized($1,$2,$3,true) current_hook`, [ORG_ID,d.recipient_id,d.claim_id])).rows,
    [{ prior: true, current_hook: false }]);
    await c.query("SELECT app.b120_sent($1,$2)", [ORG_ID,d.claim_id]);
  });
  assert.equal((await handoffRows("payment_confirmed"))[0].reason, "operator_drain");
});

test("PLT-55 reserved, running, lineage and expiry_evidence block preview and stale approved apply", async () => {
  const d = await capturedHandoff("timeout", true);
  const quiet = await quietGate(), run = randomUUID();
  const [plan] = await maintenance(settle, run, quiet);
  assert.equal(plan.result, "would_settle");
  for (const [code, mutation] of [
    ["reserved", "UPDATE app.b033_push_reservations SET status='reserved',attempt_count=0,started_at=NULL,has_unknown=false WHERE claim_id=$1"],
    ["running", "UPDATE public.notifications SET status='running' WHERE id=$1"],
    ["lineage", "UPDATE public.notifications SET dedupe_key='b120:'||gen_random_uuid() WHERE id=$1"],
    ["expiry_evidence", `UPDATE app.b033_push_reservations SET status='expired' WHERE claim_id=$1`],
  ]) {
    await db.query("BEGIN");
    try {
      await db.query(mutation, [code === "running" || code === "lineage" ? d.notification_id : d.claim_id]);
      if (code === "expiry_evidence") {
        await db.query("UPDATE app.b120_handoff_deliveries SET status='withheld' WHERE claim_id=$1", [d.claim_id]);
        await db.query("UPDATE public.deliveries SET status='failed',error='unproven' WHERE b033_claim_id=$1", [d.claim_id]);
      }
      const before = await snapshot();
      await verifyRun(db, run);
      await asApiRole(db, "service_role");
      await db.query("SELECT set_config('app.active_org_id',$1,true)", [ORG_ID]);
      for (const dry of [true, false]) {
        // Invalid lineage also orphans the notice and reservation, so the
        // whole-org gate must reject apply before looking up a target.
        if (!dry && code === "lineage") {
          await db.query("SAVEPOINT orphan");
          await assert.rejects(db.query("SELECT * FROM app.line_settle_uncertain($1,$2,$3,$4,false,$5)",
            [ORG_ID,run,quiet,[plan.item_ref],plan.plan_digest]), { code: "55000", message: /unattributed/ });
          await db.query("ROLLBACK TO SAVEPOINT orphan");
          continue;
        }
        const r = (await db.query("SELECT * FROM app.line_settle_uncertain($1,$2,$3,$4,$5,$6)",
          [ORG_ID,run,quiet,[plan.item_ref],dry,dry ? null : plan.plan_digest])).rows[0];
        assert.deepEqual([r.result, r.code, r.plan_digest, r.audit_id], ["blocked", code, null, null]);
      }
      await db.query("RESET ROLE");
      assert.deepEqual(await snapshot(), before);
    } finally { await db.query("ROLLBACK"); }
  }
});

test("PLT-55 suppression still fences a retryable unknown after preferences reopen", async () => {
  const { request, authorize } = await preparedHandoff();
  const capture = createCapturedLineTransport({ mode: "timeout" });
  const dispatch = () => dispatchLinePush(request, capture, v3Env, { authorize, fallbackGateway: "b120" });
  assert.equal((await dispatch()).status, "unknown");
  await db.query(`INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,principal_id,handoff_result)
    VALUES($1,'tenant',$2,$3,false)`, [ORG_ID, rent.contact, rent.user]);
  await db.query("SELECT * FROM app.f14_suppress_handoff_queue($1,true,$2::jsonb)",
    [ORG_ID, JSON.stringify(SHARED_FIRST_RELEASE_LINE_EVENTS)]);
  await db.query("UPDATE app.b120_handoff_preferences SET handoff_result=true WHERE org_id=$1", [ORG_ID]);
  const [row] = await durableAttempt();
  assert.deepEqual([row.owner, row.reservation, row.delivery], ["suppressed", "unknown", "queued"]);
  assert.equal((await dispatch()).status, "skipped");
  assert.equal(capture.calls.length, 1);
  assert.deepEqual(await durableAttempt(), [row]);
});

test("G4 a newly deferred B-028 LINE attempt prevents an otherwise approved drain", async () => {
  await preparedRent();
  const quiet = await quietGate(), run = randomUUID();
  const [plan] = await maintenance(drainRent, run, quiet);
  assert.equal(plan.result, "would_drain");
  await db.query("SELECT app.b028_delivery_enqueue($1,'line_notification',gen_random_uuid(),'test','line')", [ORG_ID]);
  const before = await snapshot();
  await assert.rejects(maintenance(drainRent, run, quiet, plan), { cause: { code: "55000" } });
  assert.deepEqual(await snapshot(), before);
});

test("PLT-55 inconsistent success cannot override operator decisions or missing LINE evidence", async () => {
  const d = await capturedHandoff("accepted");
  const quiet = await quietGate();
  for (const reason of ["operator_settle", "operator_drain", "repair_handoff_stale"]) {
    await db.query("UPDATE app.b120_handoff_deliveries SET status='suppressed',reason=$2 WHERE claim_id=$1", [d.claim_id, reason]);
    if (reason === "repair_handoff_stale") {
      await db.query("UPDATE public.deliveries SET sent_at=NULL WHERE b033_claim_id=$1", [d.claim_id]);
    }
    await svc(null, c => c.query("SELECT app.b120_sent($1,$2)", [ORG_ID, d.claim_id]));
    assert.equal((await handoffRows("payment_confirmed"))[0].reason, reason);
    const code = reason === "repair_handoff_stale" ? "conflict" : "operator_send_incident";
    const [preview] = await maintenance(settle, randomUUID(), quiet);
    assert.deepEqual([preview.result, preview.code], ["blocked", code]);
    const report = await census(quiet);
    assert.equal(report.blockers[code], 1);
    assert.equal(report.clear, false);
  }
});
