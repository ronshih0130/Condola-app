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
import { noRecipientResolver, runLinePushes } from "./line/push-runner";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const env = { LINE_PLATFORM_ENABLED: "true", LINE_PUSH_QUOTA_GUARD: "true", LINE_LIVE_TRANSPORT: "true" };
const flags = ["line_platform", "line_push", "notification_delivery_v2", "line_rent_push",
  "rent_reminders_v2", "payment_results_v2", "line_repair_push", "line_dispatch_push",
  "line_tenant_portal", "line_owner_portal", "line_vendor_portal", "notification_center_v2",
  "handoff_notifications_v3", "handover_records", "repair_approvals"];
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
let channel: string, provider: string, rent: { contact: string; user: string; invoice: string; due: string };
const originalFetch = globalThis.fetch;
let fetchCalls = 0;

async function flag(key: string, on = true) {
  await db.query("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($3::text))) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, on, ORG_ID]);
  await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1", [ORG_ID,key,on]);
}
async function link() {
  const to = "U" + randomBytes(16).toString("hex"), identityPepper = randomBytes(32).toString("hex");
  await db.query("DELETE FROM line_account_links WHERE contact_id=$1", [rent.contact]);
  const identity = (await db.query(`INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona,friend_state)
    VALUES($1,$2,$3,'tenant',true) RETURNING id`, [channel,providerUserHash(provider,to,identityPepper),rent.user])).rows[0].id;
  await db.query(`INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status,linked_at,is_friend,login_identity_id,
    identity_verified_at,notification_opt_in,consented_at,consent_text_key,persona)
    VALUES($1,$2,$3,'linked',now(),true,$4,now(),true,now(),'line.binding.v1','tenant')`, [ORG_ID,rent.contact,channel,identity]);
  return { to, identityPepper };
}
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

test("B-137 phase 0 with enabled gates: legacy claim stays open and no Email or LINE work is written", async () => {
  await link();
  await schedule();
  assert.ok(await claimRentPushes(at(), env));
  const pending = await openClaims(at());
  assert.ok(pending.length > 0);

  // Populate the actual repair and dispatch queues using existing producers.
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
  const before = await snapshot(), transport = createCapturedLineTransport({ mode: "accepted" });
  const result = await runLinePushes({ env, transport, resolver: noRecipientResolver, now: at() });
  assert.equal(result.runners.length, 5);
  assert.ok(result.runners.every(r => r.skipped === "no_recipient_resolver"));
  assert.equal(transport.calls.length, 0);
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual(await openClaims(at()), pending);
});

test("B-137 phase 0: v3 LINE admission remains available; existing independent Email is untouched", async () => {
  await link();
  await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"brand_v2\":true,\"brand_v3\":true}'::jsonb WHERE id=$1", [ORG_ID]);
  await db.query("UPDATE contacts SET email=$2 WHERE id=$1", [rent.contact,"synthetic@example.invalid"]);
  const event = await schedule(-3);
  const pending = async () => (await db.query("SELECT * FROM app.b136_pending_line($1,$2,100)", [ORG_ID,at(-3).toISOString()])).rows;
  const admissions = await pending();
  assert.ok(admissions.length > 0);
  // A published handover creates B-120 pending work in the v3 organization.
  await db.query("SELECT set_config('app.b120_env_v2','true',false)");
  const lease = (await db.query("SELECT lease_id FROM invoices WHERE id=$1", [rent.invoice])).rows[0].lease_id;
  await db.query("INSERT INTO app.handover_records(org_id,lease_id,phase) VALUES($1,$2,'move_in') ON CONFLICT(org_id,lease_id,phase) DO NOTHING", [ORG_ID,lease]);
  const record = (await db.query("SELECT id FROM app.handover_records WHERE org_id=$1 AND lease_id=$2 AND phase='move_in'", [ORG_ID,lease])).rows[0].id;
  await db.query("INSERT INTO app.handover_versions(org_id,lease_id,record_id,revision,note,created_by) SELECT $1,$2,$3,coalesce(max(revision),0)+1,'',$4 FROM app.handover_versions WHERE record_id=$3", [ORG_ID,lease,record,USERS.admin]);
  const handoffs = async () => (await db.query("SELECT * FROM app.b120_pending($1,true,100)", [ORG_ID])).rows;
  const pendingHandoffs = await handoffs();
  assert.ok(pendingHandoffs.length > 0);
  assert.ok((await db.query("SELECT id FROM app.b136_rent_admissions WHERE event_id=$1 AND line_planned", [event])).rowCount);
  const before = await snapshot(), transport = createCapturedLineTransport({ mode: "accepted" });
  await runLinePushes({ env: { ...env, BRAND_V2: "true" }, transport, resolver: noRecipientResolver, now: at(-3) });
  assert.equal(transport.calls.length, 0);
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual(await pending(), admissions);
  assert.deepEqual(await handoffs(), pendingHandoffs);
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
