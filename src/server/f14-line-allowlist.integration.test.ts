// F14 / Round 53 AC14. Disposable clone only; no real transport or provider credentials.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { svc } from "./db";
import { dispatchLinePush, expireLinePushes } from "./line/quota";
import { runLineRepairPushes } from "./line/repair-push";
import { runHandoffPushes } from "./line/handoff-pushes";
import { createCapturedLineTransport } from "./line/transport";
import { createCaptureAdapter, enqueueDelivery, runDeliveryAttempts } from "./notification-delivery";
const FIRST_RELEASE_LINE_DENIED = "first_release_event_denied";

let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
let org: string, contact: string, channel: string;
const env = { LINE_PLATFORM_ENABLED: "true", LINE_PUSH_QUOTA_GUARD: "true" };

async function flag(key: string) {
  await db.query(`INSERT INTO public.platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [key, org]);
  await db.query("UPDATE public.organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [org, key]);
}
test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  org = (await db.query("INSERT INTO public.organizations(name,country_code,default_currency) VALUES('F14 local','TW','TWD') RETURNING id")).rows[0].id;
  for (const key of ["line_platform", "line_push", "notification_delivery_v2"]) await flag(key);
  contact = (await db.query("INSERT INTO public.contacts(org_id,is_tenant,display_name) VALUES($1,true,'F14 local') RETURNING id", [org])).rows[0].id;
  channel = (await db.query(`INSERT INTO public.line_channels(org_id,mode,display_name,line_provider_id,messaging_channel_id,
    messaging_channel_secret_ref,messaging_access_token_ref) VALUES($1,'org_owned','F14 local','fixture',$2,'fixture','fixture') RETURNING id`,
    [org, randomUUID()])).rows[0].id;
  await db.query("UPDATE public.organizations SET line_channel_id=$2 WHERE id=$1", [org, channel]);
});
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

test("F14 a LINE send for a kind outside the first-release allowlist is refused and durably suppressed once", async () => {
  const notification = (await db.query(`INSERT INTO public.notifications(org_id,recipient_contact_id,event_type,template_key,locale)
    VALUES($1,$2,'handover_published','fixture','en') RETURNING id`, [org, contact])).rows[0].id;
  const claim = randomUUID();
  const transport = createCapturedLineTransport({ mode: "accepted" });
  const request = { orgId: org, notificationId: notification, claimId: claim, channelId: channel, persona: "tenant" as const,
    to: "", identityPepper: "", messages: [{ type: "text" as const, text: "fixture" }] };
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await dispatchLinePush(request, transport, env);
    assert.equal(result.status, "suppressed", "F14 prohibited event was not terminally suppressed");
  }
  assert.equal(transport.calls.length, 0);
  const evidence = (await db.query(`SELECT channel,status,error,counts_toward_quota FROM public.deliveries
    WHERE org_id=$1 AND b033_claim_id=$2`, [org, claim])).rows;
  assert.deepEqual(evidence, [{ channel: "line", status: "skipped", error: FIRST_RELEASE_LINE_DENIED, counts_toward_quota: false }]);
  assert.equal((await db.query("SELECT status FROM public.notifications WHERE org_id=$1 AND id=$2", [org, notification])).rows[0].status, "cancelled");
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b033_push_reservations WHERE org_id=$1 AND claim_id=$2", [org, claim])).rows[0].n, 0);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b028_delivery_attempts WHERE org_id=$1 AND source_id=$2", [org, notification])).rows[0].n, 0);
  await assert.rejects(svc(null, async c => {
    await c.query("SELECT set_config('app.active_org_id',$1,true)", [randomUUID()]);
    await c.query("SELECT app.f14_suppress_line_claim($1,$2,$3)", [org, claim, notification]);
  }), { code: "42501" });
});

test("F14 generic LINE attempt becomes terminal with one suppression event and no retry", async () => {
  const attempt = await enqueueDelivery(org, "future_event", randomUUID(), "contact:fixture", "line");
  const transport = createCaptureAdapter("line");
  assert.equal(await runDeliveryAttempts(org, transport, 10, { env }), 1);
  assert.equal(await runDeliveryAttempts(org, transport, 10, { env }), 0);
  assert.equal(transport.captures.length, 0);
  assert.deepEqual((await db.query("SELECT status,attempt,failure_code FROM app.b028_delivery_attempts WHERE org_id=$1 AND id=$2", [org, attempt])).rows,
    [{ status: "failed", attempt: 1, failure_code: FIRST_RELEASE_LINE_DENIED }]);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b028_delivery_attempt_events WHERE org_id=$1 AND attempt_id=$2 AND failure_code=$3",
    [org, attempt, FIRST_RELEASE_LINE_DENIED])).rows[0].n, 1);
});

test("F14 suppression gateways are service-only and use a pinned search path", async () => {
  for (const signature of ["app.f14_suppress_line_claim(uuid,uuid,uuid)", "app.f14_suppress_repair_queue(uuid,jsonb)",
    "app.f14_suppress_handoff_queue(uuid,boolean,jsonb)", "app.f14_suppress_expiring_pushes(uuid,jsonb)",
    "app.f14_b120_pending(uuid,boolean,integer)", "app.f14_email_fallback_scope(uuid,uuid,text)", "app.f14_suppress_delivery_attempt(uuid,uuid,text)"]) {
    const result = (await db.query(`SELECT has_function_privilege('anon',$1,'EXECUTE') anon,
      has_function_privilege('authenticated',$1,'EXECUTE') authenticated,
      has_function_privilege('service_role',$1,'EXECUTE') service,prosecdef,
      proconfig FROM pg_proc WHERE oid=$1::regprocedure`, [signature])).rows[0];
    assert.equal(result.anon, false);
    assert.equal(result.authenticated, false);
    assert.equal(result.service, true);
    assert.equal(result.prosecdef, true);
    assert.ok(result.proconfig.includes("search_path=pg_catalog, pg_temp"));
  }
});

test("F14 aged B038 approval is closed before the SQL claim's Email expiry path", async () => {
  await flag("line_repair_push");
  const owner = (await db.query("INSERT INTO public.contacts(org_id,is_owner,display_name) VALUES($1,true,'F14 owner') RETURNING id", [org])).rows[0].id;
  const notice = (await db.query(`INSERT INTO public.notifications(org_id,recipient_contact_id,event_type,template_key,locale,payload)
    VALUES($1,$2,'b038_repair','line_repair.approval_requested','en','{"kind":"approval_requested"}') RETURNING id`, [org, owner])).rows[0].id;
  await db.query(`INSERT INTO app.b038_repair_pushes(notification_id,org_id,source_kind,source_id,ticket_id,version_id,persona,recipient_contact_id,created_at)
    VALUES($1,$2,'approval_requested',$3,$4,$5,'owner',$6,now()-interval '10 minutes')`, [notice, org, randomUUID(), randomUUID(), randomUUID(), owner]);
  const transport = createCapturedLineTransport({ mode: "accepted" });
  const deps = { env, transport, resolveTarget: async () => { assert.fail("F14 resolver reached for an aged denial"); } };
  const result = await runLineRepairPushes(org, deps);
  assert.deepEqual(result.results.map(row => row.status), ["suppressed"]);
  assert.deepEqual((await runLineRepairPushes(org, deps)).results, []);
  assert.equal(transport.calls.length, 0);
  assert.deepEqual((await db.query("SELECT state,outcome,reason FROM app.b038_repair_pushes WHERE org_id=$1 AND notification_id=$2", [org, notice])).rows,
    [{ state: "done", outcome: "withheld", reason: FIRST_RELEASE_LINE_DENIED }]);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b028_delivery_attempts WHERE org_id=$1 AND source_id=$2", [org, notice])).rows[0].n, 0);
  assert.equal((await db.query("SELECT count(*)::int n FROM public.deliveries WHERE org_id=$1 AND notification_id=$2 AND error=$3", [org, notice, FIRST_RELEASE_LINE_DENIED])).rows[0].n, 1);
});

test("F14 older uncertain reservation cannot create a LINE-triggered Email fallback at expiry", async () => {
  const owner = (await db.query("INSERT INTO public.contacts(org_id,is_owner,display_name) VALUES($1,true,'F14 owner') RETURNING id", [org])).rows[0].id;
  const notice = (await db.query(`INSERT INTO public.notifications(org_id,recipient_contact_id,event_type,template_key,locale)
    VALUES($1,$2,'repair_approval_requested','fixture','en') RETURNING id`, [org, owner])).rows[0].id;
  const period = (await db.query("SELECT date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date::text AS period")).rows[0].period;
  const claim = randomUUID();
  await db.query("INSERT INTO public.line_push_usage(line_channel_id,period_month,pushed_count,reserved_count) VALUES($1,$2,0,1)", [channel, period]);
  await db.query("INSERT INTO app.b033_org_push_budgets(line_channel_id,org_id,period_month,budget,reserved) VALUES($1,$2,$3,180,1)", [channel, org, period]);
  await db.query(`INSERT INTO app.b033_push_reservations(claim_id,line_channel_id,org_id,notification_id,period_month,status,attempt_count,has_unknown,notification_deadline)
    VALUES($1,$2,$3,$4,$5,'unknown',1,true,now()-interval '1 second')`, [claim, channel, org, notice, period]);
  await expireLinePushes(org, env);
  await expireLinePushes(org, env);
  assert.deepEqual((await db.query("SELECT status,has_unknown,fallback_claim_id FROM app.b033_push_reservations WHERE org_id=$1 AND claim_id=$2", [org, claim])).rows,
    [{ status: "expired", has_unknown: true, fallback_claim_id: null }]);
  assert.equal((await db.query("SELECT reserved_count FROM public.line_push_usage WHERE line_channel_id=$1 AND period_month=$2", [channel, period])).rows[0].reserved_count, 1);
  assert.deepEqual((await db.query("SELECT channel,status,error FROM public.deliveries WHERE org_id=$1 AND b033_claim_id=$2", [org, claim])).rows,
    [{ channel: "line", status: "failed", error: FIRST_RELEASE_LINE_DENIED }]);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b028_delivery_attempts WHERE org_id=$1 AND source_id=$2", [org, notice])).rows[0].n, 0);
});

test("F14 earlier LINE fallback Email is terminally suppressed before adapter delivery", async () => {
  const notice = (await db.query(`INSERT INTO public.notifications(org_id,recipient_contact_id,event_type,template_key,locale)
    VALUES($1,$2,'handover_published','fixture','en') RETURNING id`, [org, contact])).rows[0].id;
  const attempt = await enqueueDelivery(org, "line_notification", notice, "contact:fixture", "email");
  const transport = createCaptureAdapter("email");
  assert.equal(await runDeliveryAttempts(org, transport, 10, { env }), 1);
  assert.equal(await runDeliveryAttempts(org, transport, 10, { env }), 0);
  assert.equal(transport.captures.length, 0);
  assert.deepEqual((await db.query("SELECT status,attempt,failure_code FROM app.b028_delivery_attempts WHERE org_id=$1 AND id=$2", [org, attempt])).rows,
    [{ status: "failed", attempt: 1, failure_code: FIRST_RELEASE_LINE_DENIED }]);
});

test("F14 B120 owner claim suppresses even when its notification has not been rendered", async () => {
  await db.query("UPDATE public.organizations SET feature_flags=feature_flags||'{\"brand_v2\":true,\"brand_v3\":true}'::jsonb WHERE id=$1", [org]);
  await flag("handoff_notifications_v3");
  const owner = (await db.query("INSERT INTO public.contacts(org_id,is_owner,display_name) VALUES($1,true,'F14 owner') RETURNING id", [org])).rows[0].id;
  const property = (await db.query("INSERT INTO public.properties(org_id,name,country_code,currency,timezone) VALUES($1,'F14 local','TW','TWD','Asia/Taipei') RETURNING id", [org])).rows[0].id;
  const ticket = (await db.query(`INSERT INTO public.maintenance_tickets(org_id,ticket_number,property_id,category,priority,status,title,cost_bearer)
    VALUES($1,9001,$2,'plumbing','normal','open','F14 local','undecided') RETURNING id`, [org, property])).rows[0].id;
  const event = (await db.query(`INSERT INTO app.b120_handoff_events(org_id,kind,source_table,source_id,ticket_id)
    VALUES($1,'repair_approval_requested','b013_estimate_versions',$2,$3) RETURNING id`, [org, randomUUID(), ticket])).rows[0].id;
  const recipient = (await db.query(`INSERT INTO app.b120_handoff_recipients(org_id,event_id,persona,contact_id,preference_key)
    VALUES($1,$2,'owner',$3,'handoff_action') RETURNING id`, [org, event, owner])).rows[0].id;
  const claim = (await db.query("INSERT INTO app.b120_handoff_deliveries(org_id,recipient_id) VALUES($1,$2) RETURNING claim_id", [org, recipient])).rows[0].claim_id;
  const transport = createCapturedLineTransport({ mode: "accepted" });
  const deps = { env: { ...env, BRAND_V2: "true" }, transport, resolveRecipient: async () => { assert.fail("F14 resolver reached for a handoff denial"); } };
  assert.deepEqual((await runHandoffPushes(org, deps)).map(row => row.status), ["suppressed"]);
  assert.deepEqual(await runHandoffPushes(org, deps), []);
  assert.equal(transport.calls.length, 0);
  assert.deepEqual((await db.query("SELECT status,reason,notification_id,email_attempt_id FROM app.b120_handoff_deliveries WHERE org_id=$1 AND claim_id=$2", [org, claim])).rows,
    [{ status: "suppressed", reason: FIRST_RELEASE_LINE_DENIED, notification_id: null, email_attempt_id: null }]);
  // Simulate an older queued fallback of the same occurrence, before F14 existed.
  const attempt = await enqueueDelivery(org, "b120_handoff", recipient, "handoff:fixture", "email");
  await db.query("UPDATE app.b120_handoff_deliveries SET status='email',email_attempt_id=$3,reason='line_unavailable' WHERE org_id=$1 AND claim_id=$2", [org, claim, attempt]);
  const email = createCaptureAdapter("email");
  assert.equal(await runDeliveryAttempts(org, email, 10, { env: deps.env }), 1);
  assert.equal(await runDeliveryAttempts(org, email, 10, { env: deps.env }), 0);
  assert.equal(email.captures.length, 0);
  assert.deepEqual((await db.query("SELECT status,reason FROM app.b120_handoff_deliveries WHERE org_id=$1 AND claim_id=$2", [org, claim])).rows,
    [{ status: "suppressed", reason: FIRST_RELEASE_LINE_DENIED }]);
});
