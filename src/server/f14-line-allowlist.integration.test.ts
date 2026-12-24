// F14 / Round 53 AC14. Disposable clone only; no real transport or provider credentials.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { svc } from "./db";
import { sqlStateForLog } from "./errors";
import { resetAndSeed } from "./seed";
import { ORG_ID, USERS } from "./ids";
import { submitEstimate } from "./repair-approval";
import { buildStoredConsent } from "./consent";
import type { Session } from "./types";
import { bindFirstReleaseLinePolicy, SHARED_FIRST_RELEASE_LINE_EVENTS } from "./line/first-release-events";
import { dispatchLinePush, expireLinePushes } from "./line/quota";
import { runLineRepairPushes } from "./line/repair-push";
import { runHandoffPushes } from "./line/handoff-pushes";
import { createCapturedLineTransport } from "./line/transport";
import { createCaptureAdapter, enqueueDelivery, runDeliveryAttempts } from "./notification-delivery";
const FIRST_RELEASE_LINE_DENIED = "first_release_event_denied";
const scopeDenied = (error: unknown) => sqlStateForLog(error) === "42501";

let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
let org: string, contact: string, channel: string;
const env = { LINE_PLATFORM_ENABLED: "true", LINE_PUSH_QUOTA_GUARD: "true" };
const originalFetch = globalThis.fetch;
let networkCalls = 0;

async function flag(key: string, targetOrg = org) {
  await db.query(`INSERT INTO public.platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [key, targetOrg]);
  await db.query("UPDATE public.organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [targetOrg, key]);
}
test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  globalThis.fetch = async () => { networkCalls++; throw new Error("F14 forbids real HTTP in integration fixtures"); };
  org = (await db.query("INSERT INTO public.organizations(name,country_code,default_currency) VALUES('F14 local','TW','TWD') RETURNING id")).rows[0].id;
  for (const key of ["line_platform", "line_push", "notification_delivery_v2"]) await flag(key);
  contact = (await db.query("INSERT INTO public.contacts(org_id,is_tenant,display_name) VALUES($1,true,'F14 local') RETURNING id", [org])).rows[0].id;
  channel = (await db.query(`INSERT INTO public.line_channels(org_id,mode,display_name,line_provider_id,messaging_channel_id,
    messaging_channel_secret_ref,messaging_access_token_ref) VALUES($1,'org_owned','F14 local','fixture',$2,'fixture','fixture') RETURNING id`,
    [org, randomUUID()])).rows[0].id;
  await db.query("UPDATE public.organizations SET line_channel_id=$2 WHERE id=$1", [org, channel]);
});
test.after(async () => {
  globalThis.fetch = originalFetch;
  try { assert.equal(networkCalls, 0); } finally { try { await db?.end(); } finally { await clone?.cleanup(); } }
});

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
  }), scopeDenied);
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
  const searchPaths = {
    "app.f14_suppress_line_claim(uuid,uuid,uuid)": "pg_catalog, pg_temp",
    "app.f14_suppress_repair_queue(uuid,jsonb)": "pg_catalog, pg_temp",
    "app.f14_suppress_handoff_queue(uuid,boolean,jsonb)": "pg_catalog, pg_temp",
    "app.f14_suppress_expiring_pushes(uuid,jsonb)": "pg_catalog, pg_temp",
    "app.f14_b120_pending(uuid,boolean,integer)": "pg_catalog, pg_temp",
    "app.f14_email_fallback_scope(uuid,uuid,text)": "pg_catalog, pg_temp",
    "app.f14_suppress_delivery_attempt(uuid,uuid,text,text)": "pg_catalog, pg_temp",
    "app.b033_push_expire(uuid)": "pg_catalog, public, app",
    "app.b038_repair_claim(uuid,integer,integer,uuid[])": "pg_catalog, public, app, pg_temp",
    "app.b038_repair_claim_line(uuid,integer,integer,uuid[])": "pg_catalog, pg_temp",
    "app.b120_expire(uuid,boolean)": "pg_catalog, public, app",
    "app.b120_legacy_email_allowed(uuid,uuid,boolean)": "pg_catalog, pg_temp",
    "app.b120_pending_line(uuid,boolean,text[],integer,jsonb)": "pg_catalog, pg_temp",
    "app.b028_claim_manual(uuid,uuid,text,uuid,uuid,uuid,uuid[])": "pg_catalog, public, app",
  };
  for (const [signature, searchPath] of Object.entries(searchPaths)) {
    const result = (await db.query(`SELECT has_function_privilege('anon',$1,'EXECUTE') anon,
      has_function_privilege('authenticated',$1,'EXECUTE') authenticated,
      has_function_privilege('service_role',$1,'EXECUTE') service,prosecdef,
      EXISTS(SELECT 1 FROM aclexplode(coalesce(proacl,acldefault('f',proowner))) a
        WHERE a.grantee=0 AND a.privilege_type='EXECUTE') public_execute,
      proconfig FROM pg_proc WHERE oid=$1::regprocedure`, [signature])).rows[0];
    assert.equal(result.anon, false);
    assert.equal(result.authenticated, false);
    assert.equal(result.public_execute, false);
    assert.equal(result.service, true);
    assert.equal(result.prosecdef, true);
    assert.ok(result.proconfig.includes(`search_path=${searchPath}`), signature);
  }
  const cleanup = (await db.query(`SELECT prosecdef,proconfig,
    has_function_privilege('service_role',oid,'EXECUTE') service,
    has_function_privilege('anon',oid,'EXECUTE') anon,has_function_privilege('authenticated',oid,'EXECUTE') authenticated,
    EXISTS(SELECT 1 FROM aclexplode(coalesce(proacl,acldefault('f',proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE') public_execute
    FROM pg_proc WHERE oid='app.b120_close_stale_repairs(uuid,text[],jsonb)'::regprocedure`)).rows[0];
  assert.deepEqual(cleanup, { prosecdef: true, proconfig: ["search_path=pg_catalog, pg_temp", "lock_timeout=2s"],
    service: false, anon: false, authenticated: false, public_execute: false });
  const privatePredicate = (await db.query(`SELECT has_function_privilege('service_role','app.f14_reservation_allowed(uuid,uuid,uuid,jsonb)','EXECUTE') service,
    has_function_privilege('anon','app.f14_reservation_allowed(uuid,uuid,uuid,jsonb)','EXECUTE') anon,
    has_function_privilege('authenticated','app.f14_reservation_allowed(uuid,uuid,uuid,jsonb)','EXECUTE') authenticated`)).rows[0];
  assert.deepEqual(privatePredicate, { service: false, anon: false, authenticated: false });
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
  const attempt = await enqueueDelivery(org, "line_notification", notice, `contact:${contact}`, "email");
  const transport = createCaptureAdapter("email");
  assert.equal(await runDeliveryAttempts(org, transport, 10, { env }), 1);
  assert.equal(await runDeliveryAttempts(org, transport, 10, { env }), 0);
  assert.equal(transport.captures.length, 0);
  assert.deepEqual((await db.query("SELECT status,attempt,failure_code FROM app.b028_delivery_attempts WHERE org_id=$1 AND id=$2", [org, attempt])).rows,
    [{ status: "failed", attempt: 1, failure_code: FIRST_RELEASE_LINE_DENIED }]);
});

async function makeRepairDenial(targetOrg: string, owner: string) {
  const notification = (await db.query(`INSERT INTO public.notifications(org_id,recipient_contact_id,event_type,template_key,locale,payload)
    VALUES($1,$2,'b038_repair','line_repair.approval_requested','en','{"kind":"approval_requested"}') RETURNING id`,
    [targetOrg, owner])).rows[0].id as string;
  const claim = (await db.query(`INSERT INTO app.b038_repair_pushes(notification_id,org_id,source_kind,source_id,ticket_id,version_id,persona,recipient_contact_id,created_at)
    VALUES($1,$2,'approval_requested',$3,$4,$5,'owner',$6,now()-interval '10 minutes') RETURNING claim_id`,
    [notification, targetOrg, randomUUID(), randomUUID(), randomUUID(), owner])).rows[0].claim_id as string;
  return { notification, claim };
}

test("F14 suppression rejects cross-org claim/notification swaps and same-org wrong recipient", async () => {
  const otherOrg = (await db.query("INSERT INTO public.organizations(name,country_code,default_currency) VALUES('F14 foreign','TW','TWD') RETURNING id")).rows[0].id;
  const owner = async (targetOrg: string) => (await db.query("INSERT INTO public.contacts(org_id,is_owner,display_name) VALUES($1,true,'F14 scope') RETURNING id", [targetOrg])).rows[0].id;
  const a = await makeRepairDenial(org, await owner(org));
  const b = await makeRepairDenial(otherOrg, await owner(otherOrg));
  const sameOrgOtherRecipient = await makeRepairDenial(org, await owner(org));
  const suppress = (targetOrg: string, claim: string, notice: string) => svc(null, c =>
    c.query("SELECT app.f14_suppress_line_claim($1,$2,$3)", [targetOrg, claim, notice]));
  const before = (await db.query("SELECT claim_id,state,reason FROM app.b038_repair_pushes WHERE claim_id=ANY($1::uuid[]) ORDER BY claim_id",
    [[a.claim, b.claim, sameOrgOtherRecipient.claim]])).rows;
  for (const [targetOrg, claim, notice] of [
    [org, a.claim, b.notification], [org, b.claim, a.notification],
    [otherOrg, a.claim, b.notification], [org, a.claim, sameOrgOtherRecipient.notification],
    [org, randomUUID(), b.notification],
  ]) await assert.rejects(suppress(targetOrg, claim, notice), scopeDenied);
  assert.deepEqual((await db.query("SELECT claim_id,state,reason FROM app.b038_repair_pushes WHERE claim_id=ANY($1::uuid[]) ORDER BY claim_id",
    [[a.claim, b.claim, sameOrgOtherRecipient.claim]])).rows, before);
  assert.equal((await db.query("SELECT count(*)::int n FROM public.deliveries WHERE notification_id=ANY($1::uuid[])",
    [[a.notification, b.notification, sameOrgOtherRecipient.notification]])).rows[0].n, 0);
  // Positive controls: each exact claim/notification pair may be suppressed.
  await suppress(org, a.claim, a.notification);
  await suppress(otherOrg, b.claim, b.notification);
  await suppress(org, sameOrgOtherRecipient.claim, sameOrgOtherRecipient.notification);
});

test("F14 legacy Email uses the exact persisted recipient, rejects cross-org and same-org swaps", async () => {
  const otherOrg = (await db.query("INSERT INTO public.organizations(name,country_code,default_currency) VALUES('F14 foreign mail','TW','TWD') RETURNING id")).rows[0].id;
  const otherContact = (await db.query("INSERT INTO public.contacts(org_id,is_tenant,display_name) VALUES($1,true,'F14 wrong recipient') RETURNING id", [org])).rows[0].id;
  const foreignContact = (await db.query("INSERT INTO public.contacts(org_id,is_tenant,display_name) VALUES($1,true,'F14 foreign recipient') RETURNING id", [otherOrg])).rows[0].id;
  const event = async (targetOrg: string, recipient: string) => {
    const source = randomUUID();
    const id = (await db.query(`INSERT INTO app.b028_notification_events(org_id,family,kind,source_table,source_id,source_version,offset_key,source_row_table,source_row_id,occurred_at)
      VALUES($1,'payment','payment_confirmed','payments',$2,'confirmed','result','payments',$2,now()) RETURNING id`, [targetOrg, source])).rows[0].id;
    await db.query(`INSERT INTO app.b028_notification_event_recipients(org_id,event_id,source_table,source_id,source_version,offset_key,persona,recipient_key,contact_id,locale)
      VALUES($1,$2,'payments',$3,'confirmed','result','tenant',$4,$5,'en')`, [targetOrg, id, source, `tenant:${recipient}`, recipient]);
    return id as string;
  };
  const localEvent = await event(org, contact), foreignEvent = await event(otherOrg, foreignContact);
  const wrong = await enqueueDelivery(org, "b028_event", localEvent, `tenant:${otherContact}`, "email");
  const foreign = await enqueueDelivery(org, "b028_event", foreignEvent, `tenant:${foreignContact}`, "email");
  const correct = await enqueueDelivery(org, "b028_event", localEvent, `tenant:${contact}`, "email");
  const email = createCaptureAdapter("email");
  assert.equal(await runDeliveryAttempts(org, email, 10, { env }), 3);
  assert.deepEqual(email.captures.map(r => r.attemptId), [correct]);
  assert.equal(await runDeliveryAttempts(org, email, 10, { env }), 0);
  assert.deepEqual((await db.query("SELECT DISTINCT status,failure_code FROM app.b028_delivery_attempts WHERE id=ANY($1::uuid[])", [[wrong, foreign]])).rows,
    [{ status: "failed", failure_code: FIRST_RELEASE_LINE_DENIED }]);
  // The generic legacy LINE fallback also binds the exact contact key.
  // ticket_status is allowlisted for tenants and supports this lease-less fixture.
  const notice = (await db.query("INSERT INTO public.notifications(org_id,recipient_contact_id,event_type,template_key,locale) VALUES($1,$2,'ticket_status','fixture','en') RETURNING id",
    [org, contact])).rows[0].id;
  const wrongFallback = await enqueueDelivery(org, "line_notification", notice, `contact:${otherContact}`, "email");
  assert.equal(await runDeliveryAttempts(org, email, 10, { env }), 1);
  assert.equal(email.captures.length, 1);
  assert.deepEqual((await db.query("SELECT status,failure_code FROM app.b028_delivery_attempts WHERE id=$1", [wrongFallback])).rows,
    [{ status: "failed", failure_code: FIRST_RELEASE_LINE_DENIED }]);
  const correctFallback = await enqueueDelivery(org, "line_notification", notice, `contact:${contact}`, "email");
  assert.equal(await runDeliveryAttempts(org, email, 10, { env }), 1);
  assert.deepEqual(email.captures.map(r => r.attemptId), [correct, correctFallback]);
});

test("F14 repair suppression is bounded, skips locked rows and leaves overflow safe from legacy expiry", async () => {
  await flag("line_repair_push");
  const owner = (await db.query("INSERT INTO public.contacts(org_id,is_owner,display_name) VALUES($1,true,'F14 backlog') RETURNING id", [org])).rows[0].id;
  const backlog: Awaited<ReturnType<typeof makeRepairDenial>>[] = [];
  for (let i = 0; i < 27; i++) backlog.push(await makeRepairDenial(org, owner));
  const holder = new Client({ connectionString: clone.url });
  await holder.connect();
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT 1 FROM app.b038_repair_pushes WHERE claim_id=$1 FOR UPDATE", [backlog[0].claim]);
    const transport = createCapturedLineTransport({ mode: "accepted" });
    let resolutions = 0;
    const deps = { env, transport, resolveTarget: async () => { resolutions++; return null; } };
    assert.deepEqual((await runLineRepairPushes(org, deps)).results.map(r => r.status), Array(25).fill("suppressed"));
    assert.equal((await db.query("SELECT count(*)::int n FROM app.b038_repair_pushes WHERE claim_id=ANY($1::uuid[]) AND state='queued'", [backlog.map(r => r.claim)])).rows[0].n, 2);
    assert.deepEqual((await runLineRepairPushes(org, deps)).results.map(r => r.status), ["suppressed"]);
    await holder.query("COMMIT");
    assert.deepEqual((await runLineRepairPushes(org, deps)).results.map(r => r.status), ["suppressed"]);
    assert.deepEqual((await runLineRepairPushes(org, deps)).results, []);
    assert.equal(resolutions, 0);
    assert.equal(transport.calls.length, 0);
    assert.equal((await db.query("SELECT count(*)::int n FROM app.b028_delivery_attempts WHERE source_id=ANY($1::uuid[])", [backlog.map(r => r.notification)])).rows[0].n, 0);
  } finally { await holder.end(); }
});

test("F14 reservation suppression is bounded and legacy expiry excludes denied overflow", async () => {
  const period = (await db.query("SELECT date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date::text AS period")).rows[0].period;
  await db.query("UPDATE public.line_push_usage SET reserved_count=reserved_count+27 WHERE line_channel_id=$1 AND period_month=$2", [channel, period]);
  await db.query("UPDATE app.b033_org_push_budgets SET reserved=reserved+27 WHERE line_channel_id=$1 AND org_id=$2 AND period_month=$3", [channel, org, period]);
  const claims: string[] = [], notices: string[] = [];
  for (let i = 0; i < 27; i++) {
    const notice = (await db.query("INSERT INTO public.notifications(org_id,recipient_contact_id,event_type,template_key,locale) VALUES($1,$2,'handover_published','fixture','en') RETURNING id",
      [org, contact])).rows[0].id;
    const claim = randomUUID();
    await db.query(`INSERT INTO app.b033_push_reservations(claim_id,line_channel_id,org_id,notification_id,period_month,status,attempt_count,has_unknown,notification_deadline)
      VALUES($1,$2,$3,$4,$5,'unknown',1,true,now()-interval '1 minute')`, [claim, channel, org, notice, period]);
    claims.push(claim); notices.push(notice);
  }
  const holder = new Client({ connectionString: clone.url });
  await holder.connect();
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT 1 FROM app.b033_push_reservations WHERE claim_id=$1 FOR UPDATE", [claims[0]]);
    assert.equal(await expireLinePushes(org, env), 0);
    const remaining = async () => (await db.query("SELECT count(*)::int n FROM app.b033_push_reservations WHERE claim_id=ANY($1::uuid[]) AND status='unknown'", [claims])).rows[0].n;
    assert.equal(await remaining(), 2);
    assert.equal(await expireLinePushes(org, env), 0);
    assert.equal(await remaining(), 1);
    await holder.query("COMMIT");
    assert.equal(await expireLinePushes(org, env), 0);
    assert.equal(await remaining(), 0);
    assert.equal((await db.query("SELECT count(*)::int n FROM app.b028_delivery_attempts WHERE source_id=ANY($1::uuid[])", [notices])).rows[0].n, 0);
    assert.equal((await db.query("SELECT count(*)::int n FROM public.deliveries WHERE notification_id=ANY($1::uuid[]) AND error=$2", [notices, FIRST_RELEASE_LINE_DENIED])).rows[0].n, 27);
  } finally { await holder.end(); }
});

test("F14 inconsistent reservation is isolated while other rows suppress, expire and fall back", async () => {
  const owner = (await db.query("INSERT INTO public.contacts(org_id,is_owner,display_name) VALUES($1,true,'F14 inconsistent scope') RETURNING id", [org])).rows[0].id;
  const inconsistent = await makeRepairDenial(org, owner);
  const otherRepair = await makeRepairDenial(org, owner);
  const notice = async (kind: string) => (await db.query(`INSERT INTO public.notifications(org_id,recipient_contact_id,event_type,template_key,locale)
    VALUES($1,$2,$3,'fixture','en') RETURNING id`, [org, contact, kind])).rows[0].id as string;
  const wrongNotice = await notice("handover_published");
  const deniedNotice = await notice("handover_published");
  const allowedNotice = await notice("ticket_status");
  const deniedClaim = randomUUID(), allowedClaim = randomUUID();
  const period = (await db.query("SELECT date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date::text AS period")).rows[0].period;
  await db.query("UPDATE public.line_push_usage SET reserved_count=reserved_count+3 WHERE line_channel_id=$1 AND period_month=$2", [channel, period]);
  await db.query("UPDATE app.b033_org_push_budgets SET reserved=reserved+3 WHERE line_channel_id=$1 AND org_id=$2 AND period_month=$3", [channel, org, period]);
  const reservedBefore = (await db.query("SELECT reserved_count FROM public.line_push_usage WHERE line_channel_id=$1 AND period_month=$2", [channel, period])).rows[0].reserved_count;
  for (const [claim, notification, age] of [[inconsistent.claim, wrongNotice, 3], [deniedClaim, deniedNotice, 2], [allowedClaim, allowedNotice, 1]]) {
    await db.query(`INSERT INTO app.b033_push_reservations(claim_id,line_channel_id,org_id,notification_id,period_month,status,attempt_count,has_unknown,notification_deadline)
      VALUES($1,$2,$3,$4,$5,'unknown',1,true,now()-make_interval(mins=>$6::int))`, [claim, channel, org, notification, period, age]);
  }
  let expired: number | undefined;
  await assert.doesNotReject(async () => { expired = await expireLinePushes(org, env); }, "F14 inconsistent reservation aborted the expiry batch");
  assert.equal(expired, 1);
  const reservation = async (claim: string) => (await db.query("SELECT status,has_unknown,fallback_claim_id FROM app.b033_push_reservations WHERE claim_id=$1", [claim])).rows[0];
  for (const claim of [inconsistent.claim, deniedClaim]) assert.deepEqual(await reservation(claim),
    { status: "expired", has_unknown: true, fallback_claim_id: null });
  assert.equal((await reservation(allowedClaim)).status, "expired");
  const fallback = (await reservation(allowedClaim)).fallback_claim_id;
  assert.ok(fallback);
  assert.deepEqual((await db.query("SELECT source_id,recipient_key,status FROM app.b028_delivery_attempts WHERE id=$1", [fallback])).rows,
    [{ source_id: allowedNotice, recipient_key: `contact:${contact}`, status: "queued" }]);
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b028_delivery_attempts WHERE source_id=ANY($1::uuid[])", [[wrongNotice, deniedNotice, inconsistent.notification]])).rows[0].n, 0);
  assert.equal(await expireLinePushes(org, env), 0);
  assert.equal((await db.query("SELECT reserved_count FROM public.line_push_usage WHERE line_channel_id=$1 AND period_month=$2", [channel, period])).rows[0].reserved_count, reservedBefore);

  // The same inconsistency is encountered from the other side of the claim.
  // Only that locally selected repair row may be closed by the scope-error handler.
  const sweep = () => svc(null, async c => (await c.query("SELECT * FROM app.f14_suppress_repair_queue($1,$2::jsonb)",
    [org, JSON.stringify(SHARED_FIRST_RELEASE_LINE_EVENTS)])).rows);
  assert.deepEqual(await sweep(), [{ notification_id: otherRepair.notification }]);
  assert.deepEqual(await sweep(), []);
  assert.deepEqual((await db.query("SELECT state,outcome,reason FROM app.b038_repair_pushes WHERE claim_id=$1", [inconsistent.claim])).rows,
    [{ state: "done", outcome: "withheld", reason: "first_release_scope_error" }]);
  const email = createCaptureAdapter("email");
  assert.equal(await runDeliveryAttempts(org, email, 10, { env }), 1);
  assert.deepEqual(email.captures.map(c => c.attemptId), [fallback]);
});

// Use the real B-013 producer and the seeded, designated property owner.
// Spec-Change: PLT-55 / G4: LINE isn't asked about an approval yet and nobody gets an Email, so its message ends with the save.
// The rules for what is queued and not allowed stand for the messages that only inform: here a withdrawn payment report.
test("F14 B120 owner claim suppresses even when its authorized notification has not been rendered", async () => {
  const oldDemo = process.env.DEMO_MODE, oldKey = process.env.ID_DOC_ENCRYPTION_KEY;
  try {
    process.env.DEMO_MODE = "true";
    process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
    await resetAndSeed();
  } finally {
    if (oldDemo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = oldDemo;
    if (oldKey === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = oldKey;
  }
  await db.query(`UPDATE public.organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  for (const key of ["handoff_notifications_v3", "notification_delivery_v2", "repair_approvals", "notification_events_v2", "notification_center_v2"]) await flag(key, ORG_ID);
  const fixture = (await db.query(`SELECT l.id lease,l.unit_id unit,l.property_id property,c.id contact
    FROM public.leases l JOIN public.lease_parties lp ON lp.org_id=l.org_id AND lp.lease_id=l.id AND lp.role='primary'
    JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
    WHERE l.org_id=$1 AND c.user_id=$2 AND l.unit_id IS NOT NULL LIMIT 1`, [ORG_ID, USERS.tenant])).rows[0];
  assert.ok(fixture);
  const owner = (await db.query(`SELECT po.owner_contact_id,c.user_id FROM public.property_owners po
    JOIN public.contacts c ON c.org_id=po.org_id AND c.id=po.owner_contact_id
    WHERE po.org_id=$1 AND po.property_id=$2 AND po.effective_to IS NULL AND c.user_id IS NOT NULL LIMIT 1`,
    [ORG_ID, fixture.property])).rows[0];
  assert.ok(owner);
  await db.query("UPDATE public.property_owners SET repair_approval_threshold_minor=500000 WHERE org_id=$1 AND property_id=$2", [ORG_ID, fixture.property]);
  await db.query("UPDATE public.contacts SET locale='zh-TW',email='owner@example.invalid' WHERE id=$1", [owner.owner_contact_id]);
  const sessionId = randomUUID();
  await db.query("INSERT INTO public.auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')", [sessionId, USERS.admin, randomUUID()]);
  const admin: Session = { userId: USERS.admin, sessionId, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", kind: "staff", role: "admin",
    email: "synthetic@example.invalid", name: "Synthetic", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("signup") };
  const approval = async (number: number) => {
    const ticket = (await db.query(`INSERT INTO public.maintenance_tickets(org_id,property_id,unit_id,lease_id,ticket_number,title,reported_by_contact_id)
      VALUES($1,$2,$3,$4,$5,'F14 real approval',$6) RETURNING id`, [ORG_ID, fixture.property, fixture.unit, fixture.lease, number, fixture.contact])).rows[0].id;
    const estimate = await submitEstimate(admin, { requestId: randomUUID(), ticketId: ticket, expectedHeadId: null, amountMinor: 600000,
      currency: "TWD", minorUnit: 2, workScope: "Synthetic repair", evidence: [] });
    assert.equal(estimate.status, "recorded"); assert.equal(estimate.requires_owner_decision, true);
    const delivery = (await db.query(`SELECT d.claim_id,r.id recipient_id,d.notification_id,
      app.b120_authorized(d.org_id,r.id,true) authorized,app.b120_deliverable(d.org_id,r.id,true) deliverable
      FROM app.b120_handoff_deliveries d JOIN app.b120_handoff_recipients r ON r.org_id=d.org_id AND r.id=d.recipient_id
      JOIN app.b120_handoff_events e ON e.org_id=r.org_id AND e.id=r.event_id
      WHERE d.org_id=$1 AND e.source_id=$2 AND r.contact_id=$3`, [ORG_ID, estimate.version_id, owner.owner_contact_id])).rows[0];
    assert.ok(delivery);
    assert.equal(delivery.authorized, false); assert.equal(delivery.deliverable, false); assert.equal(delivery.notification_id, null);
    return delivery.claim_id as string;
  };
  await db.query("UPDATE public.contacts SET locale='zh-TW',email='tenant@example.invalid' WHERE id=$1", [fixture.contact]);
  const payments: { id: string }[] = [];
  for (let i = 0; i < 2; i++) payments.push((await db.query(`INSERT INTO public.payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by)
    VALUES($1,$2,$3,$4,'TWD',1000,'2090-12-01','bank_transfer','submitted','tenant_portal',$5) RETURNING id`, [ORG_ID, fixture.property, fixture.lease, fixture.contact, USERS.tenant])).rows[0]);
  /** A message of a kind that isn't on the list, about a real payment, to a tenant of the lease. */
  const informed = async (payment: string) => {
    await db.query("BEGIN");
    await db.query("ALTER TABLE app.b117_report_changes DISABLE TRIGGER USER");
    await db.query("INSERT INTO app.b117_report_changes(org_id,actor_id,request_id,payment_id,kind,digest) VALUES($1,$2,$3,$4,'withdraw','synthetic')", [ORG_ID, USERS.manager, randomUUID(), payment]);
    await db.query("ALTER TABLE app.b117_report_changes ENABLE TRIGGER USER");
    await db.query("COMMIT");
    const event = (await db.query(`INSERT INTO app.b120_handoff_events(org_id,kind,source_table,source_id,actor_id,lease_id)
      VALUES($1,'payment_report_withdrawn','b117_report_changes',$2,$3,$4) RETURNING id`, [ORG_ID, payment, USERS.manager, fixture.lease])).rows[0].id;
    const recipient_id = (await db.query(`INSERT INTO app.b120_handoff_recipients(org_id,event_id,persona,contact_id,principal_id,preference_key)
      VALUES($1,$2,'tenant',$3,$4,'handoff_result') RETURNING id`, [ORG_ID, event, fixture.contact, USERS.tenant])).rows[0].id as string;
    const claim_id = (await db.query("INSERT INTO app.b120_handoff_deliveries(org_id,recipient_id) VALUES($1,$2) RETURNING claim_id", [ORG_ID, recipient_id])).rows[0].claim_id as string;
    assert.deepEqual((await db.query("SELECT app.b120_authorized($1,$2,true) authorized,app.b120_deliverable($1,$2,true) deliverable", [ORG_ID, recipient_id])).rows,
      [{ authorized: true, deliverable: true }]);
    return { claim_id, recipient_id };
  };
  const approved = await approval(9001);
  const ended = async () => (await db.query("SELECT status,reason,notification_id,email_attempt_id FROM app.b120_handoff_deliveries WHERE claim_id=$1", [approved])).rows;
  assert.deepEqual(await ended(), [{ status: "suppressed", reason: "turned_off", notification_id: null, email_attempt_id: null }]);
  const { claim_id: claim, recipient_id: recipient } = await informed(payments[0].id);
  const transport = createCapturedLineTransport({ mode: "accepted" });
  let resolves = 0;
  const deps = { env: { ...env, BRAND_V2: "true" }, transport, resolveRecipient: async () => { resolves++; return null; } };
  assert.deepEqual((await runHandoffPushes(ORG_ID, deps)).map(row => row.status), ["suppressed"]);
  assert.deepEqual(await runHandoffPushes(ORG_ID, deps), []);
  assert.equal(resolves, 0); assert.equal(transport.calls.length, 0);
  assert.deepEqual((await db.query("SELECT status,reason,notification_id,email_attempt_id FROM app.b120_handoff_deliveries WHERE org_id=$1 AND claim_id=$2", [ORG_ID, claim])).rows,
    [{ status: "suppressed", reason: FIRST_RELEASE_LINE_DENIED, notification_id: null, email_attempt_id: null }]);
  // Simulate an older queued fallback for this genuinely authorized occurrence.
  const attempt = await enqueueDelivery(ORG_ID, "b120_handoff", recipient, `handoff:${recipient}`, "email");
  await db.query("UPDATE app.b120_handoff_deliveries SET status='email',email_attempt_id=$3,reason='line_unavailable' WHERE org_id=$1 AND claim_id=$2", [ORG_ID, claim, attempt]);
  const email = createCaptureAdapter("email");
  // The real estimate also admitted a B028 event; both attempts must close.
  assert.equal((await db.query("SELECT count(*)::int n FROM app.b028_delivery_attempts WHERE org_id=$1 AND source_kind='b028_event' AND status='queued'", [ORG_ID])).rows[0].n, 1);
  assert.equal((await db.query("SELECT app.b120_authorized($1,$2,true) ok", [ORG_ID, recipient])).rows[0].ok, true);
  assert.equal(await runDeliveryAttempts(ORG_ID, email, 10, { env: deps.env }), 2);
  assert.equal(await runDeliveryAttempts(ORG_ID, email, 10, { env: deps.env }), 0);
  assert.equal(email.captures.length, 0);
  assert.deepEqual((await db.query("SELECT status,reason FROM app.b120_handoff_deliveries WHERE org_id=$1 AND claim_id=$2", [ORG_ID, claim])).rows,
    [{ status: "suppressed", reason: FIRST_RELEASE_LINE_DENIED }]);

  // Put an authorized expired B120 reservation behind 26 older denied rows.
  // The first sweep is bounded and skips a row held by a concurrent worker.
  // Legacy expiry must refuse the still-pending authorized message.
  assert.deepEqual(await ended(), [{ status: "suppressed", reason: "turned_off", notification_id: null, email_attempt_id: null }]);
  const overflow = await informed(payments[1].id);
  const notice = (await db.query("INSERT INTO public.notifications(org_id,recipient_contact_id,event_type,template_key,locale) VALUES($1,$2,'payment_report_withdrawn','fixture','zh-TW') RETURNING id",
    [ORG_ID, fixture.contact])).rows[0].id;
  await db.query("UPDATE app.b120_handoff_deliveries SET notification_id=$2 WHERE claim_id=$1", [overflow.claim_id, notice]);
  const selected = (await db.query("SELECT id FROM public.line_channels WHERE mode='platform_default' AND is_active LIMIT 1")).rows[0].id;
  const period = (await db.query("SELECT date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date::text period")).rows[0].period;
  await db.query("INSERT INTO public.line_push_usage(line_channel_id,period_month,pushed_count,reserved_count) VALUES($1,$2,0,1) ON CONFLICT(line_channel_id,period_month) DO UPDATE SET reserved_count=line_push_usage.reserved_count+1", [selected, period]);
  await db.query("INSERT INTO app.b033_org_push_budgets(line_channel_id,org_id,period_month,budget,reserved) VALUES($1,$2,$3,180,1) ON CONFLICT(line_channel_id,org_id,period_month) DO UPDATE SET reserved=b033_org_push_budgets.reserved+1",
    [selected, ORG_ID, period]);
  await db.query(`INSERT INTO app.b033_push_reservations(claim_id,line_channel_id,org_id,notification_id,period_month,status,attempt_count,has_unknown,notification_deadline)
    VALUES($1,$2,$3,$4,$5,'unknown',1,true,now()-interval '1 second')`, [overflow.claim_id, selected, ORG_ID, notice, period]);
  const filler: string[] = [];
  for (let i = 0; i < 26; i++) {
    const event = (await db.query(`INSERT INTO app.b120_handoff_events(org_id,kind,source_table,source_id,lease_id,admitted_at)
      VALUES($1,'payment_report_withdrawn','b117_report_changes',$2,$3,now()-interval '1 minute') RETURNING id`, [ORG_ID, randomUUID(), fixture.lease])).rows[0].id;
    const r = (await db.query(`INSERT INTO app.b120_handoff_recipients(org_id,event_id,persona,contact_id,principal_id,preference_key)
      VALUES($1,$2,'tenant',$3,$4,'handoff_result') RETURNING id`, [ORG_ID, event, fixture.contact, USERS.tenant])).rows[0].id;
    filler.push((await db.query("INSERT INTO app.b120_handoff_deliveries(org_id,recipient_id) VALUES($1,$2) RETURNING claim_id", [ORG_ID, r])).rows[0].claim_id);
  }
  const holder = new Client({ connectionString: clone.url });
  await holder.connect();
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT 1 FROM app.b120_handoff_deliveries WHERE claim_id=$1 FOR UPDATE", [filler[0]]);
    const sweep = () => svc(null, async c => (await c.query("SELECT * FROM app.f14_suppress_handoff_queue($1,true,$2::jsonb)",
      [ORG_ID, JSON.stringify(SHARED_FIRST_RELEASE_LINE_EVENTS)])).rows);
    assert.equal((await sweep()).length, 25);
    assert.equal((await db.query("SELECT status FROM app.b120_handoff_deliveries WHERE claim_id=$1", [overflow.claim_id])).rows[0].status, "pending");
    const expired = await svc(null, async c => {
      await bindFirstReleaseLinePolicy(c);
      return (await c.query("SELECT app.b120_expire($1,true) n", [ORG_ID])).rows[0].n;
    });
    assert.equal(expired, 0);
    assert.deepEqual((await db.query("SELECT status,fallback_claim_id FROM app.b033_push_reservations WHERE claim_id=$1", [overflow.claim_id])).rows,
      [{ status: "unknown", fallback_claim_id: null }]);
    await holder.query("COMMIT");
    assert.equal((await sweep()).length, 2);
    assert.equal((await sweep()).length, 0);
    assert.deepEqual((await db.query("SELECT status,reason,email_attempt_id FROM app.b120_handoff_deliveries WHERE claim_id=$1", [overflow.claim_id])).rows,
      [{ status: "suppressed", reason: FIRST_RELEASE_LINE_DENIED, email_attempt_id: null }]);
    await runDeliveryAttempts(ORG_ID, email, 10, { env: deps.env });
    assert.equal(email.captures.length, 0);
    assert.equal(transport.calls.length, 0);
  } finally { await holder.end(); }
});

test("F14 legacy Email scope returns the mapped persona and refuses ambiguous outboxes", async () => {
  const lease = (await db.query("SELECT id FROM public.leases WHERE org_id=$1 LIMIT 1", [ORG_ID])).rows[0].id;
  const dual = (await db.query("INSERT INTO public.contacts(org_id,is_tenant,is_owner,display_name) VALUES($1,true,true,'F14 dual role') RETURNING id", [ORG_ID])).rows[0].id;
  const notification = (await db.query(`INSERT INTO public.notifications(org_id,recipient_contact_id,lease_id,event_type,template_key,locale)
    VALUES($1,$2,$3,'payment_confirmed','fixture','en') RETURNING id`, [ORG_ID, dual, lease])).rows[0].id;
  const attempt = await enqueueDelivery(ORG_ID, "line_notification", notification, `contact:${dual}`, "email");
  const token = randomBytes(32).toString("hex");
  await db.query(`UPDATE app.b028_delivery_attempts SET status='claimed',attempt=1,claim_expires_at=now()+interval '5 minutes',
    claim_token_hash=encode(sha256(convert_to($2::text,'UTF8')),'hex') WHERE id=$1`, [attempt, token]);
  const scope = () => svc(null, async c => {
    await c.query("SELECT set_config('app.active_org_id',$1,true)", [ORG_ID]);
    await bindFirstReleaseLinePolicy(c);
    return (await c.query("SELECT * FROM app.f14_email_fallback_scope($1,$2,$3)", [ORG_ID, attempt, token])).rows;
  });
  const expected = [{ kind: "payment_confirmed", personas: ["tenant"], preference_suppressed: false }];
  assert.deepEqual(await scope(), expected, "F14 unowned fallback returned unrelated contact personas");
  await db.query("UPDATE public.contacts SET is_tenant=false WHERE id=$1", [dual]);
  assert.deepEqual(await scope(), [], "F14 unowned fallback admitted a contact without the mapped role");
  await db.query("UPDATE public.contacts SET is_tenant=true WHERE id=$1", [dual]);

  const event = (await db.query(`INSERT INTO app.b120_handoff_events(org_id,kind,source_table,source_id,lease_id)
    VALUES($1,'payment_confirmed','payments',$2,$3) RETURNING id`, [ORG_ID, randomUUID(), lease])).rows[0].id;
  const addOutbox = async (persona: string) => {
    const recipient = (await db.query(`INSERT INTO app.b120_handoff_recipients(org_id,event_id,persona,contact_id,preference_key)
      VALUES($1,$2,$3,$4,'handoff_result') RETURNING id`, [ORG_ID, event, persona, dual])).rows[0].id;
    return (await db.query("INSERT INTO app.b120_handoff_deliveries(org_id,recipient_id,notification_id) VALUES($1,$2,$3) RETURNING claim_id", [ORG_ID, recipient, notification])).rows[0].claim_id;
  };
  const ownerClaim = await addOutbox("owner");
  assert.deepEqual(await scope(), [], "F14 owned fallback admitted the wrong persona of a dual-role contact");
  await addOutbox("tenant");
  assert.deepEqual(await scope(), [], "F14 ambiguous fallback outboxes admitted an Email scope");
  // A single correct outbox is sufficient even for a dual-role contact.
  await db.query("UPDATE app.b120_handoff_deliveries SET notification_id=NULL WHERE claim_id=$1", [ownerClaim]);
  assert.deepEqual(await scope(), expected);
});
