// OPR-AC1–AC6 / RD-08: normal B-137 entrypoint with disposable data only.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { decisionSession, selectOwnerAccount, setOwnerPaymentFlags, syntheticOwner } from "./b062-owner-payments.test.fixture";
import { changeTenantReport } from "./b117-report-change";
import { confirmPayment, recordPayment, rejectPayment } from "./domain";
import { asApiRole } from "./esign/line-source-guard.test";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { providerUserHash } from "./line/identity-hash";
import { noRecipientResolver, runLinePushes } from "./line/push-runner";
import { createLineRecipientResolver, rememberVerifiedRecipientOn } from "./line/recipient";
import type { LineRecipientResolver } from "./line/rent-pushes";
import { createCapturedLineTransport, type PushOutcome } from "./line/transport";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const env = {
  LINE_PLATFORM_ENABLED: "true", LINE_LIVE_TRANSPORT: "true", LINE_PUSH_QUOTA_GUARD: "true",
  LINE_PUSH_MONTHLY_LIMIT: "50", BRAND_V2: "true",
  LINE_RECIPIENT_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
};
const pepper = randomBytes(32).toString("hex");
const resolver = createLineRecipientResolver(env, async () => ({
  secret: randomBytes(32).toString("hex"), identityPepper: pepper, destination: "synthetic-bot",
}));
const site = "https://staging.condola.app";
const originalFetch = globalThis.fetch;
const originalSite = process.env.CONDOLA_SITE_URL, originalEnvironment = process.env.CONDOLA_ENV;
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
let db: Client;
let channel: string, provider: string;
let fetchCalls = 0;

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  process.env.CONDOLA_SITE_URL = site;
  process.env.CONDOLA_ENV = "staging";
  globalThis.fetch = async () => {
    fetchCalls++;
    throw new Error("External HTTP forbidden in OPR test");
  };
});

test.beforeEach(async () => {
  const demo = process.env.DEMO_MODE, idKey = process.env.ID_DOC_ENCRYPTION_KEY;
  try {
    process.env.DEMO_MODE = "true";
    process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
    await resetAndSeed();
  } finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (idKey === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = idKey;
  }
  await setOwnerPaymentFlags(db, true);
  await setOwnerPaymentFlags(db, true, ["owner_payment_reminders", "brand_v2", "brand_v3", "tenant_report_edit",
    "line_platform", "line_push", "notification_delivery_v2", "line_owner_portal"]);
  // This exercise owns only the OPR lane.
  await setOwnerPaymentFlags(db, false, ["line_rent_push", "line_repair_push", "line_dispatch_push", "handoff_notifications_v3"]);
  const selected = (await db.query("SELECT id,line_provider_id FROM line_channels WHERE mode='platform_default' AND is_active")).rows[0];
  channel = selected.id; provider = selected.line_provider_id;
  await db.query("SELECT app.b033_liff_configure($1,'local-tenant','local-vendor','local-owner')", [channel]);
  await db.query("UPDATE line_channels SET login_channel_id='local-login',login_channel_secret_ref='local-ref' WHERE id=$1", [channel]);
  await db.query("SELECT app.b033_channel_verify($1)", [channel]);
  for (const org of [ORG_ID, ORG2_ID]) {
    await db.query("SELECT app.b033_org_budget_set($1,$2,date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date,180)", [channel, org]);
  }
});

test.after(async () => {
  globalThis.fetch = originalFetch;
  if (originalSite === undefined) delete process.env.CONDOLA_SITE_URL; else process.env.CONDOLA_SITE_URL = originalSite;
  if (originalEnvironment === undefined) delete process.env.CONDOLA_ENV; else process.env.CONDOLA_ENV = originalEnvironment;
  try { await db?.end(); } finally { await clone?.cleanup(); }
  assert.equal(fetchCalls, 0, "OPR tests use captured transport only");
});

type Owner = Awaited<ReturnType<typeof syntheticOwner>>;
async function allowContacts(contacts: string[]) {
  await db.query("UPDATE platform_settings SET value=jsonb_set(value,'{allowed_contact_ids}',to_jsonb($1::text[])) WHERE key='line_push'", [contacts]);
}
async function asService<T>(fn: () => Promise<T>): Promise<T> {
  await db.query("BEGIN");
  try {
    await asApiRole(db, "service_role");
    const value = await fn();
    await db.query("COMMIT");
    return value;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}
async function one(sql: string, values: unknown[]) {
  return (await db.query<{ id: string }>(sql, values)).rows[0].id;
}
async function bindOwner(owner: Owner, capture = true) {
  const subject = "U" + randomBytes(16).toString("hex");
  const orgId = owner.session.orgId;
  const identity = await one(`INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona,friend_state)
    VALUES($1,$2,$3,'owner',true) RETURNING id`, [channel, providerUserHash(provider, subject, pepper), owner.session.userId]);
  const linkId = await one(`INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status,linked_at,is_friend,login_identity_id,
    identity_verified_at,notification_opt_in,consented_at,consent_text_key,persona)
    VALUES($1,$2,$3,'linked',now(),true,$4,now(),true,now(),'line.binding.v1','owner') RETURNING id`,
    [orgId, owner.contact, channel, identity]);
  if (capture) {
    const written = await asService(() => rememberVerifiedRecipientOn(db, {
      orgId, channelId: channel, contactId: owner.contact, persona: "owner",
      providerId: provider, subject, identityPepper: pepper,
    }, env));
    assert.equal(written, 1, "OPR fixture captures through B-137");
  }
  return { subject, linkId };
}

async function fixture(options: { bind?: boolean; capture?: boolean; multiMonth?: boolean } = {}) {
  const owner = await syntheticOwner(db);
  const payer = await decisionSession(db, USERS.tenant, "tenant");
  const manager = await decisionSession(db, USERS.manager, "staff", "manager");
  const contact = await one("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant AND archived_at IS NULL LIMIT 1", [ORG_ID, payer.userId]);
  const property = await one("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic property','TW','TWD','Asia/Taipei') RETURNING id", [ORG_ID]);
  await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary,effective_from) VALUES($1,$2,$3,10000,true,current_date-365)", [ORG_ID, property, owner.contact]);
  const unit = await one("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'Synthetic') RETURNING id", [ORG_ID, property]);
  const lease = await one("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported',current_date-60,current_date+365,'TWD',0) RETURNING id", [ORG_ID, property, unit]);
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, contact]);
  await selectOwnerAccount(db, ORG_ID, property, lease, owner.contact);
  for (const period of options.multiMonth ? ["2026-11-01", "2026-12-01"] : ["2026-12-01"]) {
    const invoice = await one("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,'TWD',$5::date,$5::date,'open') RETURNING id", [ORG_ID, property, lease, randomUUID(), period]);
    await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic',100000,100000)", [ORG_ID, invoice]);
  }
  const payment = (await recordPayment(payer, { leaseId: lease, amountMajor: options.multiMonth ? 1500 : 100,
    paidOn: "2026-11-29", last5: "12345", reference: "" })).paymentId;
  const binding = options.bind === false ? null : await bindOwner(owner, options.capture);
  await allowContacts([owner.contact]);
  return { owner, payer, manager, lease, payment, binding };
}

type StageRow = { id: string; stage: string; state: string; claim_id: string | null; retry_after: Date | null;
  reason: string | null; held: boolean };
async function stages(payment: string) {
  return (await db.query<StageRow>(`SELECT id,stage,state,claim_id,retry_after,reason,line_quota_claim_id IS NOT NULL AS held
    FROM app.owner_payment_reminders WHERE org_id=$1 AND payment_id=$2 ORDER BY due_at`, [ORG_ID, payment])).rows;
}
async function advanceToDay3(payment: string) {
  await db.query("UPDATE app.owner_payment_reminders SET reported_at=reported_at-interval '72 hours',due_at=due_at-interval '72 hours' WHERE org_id=$1 AND payment_id=$2", [ORG_ID, payment]);
}
async function run(resolve: LineRecipientResolver = resolver, mode: PushOutcome["status"] = "accepted") {
  const transport = createCapturedLineTransport({ mode });
  const result = await runLinePushes({ env, transport, resolver: resolve, origin: "https://example.invalid",
    limits: { maxClaimsPerRunner: 10, wallClockMs: 25_000 } });
  return { result, calls: transport.calls };
}
async function usage() {
  return (await db.query<{ pushed: number; reserved: number }>(`SELECT coalesce(sum(pushed_count),0)::int AS pushed,
    coalesce(sum(reserved_count),0)::int AS reserved FROM public.line_push_usage WHERE line_channel_id=$1`, [channel])).rows[0];
}
async function fallbackCount() {
  return (await db.query<{ n: number }>(`SELECT ((SELECT count(*) FROM app.b033_push_fallbacks)
    + (SELECT count(*) FROM app.b028_recipient_claims WHERE channel='email')
    + (SELECT count(*) FROM public.deliveries WHERE channel='email'))::int AS n`)).rows[0].n;
}
function assertPush(calls: Awaited<ReturnType<typeof run>>["calls"], destination: string, payment: string, stageId: string, sentence: string) {
  assert.equal(calls.length, 1, "OPR exactly one push");
  const call = calls[0];
  assert.ok(call?.method === "push", "OPR expected push method");
  assert.equal(call.request.to === destination, true, "OPR exact current owner recipient");
  assert.equal(call.request.channelId === channel, true, "OPR selected channel");
  assert.equal(call.request.headers["X-Line-Retry-Key"] === stageId, true, "OPR stable stage retry key");
  assert.equal(call.request.messages.length, 1, "OPR one message");
  assert.equal(call.request.messages[0].text === `${sentence}\n開啟租多啦\n${site}/o?payment=${encodeURIComponent(payment)}`,
    true, "OPR approved copy and absolute payment link");
}

test("OPR-AC1_SEND_FIRST_STAGE: B-137 delivers first notice to the current owner exactly once", async () => {
  const f = await fixture();
  const before = await fallbackCount();
  const { result, calls } = await run();
  // efcf49f8's normal runner never sends this due stage. Assert behavior
  // before reading any columns introduced by the send migration.
  assert.equal(result.sent, 1, "OPR_SEND_FIRST_STAGE expected one owner push");
  const [first] = await stages(f.payment);
  assertPush(calls, f.binding!.subject, f.payment, first.id,
    "Synthetic property 12 月租金 NT$100，租客回報已繳，請確認是否已收到。");
  assert.deepEqual((await stages(f.payment)).map(r => r.state), ["completed", "pending"]);
  assert.equal((await stages(f.payment))[0].reason, "delivered");
  assert.deepEqual(await usage(), { pushed: 1, reserved: 0 });
  assert.equal((await run()).calls.length, 0, "OPR first notice cannot repeat");
  assert.equal(await fallbackCount(), before, "OPR no Email or fallback");
});

test("OPR-AC2_SEND_DAY3: only the day-3 sentence after 72 hours, once", async () => {
  const f = await fixture();
  assert.equal((await run()).result.sent, 1);
  assert.equal((await run()).calls.length, 0, "OPR day-3 not yet due");
  await advanceToDay3(f.payment);
  const [, day3] = await stages(f.payment);
  const { result, calls } = await run();
  assert.equal(result.sent, 1);
  assertPush(calls, f.binding!.subject, f.payment, day3.id,
    "Synthetic property 12 月租金 NT$100 尚待你確認是否已收到。");
  assert.deepEqual((await stages(f.payment)).map(r => r.state), ["completed", "completed"]);
  assert.deepEqual(await usage(), { pushed: 2, reserved: 0 });
  assert.equal((await run()).calls.length, 0, "OPR no third stage");
});

test("OPR-AC6_SEND_FLAG_OFF: previously scheduled due stages stay untouched", async () => {
  const f = await fixture();
  await setOwnerPaymentFlags(db, false, ["owner_payment_reminders"]);
  let resolved = 0;
  const { result, calls } = await run(async input => { resolved++; return resolver(input); });
  assert.equal(calls.length, 0);
  assert.equal(resolved, 0);
  assert.equal(result.claimed, 0);
  assert.ok(result.runners.some(r => r.runner === "ownerPaymentReminder" && "skipped" in r && r.skipped === "flag_off"));
  assert.deepEqual((await stages(f.payment)).map(r => r.state), ["pending", "pending"]);
  assert.deepEqual(await usage(), { pushed: 0, reserved: 0 });
});

for (const action of ["confirmed", "rejected", "withdrawn"] as const) {
  test(`OPR-AC4_SEND_CLOSED: payment ${action} after claim and before final authorization sends nothing`, async () => {
    const f = await fixture();
    let closed = false;
    const { calls } = await run(async input => {
      const target = await resolver(input);
      if (action === "confirmed") await confirmPayment(f.manager, f.payment, { proxyOwnerConfirmed: true, proxyOwnerContactId: f.owner.contact });
      else if (action === "rejected") await rejectPayment(f.manager, f.payment, "Synthetic correction", { quiet: true, bell: true });
      else {
        const result = await changeTenantReport(f.payer, { paymentId: f.payment, requestId: randomUUID(), kind: "withdraw" });
        assert.equal(result.state, "changed", "OPR withdrawal succeeded");
      }
      closed = true;
      return target;
    });
    assert.equal(closed, true, "OPR closed after the claim but before sending");
    assert.equal(calls.length, 0);
    assert.deepEqual((await stages(f.payment)).map(r => r.state), ["suppressed", "suppressed"]);
    assert.deepEqual(await usage(), { pushed: 0, reserved: 0 });
    assert.equal((await run()).calls.length, 0);
  });
}

test("OPR-AC3_SEND_EDIT: an edited report never sends the old payment link and keeps its stage", async () => {
  const f = await fixture();
  const [original] = await stages(f.payment);
  let successor: string | null = null;
  const first = await run(async input => {
    const target = await resolver(input);
    const changed = await changeTenantReport(f.payer, { paymentId: f.payment, requestId: randomUUID(),
      kind: "edit", amountMajor: 200, paidOn: "2026-11-29", last5: "54321" });
    assert.equal(changed.state, "changed", "OPR edit succeeded");
    if (changed.state === "changed") successor = changed.newPaymentId;
    return target;
  });
  assert.ok(successor, "OPR successor exists");
  assert.equal(first.calls.length, 0, "OPR stale payment link never sent");
  const [edited] = await stages(successor);
  assert.equal(edited.id === original.id, true, "OPR same logical stage");
  assert.equal(edited.state, "pending");
  assert.equal(edited.reason, "pre_send_failure");
  await db.query("UPDATE app.owner_payment_reminders SET retry_after=clock_timestamp()-interval '1 second' WHERE org_id=$1 AND id=$2", [ORG_ID, edited.id]);
  const retry = await run();
  assertPush(retry.calls, f.binding!.subject, successor, edited.id,
    "Synthetic property 12 月租金 NT$200，租客回報已繳，請確認是否已收到。");
});

test("OPR-AC4_SEND_COLLECTOR_CHANGED: final authorization refuses the former collector", async () => {
  const f = await fixture();
  let changed = false;
  const { calls } = await run(async input => {
    const target = await resolver(input);
    await db.query("UPDATE leases SET payee_bank_account_id=NULL WHERE org_id=$1 AND id=$2", [ORG_ID, f.lease]);
    changed = true;
    return target;
  });
  assert.equal(changed, true);
  assert.equal(calls.length, 0);
  assert.deepEqual((await stages(f.payment)).map(r => r.state), ["suppressed", "suppressed"]);
});

test("OPR-AC6_SEND_FLAG_RACE: flag or recipient opt-in revoked during resolution prevents a push", async () => {
  // Exercise the final gate, independently of runner's initial org discovery.
  const f = await fixture();
  let resolved = false;
  const { calls } = await run(async input => {
    const target = await resolver(input);
    await setOwnerPaymentFlags(db, false, ["owner_payment_reminders"]);
    resolved = true;
    return target;
  });
  assert.equal(resolved, true);
  assert.equal(calls.length, 0);
  assert.deepEqual(await usage(), { pushed: 0, reserved: 0 });
  assert.equal((await stages(f.payment))[0].state, "suppressed");
  // Day 3 is a separate stage; turn the feature back on and revoke opt-in
  // during its resolver call to prove the current binding is rechecked.
  await setOwnerPaymentFlags(db, true, ["owner_payment_reminders"]);
  await advanceToDay3(f.payment);
  resolved = false;
  const second = await run(async input => {
    const target = await resolver(input);
    await db.query("UPDATE line_account_links SET notification_opt_in=false WHERE org_id=$1 AND id=$2", [ORG_ID, f.binding!.linkId]);
    resolved = true;
    return target;
  });
  assert.equal(resolved, true);
  assert.equal(second.calls.length, 0);
  assert.deepEqual((await stages(f.payment)).map(r => r.state), ["suppressed", "suppressed"]);
  assert.deepEqual(await usage(), { pushed: 0, reserved: 0 });
});

for (const kind of ["unbound", "no encrypted recipient", "resolver returned null"] as const) {
  test(`OPR-AC5_SEND_NO_RECIPIENT: ${kind} suppresses the stage permanently`, async () => {
    const f = await fixture({ bind: kind !== "unbound", capture: kind !== "no encrypted recipient" });
    const count = await fallbackCount();
    const first = await run(kind === "resolver returned null" ? noRecipientResolver : resolver);
    assert.equal(first.calls.length, 0);
    assert.equal(first.result.noRecipient, 1);
    const row = (await stages(f.payment))[0];
    assert.deepEqual({ state: row.state, reason: row.reason, retry: row.retry_after, held: row.held },
      { state: "suppressed", reason: "suppressed", retry: null, held: false });
    assert.equal((await run()).result.claimed, 0, "OPR missing recipient is not retried");
    await advanceToDay3(f.payment);
    assert.equal((await run(kind === "resolver returned null" ? noRecipientResolver : resolver)).calls.length, 0);
    assert.deepEqual((await stages(f.payment)).map(r => r.state), ["suppressed", "suppressed"]);
    assert.equal(await fallbackCount(), count);
    assert.deepEqual(await usage(), { pushed: 0, reserved: 0 });
  });
}

test("OPR-AC6_SEND_ALLOWLIST: another allowed contact cannot authorize the current owner", async () => {
  const f = await fixture();
  const other = await syntheticOwner(db, ORG2_ID);
  await allowContacts([other.contact]);
  const denied = await run();
  assert.equal(denied.calls.length, 0);
  assert.equal(denied.result.noRecipient, 1);
  assert.equal((await stages(f.payment))[0].state, "suppressed");
  await allowContacts([f.owner.contact]);
  assert.equal((await run()).calls.length, 0, "OPR excluded stage is terminal");
});

test("OPR-AC6_SEND_PREFERENCE: the exact owner identity's action switch stops queued notices", async () => {
  const f = await fixture();
  let resolved = false;
  const first = await run(async input => {
    const target = await resolver(input);
    await db.query(`INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,principal_id,handoff_action)
      VALUES($1,'owner',$2,$3,false)`, [ORG_ID, f.owner.contact, f.owner.session.userId]);
    resolved = true;
    return target;
  });
  assert.equal(resolved, true);
  assert.equal(first.calls.length, 0);
  await advanceToDay3(f.payment);
  let checked = false;
  const day3 = await run(async input => { checked = true; return resolver(input); });
  assert.equal(checked, false, "OPR switched off before recipient resolution");
  assert.equal(day3.calls.length, 0);
  assert.deepEqual((await stages(f.payment)).map(r => r.state), ["suppressed", "suppressed"]);
  assert.deepEqual(await usage(), { pushed: 0, reserved: 0 });
});

test("OPR-AC4_SEND_CROSS_ORG: another allowed organization's bound owner cannot receive this report", async () => {
  const f = await fixture();
  const other = await syntheticOwner(db, ORG2_ID);
  const otherBinding = await bindOwner(other);
  await allowContacts([f.owner.contact, other.contact]);
  const [first] = await stages(f.payment);
  assert.equal(await asService(async () => (await db.query("SELECT * FROM app.owner_payment_reminder_claim($1,$2)", [ORG2_ID, first.id])).rowCount), 0);
  let correct = false;
  const sent = await run(async input => {
    correct = input.orgId === ORG_ID && input.contactId === f.owner.contact && input.linkId === f.binding!.linkId;
    return resolver(input);
  });
  assert.equal(correct, true, "OPR resolves only its own exact contact/link");
  assertPush(sent.calls, f.binding!.subject, f.payment, first.id,
    "Synthetic property 12 月租金 NT$100，租客回報已繳，請確認是否已收到。");
  // Even a resolver that supplies the other owner's usable address cannot
  // cross the final provider-scoped identity-hash check.
  await advanceToDay3(f.payment);
  const denied = await run(async () => resolver({ orgId: ORG2_ID, channelId: channel, contactId: other.contact, linkId: otherBinding.linkId }));
  assert.equal(denied.calls.length, 0, "OPR wrong identity suppressed");
  assert.equal((await stages(f.payment))[1].state, "suppressed");
});

test("OPR-AC5_SEND_PRE_SEND_FAILURE: transient resolver exception retries only after five minutes", async () => {
  const f = await fixture();
  const { calls } = await run(async () => { throw new Error("Synthetic resolver error"); });
  assert.equal(calls.length, 0);
  const [first] = await stages(f.payment);
  assert.equal(first.state, "pending");
  assert.equal(first.reason, "pre_send_failure");
  assert.ok(first.retry_after instanceof Date && first.retry_after.getTime() > Date.now() + 4 * 60_000);
  assert.equal(first.held, false);
  assert.equal((await run()).calls.length, 0);
  await db.query("UPDATE app.owner_payment_reminders SET retry_after=clock_timestamp()-interval '1 second' WHERE org_id=$1 AND id=$2", [ORG_ID, first.id]);
  const retry = await run();
  assertPush(retry.calls, f.binding!.subject, f.payment, first.id,
    "Synthetic property 12 月租金 NT$100，租客回報已繳，請確認是否已收到。");
});

test("OPR-AC5_SEND_CONCURRENCY: competing B-137 runs cannot send the same stage twice", async () => {
  const f = await fixture();
  const [oneRun, otherRun] = await Promise.all([run(), run()]);
  assert.equal(oneRun.calls.length + otherRun.calls.length, 1);
  assert.equal((await stages(f.payment))[0].state, "completed");
  assert.deepEqual(await usage(), { pushed: 1, reserved: 0 });
});

test("OPR-AC5_SEND_REJECTED: definitive provider rejection releases quota and does not retry", async () => {
  const f = await fixture();
  const first = await run(resolver, "failed");
  assert.equal(first.calls.length, 1);
  const row = (await stages(f.payment))[0];
  assert.deepEqual({ state: row.state, reason: row.reason, retry: row.retry_after, held: row.held },
    { state: "suppressed", reason: "suppressed", retry: null, held: false });
  assert.deepEqual(await usage(), { pushed: 0, reserved: 0 });
  assert.equal((await run()).calls.length, 0);
});

test("OPR-AC5_SEND_IN_FLIGHT: accepted push settles quota even if the report closes during transport", async () => {
  const f = await fixture();
  const transport = createCapturedLineTransport({ mode: "accepted" });
  const result = await runLinePushes({ env, resolver, origin: site, transport: {
    async push(request) {
      const outcome = await transport.push(request);
      await confirmPayment(f.manager, f.payment, { proxyOwnerConfirmed: true, proxyOwnerContactId: f.owner.contact });
      return outcome;
    },
  } });
  assert.equal(result.sent, 1);
  assert.equal(transport.calls.length, 1);
  assert.deepEqual((await stages(f.payment)).map(row => ({ state: row.state, held: row.held })),
    [{ state: "completed", held: false }, { state: "suppressed", held: false }]);
  assert.deepEqual(await usage(), { pushed: 1, reserved: 0 });
  assert.equal((await run()).calls.length, 0);
});

test("OPR-AC5_SEND_UNKNOWN: uncertain transport keeps the claim and shared quota hold without retry", async () => {
  const f = await fixture();
  const first = await run(resolver, "timeout");
  assert.equal(first.calls.length, 1);
  const row = (await stages(f.payment))[0];
  assert.equal(row.state, "claimed");
  assert.equal(row.held, true);
  assert.deepEqual(await usage(), { pushed: 0, reserved: 1 });
  assert.equal((await run()).calls.length, 0, "OPR uncertain stage is not reissued");
});

test("OPR-AC5_SEND_QUOTA: shared org and channel caps prevent dispatch", async () => {
  const f = await fixture();
  await db.query("SELECT app.b033_org_budget_set($1,$2,date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date,0)", [channel, ORG_ID]);
  assert.equal((await run()).calls.length, 0);
  assert.equal((await stages(f.payment))[0].state, "suppressed");
  await advanceToDay3(f.payment);
  await db.query("SELECT app.b033_org_budget_set($1,$2,date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date,180)", [channel, ORG_ID]);
  await db.query(`INSERT INTO public.line_push_usage(line_channel_id,period_month,pushed_count)
    VALUES($1,date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date,50)
    ON CONFLICT(line_channel_id,period_month) DO UPDATE SET pushed_count=50`, [channel]);
  assert.equal((await run()).calls.length, 0);
  assert.equal((await stages(f.payment))[1].state, "suppressed");
  assert.deepEqual(await usage(), { pushed: 50, reserved: 0 });
});

test("OPR-AC1_SEND_COPY_SCOPE: multi-month report has no approved push sentence", async () => {
  const f = await fixture({ multiMonth: true });
  assert.equal((await run()).calls.length, 0);
  assert.equal((await stages(f.payment))[0].state, "suppressed");
  await advanceToDay3(f.payment);
  assert.equal((await run()).calls.length, 0);
  assert.deepEqual((await stages(f.payment)).map(r => r.state), ["suppressed", "suppressed"]);
});

test("OPR-AC1_SEND_LOCALE_SCOPE: English draft copy is not eligible for a send", async () => {
  const f = await fixture();
  await db.query("UPDATE contacts SET locale='en' WHERE org_id=$1 AND id=$2", [ORG_ID, f.owner.contact]);
  assert.equal((await run()).calls.length, 0);
  assert.equal((await stages(f.payment))[0].state, "suppressed");
  await advanceToDay3(f.payment);
  assert.equal((await run()).calls.length, 0);
  assert.deepEqual((await stages(f.payment)).map(r => r.state), ["suppressed", "suppressed"]);
});

test("OPR-AC6_SEND_ACL: new gateways are service-only and schedule remains private", async () => {
  for (const signature of ["owner_payment_reminder_line_due(uuid,integer)", "owner_payment_reminder_line_context(uuid,uuid,uuid,uuid)",
    "owner_payment_reminder_line_reserve(uuid,uuid,uuid,uuid,jsonb,integer)", "owner_payment_reminder_finish(uuid,uuid,uuid,text)"]) {
    const rights = (await db.query("SELECT has_function_privilege('anon',$1,'EXECUTE') AS anon, has_function_privilege('authenticated',$1,'EXECUTE') AS auth, has_function_privilege('service_role',$1,'EXECUTE') AS service", ["app." + signature])).rows[0];
    assert.deepEqual(rights, { anon: false, auth: false, service: true });
  }
  const acl = (await db.query("SELECT relrowsecurity AS rls,has_table_privilege('service_role','app.owner_payment_reminders','SELECT') AS service FROM pg_class WHERE oid='app.owner_payment_reminders'::regclass")).rows[0];
  assert.deepEqual(acl, { rls: true, service: false });
});
