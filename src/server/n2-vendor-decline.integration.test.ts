import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { brandRepairList, brandRepairPanel } from "./b057-repairs";
import { decideVendorCase } from "./b105-vendor-case";
import { recordProxyAcceptance } from "./b119-vendor-acceptance";
import { staffRepairTurns } from "./b3-repair-turns";
import { loadTicketRelay } from "./b3-ticket-relay";
import { todayRepairRows } from "./b3-today-repairs";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { approveVendorSharing, dispatchVendor, revokeVendorJob } from "./vendor-repair";

// MGT-150-AC1/AC3, MGT-149-AC5, MGT-116 / MGT-112. Synthetic disposable clone only.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
let manager: Session, maintenance: Session, other: Session, vendorId: string;

async function staff(role: "manager" | "maintenance" | "admin"): Promise<Session> {
  const userId = role === "admin" ? USERS.coastAdmin : USERS[role], sessionId = randomUUID();
  const orgId = role === "admin" ? ORG2_ID : ORG_ID;
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
    [sessionId, userId, randomBytes(32).toString("hex")]);
  return { role, sessionId, userId, kind: "staff", orgId, liveOrgId: orgId, environment: "live",
    name: "", email: "", locale: "zh-TW", calendar: "gregorian", leaseId: null };
}

async function flags(approvals: boolean, dispatch: boolean) {
  const gates = { vendor_job_v3: true, vendor_link: true, vendor_proxy_acceptance: true, repair_approvals: approvals, daily_ops_panel: true };
  for (const [key, enabled] of Object.entries(gates)) {
    await db.query(`INSERT INTO public.platform_settings(key,value) VALUES($1,$2::jsonb)
      ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [key, JSON.stringify({ enabled, allowed_org_ids: [ORG_ID] })]);
  }
  await db.query("UPDATE public.organizations SET plan_tier='beta',feature_flags=feature_flags||$2::jsonb WHERE id=$1",
    [ORG_ID, JSON.stringify({ ...gates, brand_v2: true, brand_v3: true, vendor_dispatch: dispatch })]);
  assert.deepEqual((await db.query("SELECT app.b013_approvals_enabled($1) approvals,app.vendor_dispatch_enabled($1) dispatch", [ORG_ID])).rows[0],
    { approvals, dispatch });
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
  manager = await staff("manager");
  maintenance = await staff("maintenance");
  other = await staff("admin");
  await db.query("UPDATE public.organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1",
    [ORG2_ID, JSON.stringify({ brand_v2: true, brand_v3: true })]);
  vendorId = (await db.query(`INSERT INTO public.contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade)
    VALUES($1,true,'Synthetic vendor','+886900000119','plumbing') RETURNING id`, [ORG_ID])).rows[0].id;
});

test.after(async () => {
  try { await db?.end(); } finally { await clone?.cleanup(); }
});

async function newTicket() {
  await flags(false, true);
  return (await db.query(`INSERT INTO public.maintenance_tickets(org_id,property_id,ticket_number,title,status)
    SELECT $1,id,(SELECT coalesce(max(ticket_number),0)+1 FROM public.maintenance_tickets WHERE org_id=$1),'Synthetic repair','open'
    FROM public.properties WHERE org_id=$1 AND archived_at IS NULL ORDER BY id LIMIT 1 RETURNING id`, [ORG_ID])).rows[0].id as string;
}

async function dispatch(ticket: string) {
  const { jobId, url } = await dispatchVendor(manager, ticket, { vendorId, vendorName: "", vendorPhone: "", contactWindow: "Mon" }, "http://127.0.0.1");
  await approveVendorSharing(manager, ticket, jobId, { description: "Synthetic repair", attachmentIds: [] });
  return { jobId, token: new URL(url).pathname.split("/").at(-1)! };
}

const decide = (token: string, reason: string | null) => decideVendorCase(token, {
  requestId: randomUUID(), decision: reason ? "declined" : "accepted", agreedOn: null, reason,
});

async function check(ticket: string, expected: boolean, reason: string) {
  const snapshot = await staffRepairTurns(manager, { ticketId: ticket });
  const relay = await loadTicketRelay(manager, ticket);
  const today = await todayRepairRows(manager);
  const list = await brandRepairList(manager);
  const panel = await brandRepairPanel(manager, ticket, "progress");
  assert.ok(snapshot.state === "ready" && snapshot.detail && "rule" in snapshot.detail);
  assert.ok(relay.state === "ready" && relay.view === "estimate");
  assert.ok(today.state === "ready" && list.state === "ready" && panel.state === "ready");
  const row = list.rows.find(r => r.id === ticket);
  const matter = [...today.mine, ...today.others].find(m => m.ticketId === ticket);
  assert.ok(row && matter);
  assert.equal(snapshot.detail.jobDeclined === true, expected);
  assert.equal(relay.relay.why === "blocked_declined", expected);
  assert.equal(matter.why === "declined", expected);
  assert.equal(row.bucket, expected ? "dispatch" : "progress");
  assert.equal(panel.dispatchable, expected);
  if (expected) {
    assert.deepEqual([relay.relay.now?.party, relay.relay.now?.step, relay.relay.lead?.kind], ["m", "dispatch", "declined"]);
    assert.ok(today.mine.some(m => m.ticketId === ticket && m.step === "dispatch"));
    assert.deepEqual([row.handler, panel.handler, panel.kind], [null, null, "dispatch"]);
  }
  assert.ok(!JSON.stringify([snapshot, relay, today, list, panel]).includes(reason));
  return snapshot.detail;
}

for (const proxy of [false, true]) test(`N2 ${proxy ? "proxy" : "direct"} decline respects all approval and dispatch combinations`, async () => {
  const ticket = await newTicket(), { jobId, token } = await dispatch(ticket), reason = randomUUID();
  if (proxy) assert.equal((await recordProxyAcceptance(manager, { ticketId: ticket, jobId, requestId: randomUUID(),
    source: "phone", note: null, agreedOn: null })).status, "recorded");
  const publicFacts = async () => {
    const turns = await staffRepairTurns(maintenance, { ticketId: ticket });
    const list = await brandRepairList(maintenance);
    const panel = await brandRepairPanel(maintenance, ticket, "progress");
    assert.ok(turns.state === "ready" && turns.projection === "maintenance" && turns.detail?.holder === null);
    assert.ok(list.state === "ready" && !list.canDispatch && panel.state === "ready" && panel.kind === "progress");
    return [turns, list, panel];
  };
  const before = await publicFacts();
  assert.deepEqual(await decide(token, reason), { status: "recorded", decision: "declined", replayed: false });
  const after = await publicFacts();
  assert.deepEqual(after, before);
  assert.doesNotMatch(JSON.stringify(after), /jobDeclined|declinedJobId|decline_reason/);
  assert.ok(!JSON.stringify(after).includes(reason));
  assert.deepEqual(await brandRepairPanel(maintenance, ticket, "dispatch"), { state: "forbidden" });
  assert.equal((await loadTicketRelay(other, ticket)).state, "forbidden");
  assert.deepEqual(await brandRepairPanel(other, ticket, "dispatch"), { state: "not_found" });
  const outside = await brandRepairList(other);
  assert.ok(outside.state === "ready" && !outside.rows.some(r => r.id === ticket));
  const acl = await db.query(`SELECT has_function_privilege('anon',oid,'EXECUTE') anon,
    has_function_privilege('authenticated',oid,'EXECUTE') auth,has_function_privilege('service_role',oid,'EXECUTE') svc
    FROM pg_catalog.pg_proc WHERE oid='app.b3_staff_repair_turns(uuid,uuid,text,uuid,uuid,uuid,text,jsonb,integer)'::regprocedure`);
  assert.deepEqual(acl.rows, [{ anon: false, auth: false, svc: true }]);
  const clock = (await db.query(`SELECT decided_at,superseded_at,acceptance_origin,
    EXISTS(SELECT 1 FROM app.b013_repair_appointments WHERE repair_vendor_job_id=$1 AND event_kind='vendor_rejected') rejected
    FROM app.b105_vendor_job_decisions WHERE vendor_job_id=$1`, [jobId])).rows[0];
  assert.equal(clock.acceptance_origin, proxy ? "staff_proxy" : "vendor_direct");
  assert.equal(clock.rejected, false);
  for (const approvals of [false, true]) for (const enabled of [true, false]) {
    await flags(approvals, enabled);
    const detail = await check(ticket, enabled, reason);
    if (enabled) {
      assert.equal(detail.rule, approvals ? "R8-blocked" : "R6");
      assert.equal(detail.declinedJobId, jobId);
      assert.equal(Date.parse(detail.since!), (proxy ? clock.superseded_at : clock.decided_at).getTime());
    } else assert.ok(!("declinedJobId" in detail));
  }
});

test("N2 conflicting accept is not recorded, revocation and a subsequent accepted job clear the notice", async () => {
  const ticket = await newTicket(), first = await dispatch(ticket), reason = randomUUID();
  assert.equal((await decide(first.token, reason)).status, "recorded");
  assert.equal((await decide(first.token, null)).status, "rejected_conflict");
  await check(ticket, true, reason);
  await revokeVendorJob(manager, ticket, first.jobId);
  await check(ticket, false, reason);
  const next = await dispatch(ticket);
  await check(ticket, false, reason);
  assert.deepEqual(await decide(next.token, null), { status: "recorded", decision: "accepted", replayed: false });
  assert.equal((await check(ticket, false, reason)).rule, "R7b");
});

test("N2 the drawer's dispatch replaces a directly declined job without a separate revoke", async () => {
  const ticket = await newTicket(), first = await dispatch(ticket), reason = randomUUID();
  assert.equal((await decide(first.token, reason)).status, "recorded");
  const panel = await brandRepairPanel(manager, ticket, "dispatch");
  assert.ok(panel.state === "ready" && panel.jobDeclined === true && panel.dispatchable === true);
  const replacement = (await db.query(`INSERT INTO public.contacts(org_id,is_vendor,display_name,phone_e164,vendor_trade)
    VALUES($1,true,'Synthetic replacement','+886900000120','plumbing') RETURNING id`, [ORG_ID])).rows[0].id;
  const next = await dispatchVendor(manager, ticket, { vendorId: replacement, vendorName: "", vendorPhone: "", contactWindow: "Mon" }, "http://127.0.0.1");
  assert.deepEqual((await db.query("SELECT id,active,revoked_at IS NOT NULL AS revoked,vendor_contact_id FROM public.repair_vendor_jobs WHERE ticket_id=$1 ORDER BY active", [ticket])).rows, [
    { id: first.jobId, active: false, revoked: true, vendor_contact_id: vendorId },
    { id: next.jobId, active: true, revoked: false, vendor_contact_id: replacement },
  ]);
  await check(ticket, false, reason);
});
