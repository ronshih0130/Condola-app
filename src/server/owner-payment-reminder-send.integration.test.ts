// OPR-AC1–AC6 / RD-08: normal B-137 entrypoint with disposable data only.
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { Client } from "pg";
import { decisionSession, selectOwnerAccount, setOwnerPaymentFlags, syntheticOwner } from "./b062-owner-payments.test.fixture";
import { prepareScreenshot, uploadScreenshot } from "./b086-screenshots";
import { changeTenantReport } from "./b117-report-change";
import { ownerPendingPayments } from "./b062-owner-payments";
import { confirmPayment, recordPayment, rejectPayment } from "./domain";
import { asApiRole } from "./esign/line-source-guard.test";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { providerUserHash } from "./line/identity-hash";
import { dispatchLinePush } from "./line/quota";
import { createLiveLineTransport } from "./line/live-transport";
import { linePushRunners, noRecipientResolver, runLinePushes } from "./line/push-runner";
import { parseLiffSelectors } from "./line/liff-url";
import { createLineFlow, exchangeLineSession, randomProof } from "./line/login-link";
import { lineHash } from "./line/login-token";
import { createLineRecipientResolver, rememberVerifiedRecipientOn } from "./line/recipient";
import type { LineRecipientResolver } from "./line/rent-pushes";
import { createCapturedLineTransport, type PushOutcome, type LineTransport } from "./line/transport";
import { createCaptureAdapter, enqueueDelivery, runDeliveryAttempts } from "./notification-delivery";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { pushText } from "./test-line-text";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const env = {
  B137_LINE_PUSH_ENABLED: "true",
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
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
let channel: string, provider: string;
let fetchCalls = 0;

test.before(() => {
  process.env.CONDOLA_SITE_URL = site;
  process.env.CONDOLA_ENV = "staging";
  globalThis.fetch = async () => {
    fetchCalls++;
    throw new Error("External HTTP forbidden in OPR test");
  };
});

test.beforeEach(async () => {
  // Every case starts from the seeded disposable database, including empty
  // reminder and quota state. The suite can stay in staging mode throughout.
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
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

test.afterEach(async () => {
  const completedClone = clone;
  clone = undefined;
  if (!completedClone) return;
  try { await db.end(); } finally { await completedClone.cleanup(); }
});

test.after(() => {
  globalThis.fetch = originalFetch;
  if (originalSite === undefined) delete process.env.CONDOLA_SITE_URL; else process.env.CONDOLA_SITE_URL = originalSite;
  if (originalEnvironment === undefined) delete process.env.CONDOLA_ENV; else process.env.CONDOLA_ENV = originalEnvironment;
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
  // Somebody who has joined: their address is confirmed.
  await db.query("UPDATE auth.users SET email_confirmed_at=coalesce(email_confirmed_at,now()) WHERE id=$1", [owner.session.userId]);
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

type Line = ["rent" | "utility" | "deposit" | "credit", number];
async function beforeReport(options: { bind?: boolean; capture?: boolean; multiMonth?: boolean | string[];
  propertyLabel?: string; /** Each month's lines, in minor units. */ lines?: Line[][]; currency?: "TWD" | "USD" } = {}) {
  const owner = await syntheticOwner(db);
  const payer = await decisionSession(db, USERS.tenant, "tenant");
  const manager = await decisionSession(db, USERS.manager, "staff", "manager");
  const contact = await one("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant AND archived_at IS NULL LIMIT 1", [ORG_ID, payer.userId]);
  const currency = options.currency ?? "TWD";
  const property = await one("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW',$3,'Asia/Taipei') RETURNING id", [ORG_ID, options.propertyLabel ?? "Synthetic property", currency]);
  await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary,effective_from) VALUES($1,$2,$3,10000,true,current_date-365)", [ORG_ID, property, owner.contact]);
  const unit = await one("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'Synthetic') RETURNING id", [ORG_ID, property]);
  const lease = await one("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported',current_date-60,current_date+365,$4,0) RETURNING id", [ORG_ID, property, unit, currency]);
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, contact]);
  await selectOwnerAccount(db, ORG_ID, property, lease, owner.contact);
  for (const [at, period] of (Array.isArray(options.multiMonth) ? options.multiMonth : options.multiMonth ? ["2026-11-01", "2026-12-01"] : ["2026-12-01"]).entries()) {
    const invoice = await one("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,$6,$5::date,$5::date,'open') RETURNING id", [ORG_ID, property, lease, randomUUID(), period, currency]);
    for (const [index, [chargeType, minor]] of (options.lines?.[at] ?? [["rent", 100000]] satisfies Line[]).entries()) {
      await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,$3,$4,'Synthetic',$5::bigint,$5::bigint)", [ORG_ID, invoice, index + 1, chargeType, minor]);
    }
  }
  return { owner, payer, manager, property, lease };
}

async function fixture(options: Parameters<typeof beforeReport>[0] = {}) {
  const { owner, payer, manager, property, lease } = await beforeReport(options);
  const payment = (await recordPayment(payer, { leaseId: lease, amountMajor: options.multiMonth ? 1500 : 100,
    paidOn: "2026-11-29", last5: "12345", reference: "" })).paymentId;
  const binding = options.bind === false ? null : await bindOwner(owner, options.capture);
  await allowContacts([owner.contact]);
  return { owner, payer, manager, property, lease, payment, binding };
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
async function budgetUsage() {
  return (await db.query<{ used: number; reserved: number }>(`SELECT coalesce(sum(used),0)::int AS used,
    coalesce(sum(reserved),0)::int AS reserved FROM app.b033_org_push_budgets WHERE line_channel_id=$1 AND org_id=$2`, [channel, ORG_ID])).rows[0];
}
async function expireBackoff(stageId: string) {
  await db.query("UPDATE app.owner_payment_reminders SET retry_after=clock_timestamp()-interval '1 second' WHERE org_id=$1 AND id=$2", [ORG_ID, stageId]);
}
function assertDeferred(row: StageRow, message: string) {
  assert.deepEqual({ state: row.state, reason: row.reason, held: row.held, claim: row.claim_id },
    { state: "pending", reason: "pre_send_failure", held: false, claim: null }, message);
  assert.ok(row.retry_after instanceof Date && row.retry_after.getTime() > Date.now() + 4 * 60_000, message);
}
async function stageAndQuotaSnapshot(payments: string[]) {
  return {
    stages: (await db.query("SELECT * FROM app.owner_payment_reminders WHERE payment_id=ANY($1::uuid[]) ORDER BY id", [payments])).rows,
    budgets: (await db.query("SELECT * FROM app.b033_org_push_budgets WHERE line_channel_id=$1 ORDER BY org_id,period_month", [channel])).rows,
    channelUsage: (await db.query("SELECT * FROM public.line_push_usage WHERE line_channel_id=$1 ORDER BY period_month", [channel])).rows,
  };
}
async function claimedContext(payment: string, contact: string) {
  const [first] = await stages(payment);
  return asService(async () => {
    await db.query("SELECT set_config('app.b120_env_v2','true',true)");
    const claim = (await db.query<{ stage_id: string; payment_id: string; claim_id: string }>(
      "SELECT * FROM app.owner_payment_reminder_claim($1,$2)", [ORG_ID, first.id])).rows[0];
    assert.ok(claim, "OPR valid service claim");
    const args = [ORG_ID, claim.stage_id, claim.payment_id, claim.claim_id];
    const context = (await db.query("SELECT app.owner_payment_reminder_line_context($1,$2,$3,$4) AS outcome", args)).rows[0].outcome;
    assert.equal(context.status, "ready", "OPR valid service context");
    assert.equal(context.contactId, contact);
    return { claim, args, context };
  });
}
async function gateway(sql: string, args: unknown[]) {
  return asService(async () => {
    await db.query("SELECT set_config('app.b120_env_v2','true',true)");
    return (await db.query(sql, args)).rows[0].outcome;
  });
}
const contextSql = "SELECT app.owner_payment_reminder_line_context($1,$2,$3,$4) AS outcome";
const reserveSql = "SELECT app.owner_payment_reminder_line_reserve($1,$2,$3,$4,$5,$6) AS outcome";
const finishSql = "SELECT app.owner_payment_reminder_finish($1,$2,$3,$4) AS outcome";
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
  // Spec-Change: PLT-55-AC8 — the link goes through LINE, for this company, to this payment. It was the page's own address.
  assert.equal(call.request.messages[0].type, "flex");
  assert.equal(pushText(call.request.messages[0]) === `${sentence}\n開啟租多啦\nhttps://liff.line.me/local-owner?${new URLSearchParams({ org: ORG_ID, next: `/o?payment=${payment}` })}`,
    true, "OPR approved copy and the payment's link");
}

function requestWindow(t: TestContext, transport: Pick<LineTransport, "push" | "preparePush">) {
  const key = Symbol.for("__cloudflare-context__");
  const globals = globalThis as Record<symbol, unknown>;
  const previous = globals[key];
  const oldEnv = Object.keys(env).map(k => [k, process.env[k]] as const);
  const work: Promise<unknown>[] = [];
  Object.assign(process.env, env);
  globals[key] = { ctx: { waitUntil: (p: Promise<unknown>) => work.push(p) } };
  t.after(() => {
    if (previous === undefined) delete globals[key]; else globals[key] = previous;
    for (const [k, v] of oldEnv) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });
  const original = linePushRunners.ownerPaymentReminder;
  const runner = t.mock.method(linePushRunners, "ownerPaymentReminder",
    (org: string, options: Parameters<typeof original>[1]) => original(org, { ...options, transport, resolveRecipient: resolver }));
  // Spec-Change: PLT-55 / G4: this lane asks the database for all companies at once whether anything is due. Here nothing is.
  t.mock.method(linePushRunners, "handoff", async () => ({ due: false, closed: 0, asked: 0, outcomes: {} }));
  const others = (Object.keys(linePushRunners) as (keyof typeof linePushRunners)[])
    .filter(name => name !== "ownerPaymentReminder" && name !== "handoff")
    .map(name => t.mock.method(linePushRunners, name, async () => { throw new Error("unexpected lane"); }));
  t.after(() => { for (const other of others) assert.equal(other.mock.callCount(), 0); });
  return { work, runner };
}

function latch() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

const reportForm = (leaseId: string) => ({ leaseId, amountMajor: 100, paidOn: "2026-12-18", last5: "12345", reference: "" });

for (const screenshot of [false, true]) {
  test(`OPR-AC1_REPORT_TIME: due-immediately gets sent within the same request window${screenshot ? " (B-086)" : ""}`,
    { timeout: 30000 }, async t => {
      const older = await fixture();
      const untouched = await stages(older.payment);
      const f = await beforeReport();
      const binding = await bindOwner(f.owner);
      await allowContacts([older.owner.contact, f.owner.contact.toUpperCase()]);
      const form: Parameters<typeof recordPayment>[1] = reportForm(f.lease);
      if (screenshot) {
        await setOwnerPaymentFlags(db, true, ["tenant_payment_screenshots"]);
        const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
        const intent = await prepareScreenshot(f.payer, { requestId: randomUUID(), leaseId: f.lease, mime: "image/png", size: png.length });
        form.screenshotIntentId = intent.intentId as string;
        await uploadScreenshot(f.payer, form.screenshotIntentId, async () => png, { seal: async () => {} });
      }
      const fallback = await fallbackCount();
      const captured = createCapturedLineTransport({ mode: "accepted" });
      const acceptance = latch();
      const { work, runner } = requestWindow(t, { push: async req => {
        await acceptance.promise;
        return captured.push(req);
      } });
      t.signal.addEventListener("abort", acceptance.release, { once: true });
      try {
        const result = await recordPayment(f.payer, form);
        const registered = work.length;
        const payment = result.paymentId;
        assert.deepEqual(result, { status: "submitted", paymentId: payment });
        assert.equal((await db.query("SELECT status FROM public.payments WHERE org_id=$1 AND id=$2", [ORG_ID, payment])).rows[0].status, "submitted");
        acceptance.release();
        await Promise.all(work);
        assert.equal(captured.calls.length, 1, "OPR_REPORT_TIME_EXPECTED_ONE");
        assert.equal(registered, 1);
        assert.equal(runner.mock.callCount(), 1);
        const [first, later] = await stages(payment);
        assertPush(captured.calls, binding.subject, payment, first.id,
          "Synthetic property 12 月租金 NT$100，租客回報已繳，請確認是否已收到。");
        assert.deepEqual([first.stage, first.state, first.held, later.stage, later.state], ["reported", "completed", false, "day3", "pending"]);
        assert.deepEqual((await db.query(`SELECT extract(epoch FROM due_at-reported_at)::int AS elapsed
          FROM app.owner_payment_reminders WHERE org_id=$1 AND payment_id=$2 ORDER BY due_at`, [ORG_ID, payment])).rows,
        [{ elapsed: 0 }, { elapsed: 259200 }]);
        if (screenshot) {
          assert.equal(JSON.stringify(await recordPayment(f.payer, form)), JSON.stringify(result));
          assert.equal(work.length, 1);
        }
        assert.deepEqual(await stages(older.payment), untouched);
        assert.deepEqual(await usage(), { pushed: 1, reserved: 0 });
        assert.deepEqual(await budgetUsage(), { used: 1, reserved: 0 });
        assert.equal(await fallbackCount(), fallback);
      } finally {
        acceptance.release();
        await Promise.all(work);
      }
    });
}

test("F14 / OPR-AC1,2: both owner kinds are denied by shared LINE and its Email fallback even with OPR enabled", async () => {
  const f = await fixture();
  assert.equal((await db.query("SELECT app.owner_payment_reminders_enabled($1) AS enabled", [ORG_ID])).rows[0].enabled, true);
  const before = await stageAndQuotaSnapshot([f.payment]);
  const beforeFallback = await fallbackCount();
  const transport = createCapturedLineTransport({ mode: "accepted" });
  const notices: string[] = [];
  for (const kind of ["owner_receipt_confirmation_requested", "owner_receipt_confirmation_reminder"]) {
    const notificationId = await one(`INSERT INTO public.notifications(org_id,recipient_contact_id,event_type,template_key,locale)
      VALUES($1,$2,$3,'fixture','en') RETURNING id`, [ORG_ID, f.owner.contact, kind]);
    notices.push(notificationId);
    const claimId = randomUUID();
    const request = { orgId: ORG_ID, notificationId, claimId, channelId: channel, persona: "owner" as const,
      to: f.binding!.subject, identityPepper: pepper, messages: [{ type: "text" as const, text: "fixture" }] };
    const denied = { status: "suppressed", reason: "first_release_event_denied" };
    assert.deepEqual(await dispatchLinePush(request, transport, env), denied, kind);
    assert.deepEqual(await dispatchLinePush(request, transport, env), denied, kind);
    assert.deepEqual((await db.query(`SELECT channel,status,error,counts_toward_quota FROM public.deliveries
      WHERE org_id=$1 AND b033_claim_id=$2`, [ORG_ID, claimId])).rows,
      [{ channel: "line", status: "skipped", error: denied.reason, counts_toward_quota: false }]);
    assert.equal((await db.query("SELECT status FROM public.notifications WHERE org_id=$1 AND id=$2", [ORG_ID, notificationId])).rows[0].status, "cancelled");
    assert.equal((await db.query("SELECT count(*)::int n FROM app.b033_push_reservations WHERE org_id=$1 AND claim_id=$2", [ORG_ID, claimId])).rows[0].n, 0);
    assert.equal((await db.query("SELECT count(*)::int n FROM app.b028_delivery_attempts WHERE org_id=$1 AND source_id=$2", [ORG_ID, notificationId])).rows[0].n, 0);
  }
  assert.equal(transport.calls.length, 0);
  assert.equal(await fallbackCount(), beforeFallback);
  assert.deepEqual(await stageAndQuotaSnapshot([f.payment]), before);

  // Simulate previously queued LINE-triggered Email work. The worker must
  // independently deny both attempts and leave one terminal record per claim.
  const attempts = await Promise.all(notices.map(id => enqueueDelivery(ORG_ID, "line_notification", id, `contact:${f.owner.contact}`, "email")));
  const email = createCaptureAdapter("email");
  await runDeliveryAttempts(ORG_ID, email, 100, { env });
  await runDeliveryAttempts(ORG_ID, email, 100, { env });
  assert.ok(email.captures.every(c => !notices.includes(c.sourceId)));
  for (const attempt of attempts) {
    assert.deepEqual((await db.query("SELECT status,attempt,failure_code FROM app.b028_delivery_attempts WHERE org_id=$1 AND id=$2", [ORG_ID, attempt])).rows,
      [{ status: "failed", attempt: 1, failure_code: "first_release_event_denied" }]);
    assert.equal((await db.query(`SELECT count(*)::int n FROM app.b028_delivery_attempt_events
      WHERE org_id=$1 AND attempt_id=$2 AND failure_code='first_release_event_denied'`, [ORG_ID, attempt])).rows[0].n, 1);
  }
});

test("F14 / OPR-AC1,2: real policy admits both stages once with quota and no fallback", async () => {
  const f = await fixture();
  assert.equal((await db.query("SELECT app.owner_payment_reminders_enabled($1) AS enabled", [ORG_ID])).rows[0].enabled, true);
  const transport = createCapturedLineTransport({ mode: "accepted" });
  let resolved = 0;
  const dispatch = () => runLinePushes({ env, transport, origin: site,
    resolver: async input => { resolved++; return resolver(input); } });
  const before = await fallbackCount();
  for (const stage of ["reported", "day3"]) {
    if (stage === "day3") await advanceToDay3(f.payment);
    const result = await dispatch();
    assert.equal(result.claimed, 1);
    assert.equal(result.sent, 1);
    const rows = await stages(f.payment);
    const admitted = rows.find(row => row.stage === stage)!;
    assert.equal(admitted.state, "completed");
    assert.equal(admitted.reason, "delivered");
    assert.equal(admitted.held, false);
    assert.equal((await dispatch()).claimed, 0);
    assert.deepEqual(await stages(f.payment), rows);
  }
  assert.equal(resolved, 2);
  assert.equal(transport.calls.length, 2);
  assert.deepEqual(await usage(), { pushed: 2, reserved: 0 });
  assert.deepEqual(await budgetUsage(), { used: 2, reserved: 0 });
  assert.equal(await fallbackCount(), before);
});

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

test("F14 / OPR-AC6: both admitted stages remain blocked when owner_payment_reminders is false", async () => {
  const f = await fixture();
  await advanceToDay3(f.payment);
  await setOwnerPaymentFlags(db, false, ["owner_payment_reminders"]);
  const before = await stageAndQuotaSnapshot([f.payment]);
  const beforeFallback = await fallbackCount();
  let resolved = 0;
  const { result, calls } = await run(async input => { resolved++; return resolver(input); });
  assert.equal(result.claimed, 0);
  assert.equal(result.sent, 0);
  assert.equal(resolved, 0);
  assert.ok(result.runners.some(r => r.runner === "ownerPaymentReminder" && "skipped" in r && r.skipped === "flag_off"));
  assert.equal(calls.length, 0);
  assert.deepEqual(await stageAndQuotaSnapshot([f.payment]), before);
  assert.equal(await fallbackCount(), beforeFallback);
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

test("OPR-AC4/AC6_SEND_CREDENTIAL_RACE: revocation during live token lookup prevents HTTP on either stage", async () => {
  const f = await fixture();
  let tokenLookups = 0, httpCalls = 0;
  const revoked: string[] = [];
  const quotaAtLookup: Awaited<ReturnType<typeof usage>>[] = [];
  const transport = createLiveLineTransport({ env,
    async resolveAccessToken(channelId) {
      assert.equal(channelId, channel);
      tokenLookups++;
      quotaAtLookup.push(await usage());
      if (tokenLookups === 1) {
        await setOwnerPaymentFlags(db, false, ["owner_payment_reminders"]);
        revoked.push("flag");
      } else {
        await db.query(`INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,principal_id,handoff_action)
          VALUES($1,'owner',$2,$3,false)`, [ORG_ID, f.owner.contact, f.owner.session.userId]);
        revoked.push("preference");
      }
      return "synthetic-token";
    },
    async fetchImpl() { httpCalls++; return new Response(null, { status: 200 }); },
  });
  const first = await runLinePushes({ env, transport, resolver, origin: site });
  assert.equal(tokenLookups, 1, "OPR credential lookup ran");
  assert.deepEqual(revoked, ["flag"], "OPR flag revocation committed during credential lookup");
  assert.equal(httpCalls, 0, "OPR_CREDENTIAL_REVOCATION: flag revoked during credential resolution reached HTTP");
  assert.equal(first.sent, 0);
  assert.deepEqual((await stages(f.payment)).map(row => row.state), ["suppressed", "pending"]);
  assert.deepEqual(await usage(), { pushed: 0, reserved: 0 });
  await setOwnerPaymentFlags(db, true, ["owner_payment_reminders"]);
  await advanceToDay3(f.payment);
  const day3 = await runLinePushes({ env, transport, resolver, origin: site });
  assert.equal(tokenLookups, 2, "OPR day-3 credential lookup ran");
  assert.deepEqual(revoked, ["flag", "preference"], "OPR preference revocation committed during credential lookup");
  assert.equal(httpCalls, 0, "OPR_CREDENTIAL_REVOCATION: preference revoked during credential resolution reached HTTP");
  assert.equal(day3.sent, 0);
  assert.deepEqual(quotaAtLookup, [{ pushed: 0, reserved: 0 }, { pushed: 0, reserved: 0 }], "OPR credentials resolved before any quota hold");
  assert.deepEqual((await stages(f.payment)).map(row => ({ state: row.state, held: row.held, claim: row.claim_id, reason: row.reason })),
    [{ state: "suppressed", held: false, claim: null, reason: "suppressed" }, { state: "suppressed", held: false, claim: null, reason: "suppressed" }]);
  assert.deepEqual(await usage(), { pushed: 0, reserved: 0 });
  assert.equal((await runLinePushes({ env, transport, resolver, origin: site })).claimed, 0);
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

test("OPR-AC6_SEND_GATEWAY_CROSS_ORG: mismatched org cannot read, reserve or settle another org's stage", async () => {
  const f = await fixture();
  const other = await syntheticOwner(db, ORG2_ID);
  await bindOwner(other);
  await allowContacts([f.owner.contact, other.contact]);
  assert.equal((await db.query("SELECT app.owner_payment_reminder_line_enabled($1) AS enabled", [ORG2_ID])).rows[0].enabled,
    true, "OPR other org is also enabled, so the denial must be scoped to the stage");
  const { claim, args, context } = await claimedContext(f.payment, f.owner.contact);
  const wrongScope = [ORG2_ID, ...args.slice(1)];
  const before = await stageAndQuotaSnapshot([f.payment]);
  assert.equal(await gateway(finishSql, [ORG2_ID, claim.stage_id, claim.claim_id, "first_release_event_denied"]), false);
  assert.deepEqual(await gateway(contextSql, wrongScope), { status: "suppressed" });
  assert.equal(await gateway(reserveSql, [...wrongScope, context, 50]), "suppressed");
  assert.equal(await gateway(finishSql, [ORG2_ID, claim.stage_id, claim.claim_id, "delivered"]), false);
  assert.deepEqual(await stageAndQuotaSnapshot([f.payment]), before, "OPR mismatched org leaves the unreserved stage and both quotas unchanged");

  assert.equal(await gateway(reserveSql, [...args, context, 50]), "reserved");
  assert.deepEqual(await usage(), { pushed: 0, reserved: 1 });
  assert.equal((await stages(f.payment))[0].held, true);
  await db.query("UPDATE app.owner_payment_reminders SET attempted_at=clock_timestamp()-interval '25 hours' WHERE id=$1", [claim.stage_id]);
  const held = await stageAndQuotaSnapshot([f.payment]);
  assert.equal(await gateway(finishSql, [ORG_ID, claim.stage_id, claim.claim_id, "first_release_event_denied"]), false,
    "F14 denial cannot release an existing OPR hold");
  assert.equal(await gateway("SELECT app.owner_payment_reminder_line_reconcile($1,$2) AS outcome", [ORG2_ID, claim.stage_id]), false);
  assert.equal(await gateway(finishSql, [ORG2_ID, claim.stage_id, claim.claim_id, "suppressed"]), false);
  assert.deepEqual(await stageAndQuotaSnapshot([f.payment]), held, "OPR mismatched org cannot release a real quota hold");
  assert.equal(await gateway(finishSql, [ORG_ID, claim.stage_id, claim.claim_id, "suppressed"]), true);
  assert.deepEqual(await usage(), { pushed: 0, reserved: 0 });
});

test("OPR-AC6_SEND_GATEWAY_OTHER_OWNER: unrelated same-org owner cannot read, reserve or settle the current owner's stage", async () => {
  const f = await fixture();
  const other = await fixture();
  await allowContacts([f.owner.contact, other.owner.contact]);
  const { claim, args, context } = await claimedContext(f.payment, f.owner.contact);
  const unrelated = await claimedContext(other.payment, other.owner.contact);
  const payments = [f.payment, other.payment];
  const wrongClaim = [ORG_ID, claim.stage_id, claim.payment_id, unrelated.claim.claim_id];
  const wrongPayment = [ORG_ID, claim.stage_id, unrelated.claim.payment_id, claim.claim_id];
  const before = await stageAndQuotaSnapshot(payments);
  assert.deepEqual(await gateway(contextSql, wrongClaim), { status: "suppressed" });
  // The old-payment path may report retry to the already-authorized claim
  // holder (B-117 replacement); it must never return the other payment's data.
  assert.deepEqual(await gateway(contextSql, wrongPayment), { status: "retry" });
  assert.equal(await gateway(reserveSql, [...wrongClaim, context, 50]), "suppressed");
  assert.equal(await gateway(reserveSql, [...wrongPayment, context, 50]), "retry");
  assert.equal(await gateway(reserveSql, [...args, unrelated.context, 50]), "retry", "OPR mismatched owner context cannot reserve");
  assert.equal(await gateway(finishSql, [ORG_ID, claim.stage_id, unrelated.claim.claim_id, "delivered"]), false);
  assert.deepEqual(await stageAndQuotaSnapshot(payments), before, "OPR mismatched owner leaves both claimed stages and quotas unchanged");

  // The unrelated owner's signed-in principal is denied even given a complete
  // victim tuple. Each call uses a fresh transaction after the expected ACL error.
  for (const [sql, parameters] of [[contextSql, args], [reserveSql, [...args, context, 50]],
    [finishSql, [ORG_ID, claim.stage_id, claim.claim_id, "delivered"]]] as const) {
    await db.query("BEGIN");
    try {
      await asApiRole(db, "authenticated");
      await db.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true)", [other.owner.session.userId, ORG_ID]);
      await assert.rejects(db.query(sql, [...parameters]), { code: "42501" });
    } finally { await db.query("ROLLBACK"); }
  }
  assert.deepEqual(await stageAndQuotaSnapshot(payments), before, "OPR unrelated principal did not mutate stage or quota");

  assert.equal(await gateway(reserveSql, [...args, context, 50]), "reserved");
  assert.deepEqual(await usage(), { pushed: 0, reserved: 1 });
  const held = await stageAndQuotaSnapshot(payments);
  assert.equal(await gateway(finishSql, [ORG_ID, claim.stage_id, unrelated.claim.claim_id, "suppressed"]), false);
  assert.deepEqual(await stageAndQuotaSnapshot(payments), held, "OPR unrelated claim cannot release a real quota hold");
  assert.equal(await gateway(finishSql, [ORG_ID, claim.stage_id, claim.claim_id, "suppressed"]), true);
  assert.equal(await gateway(finishSql, [ORG_ID, unrelated.claim.stage_id, unrelated.claim.claim_id, "suppressed"]), true);
  assert.deepEqual(await usage(), { pushed: 0, reserved: 0 });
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

for (const failure of ["exception", "deadline"] as const) {
  test(`OPR-AC5_SEND_CREDENTIAL_RETRY: transient credential ${failure}, then exactly one accepted push`, async () => {
    const f = await fixture();
    let lookups = 0;
    const keys: string[] = [];
    const transport = createLiveLineTransport({ env, timeoutMs: 20,
      async resolveAccessToken() {
        if (++lookups === 1) {
          if (failure === "exception") throw new Error("synthetic credential failure");
          return new Promise<never>(() => {});
        }
        return "synthetic-token";
      },
      async fetchImpl(_url, init) {
        keys.push(new Headers(init?.headers).get("X-Line-Retry-Key")!);
        return new Response(null, { status: 200 });
      },
    });
    const dispatch = () => runLinePushes({ env, transport, resolver, origin: site });
    assert.equal((await dispatch()).sent, 0);
    const [first] = await stages(f.payment);
    assertDeferred(first, "OPR_CREDENTIAL_RETRY: transient credentials lost the stage");
    assert.deepEqual(keys, []);
    assert.deepEqual(await usage(), { pushed: 0, reserved: 0 });
    assert.deepEqual(await budgetUsage(), { used: 0, reserved: 0 });
    assert.equal((await dispatch()).claimed, 0);
    assert.equal(lookups, 1);
    await expireBackoff(first.id);
    assert.equal((await dispatch()).sent, 1);
    assert.equal((await dispatch()).claimed, 0);
    assert.deepEqual(keys, [first.id], "OPR exactly one accepted push with the stable stage key");
    assert.equal(lookups, 2);
    assert.equal((await stages(f.payment))[0].state, "completed");
    assert.deepEqual(await usage(), { pushed: 1, reserved: 0 });
    assert.deepEqual(await budgetUsage(), { used: 1, reserved: 0 });
  });
}

for (const code of [429, 503]) {
  test(`OPR-AC5_SEND_HTTP_RETRY: ${code} releases both quota holds and retries the original key`, async () => {
    const f = await fixture();
    const keys: string[] = [];
    const transport = createLiveLineTransport({ env, resolveAccessToken: () => "synthetic-token",
      async fetchImpl(_url, init) {
        keys.push(new Headers(init?.headers).get("X-Line-Retry-Key")!);
        return new Response(null, { status: keys.length === 1 ? code : 200 });
      },
    });
    const dispatch = () => runLinePushes({ env, transport, resolver, origin: site });
    assert.equal((await dispatch()).sent, 0);
    const [first] = await stages(f.payment);
    assertDeferred(first, "OPR_HTTP_RETRY: definite non-acceptance must defer");
    assert.deepEqual(await usage(), { pushed: 0, reserved: 0 });
    assert.deepEqual(await budgetUsage(), { used: 0, reserved: 0 });
    assert.equal((await dispatch()).claimed, 0);
    assert.deepEqual(keys, [first.id]);
    await expireBackoff(first.id);
    assert.equal((await dispatch()).sent, 1);
    assert.equal((await dispatch()).claimed, 0);
    assert.deepEqual(keys, [first.id, first.id]);
    assert.equal((await stages(f.payment))[0].state, "completed");
    assert.deepEqual(await usage(), { pushed: 1, reserved: 0 });
    assert.deepEqual(await budgetUsage(), { used: 1, reserved: 0 });
  });
}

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

test("OPR-AC5_SEND_IN_FLIGHT_UNKNOWN: a timeout after payment closure releases the held quota", async () => {
  const f = await fixture();
  const transport = createCapturedLineTransport({ mode: "timeout" });
  const result = await runLinePushes({ env, resolver, origin: site, transport: {
    async push(request) {
      const outcome = await transport.push(request);
      await confirmPayment(f.manager, f.payment, { proxyOwnerConfirmed: true, proxyOwnerContactId: f.owner.contact });
      return outcome;
    },
  } });
  assert.equal(result.sent, 0);
  assert.equal(transport.calls.length, 1);
  assert.deepEqual((await stages(f.payment)).map(row => ({ state: row.state, held: row.held })),
    [{ state: "suppressed", held: false }, { state: "suppressed", held: false }], "OPR_CLOSED_HOLD: in-flight timeout leaked quota");
  assert.deepEqual(await usage(), { pushed: 0, reserved: 0 });
  assert.deepEqual(await budgetUsage(), { used: 0, reserved: 0 });
});

test("OPR-AC5_SEND_UNKNOWN: timeout holds quota through the retry-key window then releases it without a duplicate", async () => {
  const f = await fixture();
  let httpCalls = 0;
  const transport = createLiveLineTransport({ env, timeoutMs: 20, resolveAccessToken: () => "synthetic-token",
    async fetchImpl() { httpCalls++; return new Promise<never>(() => {}); },
  });
  const first = await runLinePushes({ env, transport, resolver, origin: site });
  assert.equal(first.sent, 0);
  assert.equal(httpCalls, 1);
  const row = (await stages(f.payment))[0];
  assert.equal(row.state, "claimed");
  assert.equal(row.held, true);
  assert.deepEqual(await usage(), { pushed: 0, reserved: 1 });
  assert.deepEqual(await budgetUsage(), { used: 0, reserved: 1 });
  assert.equal(await gateway(finishSql, [ORG_ID, row.id, row.claim_id, "pre_send_failure"]), false,
    "OPR_UNKNOWN_RETRY: a recorded uncertain delivery must never be reopened as a definite failure");
  await db.query("UPDATE app.owner_payment_reminders SET attempted_at=clock_timestamp()-interval '23 hours 59 minutes' WHERE id=$1", [row.id]);
  assert.equal((await run()).calls.length, 0, "OPR uncertain stage is not reissued");
  assert.equal((await stages(f.payment))[0].held, true);
  await db.query("UPDATE app.owner_payment_reminders SET attempted_at=clock_timestamp()-interval '24 hours 1 second' WHERE id=$1", [row.id]);
  const [a, b] = await Promise.all([run(), run()]);
  assert.equal(a.calls.length + b.calls.length, 0);
  const reconciled = (await stages(f.payment))[0];
  assert.deepEqual({ state: reconciled.state, held: reconciled.held, claim: reconciled.claim_id },
    { state: "suppressed", held: false, claim: null }, "OPR_UNKNOWN_EXPIRY: expired unknown claim still holds quota");
  assert.equal(reconciled.reason, "unknown_expired");
  assert.deepEqual(await usage(), { pushed: 0, reserved: 0 });
  assert.deepEqual(await budgetUsage(), { used: 0, reserved: 0 });
  assert.equal((await run()).calls.length, 0);
});

test("OPR-AC5_SEND_EXPIRY_LOCK_ORDER: a skipped hold cannot block its own settlement", async () => {
  const f = await fixture();
  assert.equal((await run(resolver, "timeout")).calls.length, 1);
  const [stage] = await stages(f.payment);
  assert.ok(stage.held && stage.claim_id);
  const args = [ORG_ID, stage.id];
  // Commit the backdate separately, as in SEND_UNKNOWN. A lock alone leaves xmin unchanged.
  await db.query("UPDATE app.owner_payment_reminders SET attempted_at=clock_timestamp()-interval '25 hours' WHERE org_id=$1 AND id=$2", args);
  const reconcile = "SELECT app.owner_payment_reminder_line_reconcile($1,$2) AS done";
  const other = new Client({ connectionString: clone!.url });
  await other.connect();
  let committed = false;
  try {
    // Pause the reconciler just after taking its stage lock. Choose this session
    // as the deadlock detector even though the fallback starts waiting first.
    await db.query("BEGIN");
    await db.query("SET LOCAL deadlock_timeout='250ms'");
    await db.query("SELECT 1 FROM app.owner_payment_reminders WHERE org_id=$1 AND id=$2 FOR UPDATE", args);
    await other.query("BEGIN");
    await other.query("SET LOCAL deadlock_timeout='10s'");
    await other.query("SET LOCAL statement_timeout='15s'");
    const pid = (await other.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    await asApiRole(other, "service_role");
    assert.equal((await other.query(reconcile, args)).rows[0].done, false);
    const fallback = other.query("SELECT * FROM app.owner_payment_reminder_claim($1,$2)", args)
      .then(result => result.rowCount, (error: { code?: string }) => error.code ?? "query failed");
    // The real fallback holds the payment and waits for this transaction's stage.
    let blocked = false;
    const until = Date.now() + 5000;
    while (!blocked && Date.now() < until) {
      blocked = (await db.query("SELECT pg_backend_pid()=ANY(pg_blocking_pids($1)) AS blocked", [pid])).rows[0].blocked;
      if (!blocked) await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(blocked, "fixture did not reach the payment-to-stage wait");
    await asApiRole(db, "service_role");
    const result = await db.query(reconcile, args).catch((error: { code?: string; where?: string }) => {
      const fk = /\bpayments\b/i.test(error.where ?? "") && /FOR KEY SHARE/i.test(error.where ?? "");
      throw new Error(`OPR_EXPIRY_LOCK_ORDER: SQLSTATE ${error.code} payment FK key-share=${fk}`);
    });
    assert.equal(result.rows[0].done, true);
    await db.query("COMMIT");
    assert.equal(await fallback, 0);
    await other.query("COMMIT");
    committed = true;
  } finally {
    try {
      if (!committed) await db.query("ROLLBACK");
    } finally {
      await other.end(); // also aborts an unfinished fallback transaction
    }
  }
  const [after] = await stages(f.payment);
  assert.deepEqual([after.state, after.held, after.claim_id, after.reason], ["suppressed", false, null, "unknown_expired"]);
  assert.deepEqual(await usage(), { pushed: 0, reserved: 0 });
  assert.deepEqual(await budgetUsage(), { used: 0, reserved: 0 });
  assert.equal((await run()).calls.length, 0);
});

test("OPR-AC5_SEND_FLAG_OFF_HOLD: expiry cleans a prior hold while new reminder sends are disabled", async () => {
  const f = await fixture();
  assert.equal((await run(resolver, "timeout")).calls.length, 1);
  const [first] = await stages(f.payment);
  await db.query("UPDATE app.owner_payment_reminders SET attempted_at=clock_timestamp()-interval '25 hours' WHERE id=$1", [first.id]);
  await setOwnerPaymentFlags(db, false, ["owner_payment_reminders"]);
  await advanceToDay3(f.payment);
  assert.equal((await run()).calls.length, 0);
  assert.deepEqual((await stages(f.payment)).map(row => ({ state: row.state, held: row.held })),
    [{ state: "suppressed", held: false }, { state: "pending", held: false }], "OPR_UNKNOWN_EXPIRY: flag-off cleanup leaked a hold or opened a send");
  assert.deepEqual(await usage(), { pushed: 0, reserved: 0 });
  assert.deepEqual(await budgetUsage(), { used: 0, reserved: 0 });
});

for (const action of ["confirmed", "rejected"] as const) {
  test(`OPR-AC4/AC5_SEND_CLOSED_HOLD: ${action} report releases a recorded unknown quota hold`, async () => {
    const f = await fixture();
    assert.equal((await run(resolver, "timeout")).calls.length, 1);
    assert.deepEqual(await budgetUsage(), { used: 0, reserved: 1 });
    await setOwnerPaymentFlags(db, false, ["owner_payment_reminders"]);
    if (action === "confirmed") await confirmPayment(f.manager, f.payment, { proxyOwnerConfirmed: true, proxyOwnerContactId: f.owner.contact });
    else await rejectPayment(f.manager, f.payment, "Synthetic correction", { quiet: true, bell: true });
    assert.deepEqual((await stages(f.payment)).map(row => ({ state: row.state, held: row.held })),
      [{ state: "suppressed", held: false }, { state: "suppressed", held: false }], "OPR_CLOSED_HOLD: closed report left a quota hold");
    assert.deepEqual(await usage(), { pushed: 0, reserved: 0 });
    assert.deepEqual(await budgetUsage(), { used: 0, reserved: 0 });
    assert.equal((await run()).calls.length, 0);
  });
}

test("OPR-AC4/AC5_SEND_CLOSED_HOLD_BUSY: quota contention preserves payment closure and the runner retries cleanup", async () => {
  const f = await fixture();
  assert.equal((await run(resolver, "timeout")).calls.length, 1);
  const locker = new Client({ connectionString: clone!.url });
  await locker.connect();
  try {
    await locker.query("BEGIN");
    await locker.query("SELECT 1 FROM app.b033_org_push_budgets WHERE line_channel_id=$1 AND org_id=$2 FOR UPDATE", [channel, ORG_ID]);
    await confirmPayment(f.manager, f.payment, { proxyOwnerConfirmed: true, proxyOwnerContactId: f.owner.contact });
    assert.deepEqual((await stages(f.payment)).map(row => ({ state: row.state, held: row.held })),
      [{ state: "suppressed", held: true }, { state: "suppressed", held: false }]);
  } finally {
    await locker.query("ROLLBACK");
    await locker.end();
  }
  assert.equal((await run()).calls.length, 0);
  assert.equal((await stages(f.payment))[0].held, false, "OPR_CLOSED_HOLD: runner did not clean up after quota contention");
  assert.deepEqual(await usage(), { pushed: 0, reserved: 0 });
  assert.deepEqual(await budgetUsage(), { used: 0, reserved: 0 });
});

test("OPR-AC4/AC5_SEND_ABANDONED_HOLD: a fresh closed in-flight claim is conserved until its settlement grace expires", async () => {
  const f = await fixture();
  const { claim, args, context } = await claimedContext(f.payment, f.owner.contact);
  assert.equal(await gateway(reserveSql, [...args, context, 50]), "reserved");
  await confirmPayment(f.manager, f.payment, { proxyOwnerConfirmed: true, proxyOwnerContactId: f.owner.contact });
  assert.equal((await run()).calls.length, 0);
  assert.equal((await stages(f.payment))[0].held, true);
  await db.query("UPDATE app.owner_payment_reminders SET attempted_at=clock_timestamp()-interval '5 minutes 1 second' WHERE id=$1", [claim.stage_id]);
  assert.equal((await run()).calls.length, 0);
  assert.equal((await stages(f.payment))[0].held, false, "OPR_CLOSED_HOLD: abandoned closed claim still holds quota");
  assert.deepEqual(await usage(), { pushed: 0, reserved: 0 });
  assert.deepEqual(await budgetUsage(), { used: 0, reserved: 0 });
});

for (const cap of ["missing org budget", "org budget exhausted", "channel quota exhausted"] as const) {
  test(`OPR-AC5_SEND_QUOTA: ${cap} defers and resumes after capacity is restored`, async () => {
    const f = await fixture();
    if (cap === "missing org budget") {
      await db.query("DELETE FROM app.b033_org_push_budgets WHERE line_channel_id=$1 AND org_id=$2", [channel, ORG_ID]);
    } else if (cap === "org budget exhausted") {
      await db.query("SELECT app.b033_org_budget_set($1,$2,date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date,0)", [channel, ORG_ID]);
    } else {
      await db.query(`INSERT INTO public.line_push_usage(line_channel_id,period_month,pushed_count)
        VALUES($1,date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date,50)
        ON CONFLICT(line_channel_id,period_month) DO UPDATE SET pushed_count=50`, [channel]);
    }
    assert.equal((await run()).calls.length, 0);
    const [first] = await stages(f.payment);
    assertDeferred(first, "OPR_QUOTA_DEFER: quota exhaustion permanently lost a stage");
    assert.deepEqual(await usage(), { pushed: cap === "channel quota exhausted" ? 50 : 0, reserved: 0 });
    assert.deepEqual(await budgetUsage(), { used: 0, reserved: 0 });
    assert.equal((await run()).result.claimed, 0);
    await db.query("SELECT app.b033_org_budget_set($1,$2,date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date,180)", [channel, ORG_ID]);
    await db.query("UPDATE public.line_push_usage SET pushed_count=0 WHERE line_channel_id=$1", [channel]);
    await expireBackoff(first.id);
    const retried = await run();
    assertPush(retried.calls, f.binding!.subject, f.payment, first.id,
      "Synthetic property 12 月租金 NT$100，租客回報已繳，請確認是否已收到。");
    assert.deepEqual(await usage(), { pushed: 1, reserved: 0 });
    assert.deepEqual(await budgetUsage(), { used: 1, reserved: 0 });
  });
}

// Spec-Change: PLT-55-AC15 (approved 12/19) — a report over several months has a sentence now, with the range of months.
// Spec-Change: PLT-55-AC15 (Design 12/23) — across a year the range is written with spaces, as on the owner's page.
for (const [kind, multiMonth, months] of [["one year", true, "11–12 月租金"], ["two years", ["2025-12-01", "2026-01-01"], "2025 年 12 月–2026 年 1 月租金"]] as const) {
  test(`PLT-55-AC15: a report over months of ${kind} names the range at both stages`, async () => {
    const f = await fixture({ multiMonth: multiMonth === true ? true : [...multiMonth] });
    const first = await run();
    assertPush(first.calls, f.binding!.subject, f.payment, (await stages(f.payment))[0].id,
      `Synthetic property ${months} NT$1,500，租客回報已繳，請確認是否已收到。`);
    await advanceToDay3(f.payment);
    assertPush((await run()).calls, f.binding!.subject, f.payment, (await stages(f.payment))[1].id,
      `Synthetic property ${months} NT$1,500 尚待你確認是否已收到。`);
  });
}

// Spec-Change: PLT-55-AC8/AC15 — a payment for a bill with more than rent on it is told to the owner too, and isn't called rent.
// Until now both stages stayed silent (OPR-AC1_SEND_RENT_ONLY, and the range with such a bill).
for (const [kind, multiMonth, lines, months] of [
  ["rent plus electricity", false, [[["rent", 100000], ["utility", 50000]]], "12 月帳單"],
  ["electricity alone", false, [[["utility", 100000]]], "12 月帳單"],
  ["the first month with the deposit", false, [[["rent", 100000], ["deposit", 200000]]], "12 月帳單"],
  ["bills of two years", ["2026-12-01", "2027-01-01"], [[["rent", 50000], ["utility", 50000]], [["rent", 100000]]], "2026 年 12 月–2027 年 1 月帳單"],
  ["a mixed month and a month of rent", true, [[["rent", 50000], ["utility", 50000]], [["rent", 100000]]], "11–12 月帳單"],
  ["a month of rent and a mixed month", true, [[["rent", 100000]], [["rent", 100000], ["utility", 50000]]], "11–12 月帳單"],
  ["electricity of NT$0", false, [[["rent", 100000], ["utility", 0]]], "12 月租金"],
] as [string, boolean | string[], Line[][], string][]) {
  test(`PLT-55-AC8: the owner hears of a payment for ${kind} at both stages`, async () => {
    const f = await fixture({ multiMonth, lines });
    const amount = multiMonth ? "1,500" : "100", rent = months.endsWith("月租金");
    const first = await run();
    assertPush(first.calls, f.binding!.subject, f.payment, (await stages(f.payment))[0].id,
      `Synthetic property ${months}${rent ? ` NT$${amount}，租客回報已繳，請確認是否已收到。` : `，租客回報已繳 NT$${amount}，請確認是否已收到。`}`);
    await advanceToDay3(f.payment);
    assertPush((await run()).calls, f.binding!.subject, f.payment, (await stages(f.payment))[1].id,
      `Synthetic property ${months}${rent ? ` NT$${amount} 尚待你確認是否已收到。` : `，租客回報已繳 NT$${amount}，尚待你確認是否已收到。`}`);
  });
}

test("PLT-55-AC8: the bill beside the one that is paid doesn't count", async () => {
  const f = await fixture({ multiMonth: ["2026-12-01", "2027-01-01"], lines: [[["rent", 200000]], [["utility", 50000]]] });
  assertPush((await run()).calls, f.binding!.subject, f.payment, (await stages(f.payment))[0].id,
    "Synthetic property 12 月租金 NT$1,500，租客回報已繳，請確認是否已收到。");
});

test("PLT-55-AC8: the answer for a mixed bill has no month that an older app would call rent", async () => {
  const mixed = await fixture({ lines: [[["rent", 100000], ["utility", 50000]]] });
  const { context } = await claimedContext(mixed.payment, mixed.owner.contact);
  assert.deepEqual([context.month, context.months], [undefined, undefined]);
  assert.deepEqual(context.bills, { from: "2026-12", to: "2026-12", charges: [{ sign: 1, chargeType: "rent" }, { sign: 1, chargeType: "utility" }] });
  const credit = await fixture({ lines: [[["rent", 100000], ["credit", -10000]]] });
  assert.deepEqual((await claimedContext(credit.payment, credit.owner.contact)).context.bills.charges.map((line: { sign: number }) => line.sign).sort(), [-1, 1]);
  const rent = (await claimedContext(...await fixture().then(f => [f.payment, f.owner.contact] as const))).context;
  assert.deepEqual([rent.month, rent.bills], [12, undefined]);
});

for (const [kind, propertyLabel] of [
  ["consecutive digits", "Synthetic 000000"],
  ["Taiwan ID shape", "Synthetic A123456789"],
  ["email", "Synthetic person@example.invalid"],
  ["fullwidth digits", "Synthetic ０９００００００００"],
  ["formatted phone", "Synthetic 0900-000-000"],
  ["street address", "信義路五段7號3樓"],
] as const) {
  // Spec-Change: OPR-AC1/2 — a refused name no longer stops the message; the message leaves the property out.
  test(`OPR-AC1/AC2_SEND_PRIVATE_LABEL: ${kind} never reaches LINE; each stage goes out once without the property`, async t => {
    const f = await fixture({ propertyLabel });
    const warning = t.mock.method(console, "warn", () => {});
    const first = await run();
    assert.ok(!JSON.stringify(first.calls).includes(propertyLabel), "OPR_UNSAFE_PROPERTY: private property label reached LINE");
    assertPush(first.calls, f.binding!.subject, f.payment, (await stages(f.payment))[0].id,
      "12 月租金 NT$100，租客回報已繳，請確認是否已收到。");
    assert.deepEqual((await stages(f.payment)).map(row => row.state), ["completed", "pending"]);
    assert.equal((await run()).result.claimed, 0);
    assert.equal(warning.mock.callCount(), 1, "OPR unsafe label logged once for reported stage");
    await advanceToDay3(f.payment);
    const later = await run();
    assert.ok(!JSON.stringify(later.calls).includes(propertyLabel), "OPR_UNSAFE_PROPERTY: private property label reached day-3 LINE");
    assertPush(later.calls, f.binding!.subject, f.payment, (await stages(f.payment))[1].id, "12 月租金 NT$100 尚待你確認是否已收到。");
    assert.deepEqual((await stages(f.payment)).map(row => row.state), ["completed", "completed"]);
    assert.equal((await run()).result.claimed, 0);
    assert.deepEqual(warning.mock.calls.map(call => call.arguments), [
      ["owner_payment_reminder_unsafe_property_label"], ["owner_payment_reminder_unsafe_property_label"],
    ], "OPR one fixed diagnostic per stage with no private data");
    assert.deepEqual(await usage(), { pushed: 2, reserved: 0 });
  });
}

test("OPR-AC1_SEND_DISPLAY_LABEL: approved property slot uses the display label alone", async () => {
  const f = await fixture({ propertyLabel: "  Synthetic 5F  " });
  await db.query("UPDATE properties SET address_display='Synthetic private address 000000' WHERE org_id=$1 AND id=$2", [ORG_ID, f.property]);
  const { calls } = await run();
  const [first] = await stages(f.payment);
  assertPush(calls, f.binding!.subject, f.payment, first.id,
    "Synthetic 5F 12 月租金 NT$100，租客回報已繳，請確認是否已收到。");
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

test("OPR-AC1_SEND_CURRENCY_SCOPE: a non-TWD report is suppressed for both stages", async () => {
  const f = await fixture({ currency: "USD" });
  assert.equal((await db.query("SELECT currency FROM payments WHERE org_id=$1 AND id=$2", [ORG_ID, f.payment])).rows[0].currency, "USD");
  assert.equal((await run()).calls.length, 0, "OPR_NON_TWD: non-TWD amount reached LINE");
  assert.equal((await stages(f.payment))[0].state, "suppressed");
  await advanceToDay3(f.payment);
  assert.equal((await run()).calls.length, 0, "OPR_NON_TWD: non-TWD day-3 amount reached LINE");
  assert.deepEqual((await stages(f.payment)).map(row => row.state), ["suppressed", "suppressed"]);
  assert.deepEqual(await usage(), { pushed: 0, reserved: 0 });
  assert.deepEqual(await budgetUsage(), { used: 0, reserved: 0 });
});

test("OPR-AC6_SEND_ACL: new gateways are service-only and schedule remains private", async () => {
  for (const signature of ["owner_payment_reminder_line_due(uuid,integer)", "owner_payment_reminder_line_context(uuid,uuid,uuid,uuid)",
    "owner_payment_reminder_line_reserve(uuid,uuid,uuid,uuid,jsonb,integer)", "owner_payment_reminder_finish(uuid,uuid,uuid,text)",
    "owner_payment_reminder_line_reconcile(uuid,uuid)"]) {
    const rights = (await db.query("SELECT has_function_privilege('anon',$1,'EXECUTE') AS anon, has_function_privilege('authenticated',$1,'EXECUTE') AS auth, has_function_privilege('service_role',$1,'EXECUTE') AS service", ["app." + signature])).rows[0];
    assert.deepEqual(rights, { anon: false, auth: false, service: true });
  }
  const acl = (await db.query("SELECT relrowsecurity AS rls,has_table_privilege('service_role','app.owner_payment_reminders','SELECT') AS service FROM pg_class WHERE oid='app.owner_payment_reminders'::regclass")).rows[0];
  assert.deepEqual(acl, { rls: true, service: false });
  const triggerAcl = (await db.query(
    "SELECT has_function_privilege('anon',$1,'EXECUTE') AS anon,has_function_privilege('authenticated',$1,'EXECUTE') AS auth,has_function_privilege('service_role',$1,'EXECUTE') AS service",
    ["app.owner_payment_reminder_release_closed_hold()"])).rows[0];
  assert.deepEqual(triggerAcl, { anon: false, auth: false, service: false });
});

async function readyReport() {
  const f = await beforeReport();
  const binding = await bindOwner(f.owner);
  await allowContacts([f.owner.contact]);
  return { ...f, binding };
}

async function reportedDue(payment: string, org = ORG_ID) {
  return asService(async () => {
    await db.query("SELECT set_config('app.b120_env_v2','true',true)");
    return (await db.query("SELECT app.owner_payment_reminder_reported_due($1,$2) AS id", [org, payment])).rows;
  });
}

test("OPR-AC6: targeted SQL checks every current admission gate without changing pending work", async () => {
  const f = await fixture();
  const [first] = await stages(f.payment);
  const before = await stageAndQuotaSnapshot([f.payment]);
  const eligible = [{ id: first.id }];
  assert.deepEqual(await reportedDue(f.payment), eligible);
  assert.deepEqual(await reportedDue(f.payment, ORG2_ID), []);
  for (const gate of ["owner_payment_reminders", "line_platform", "line_push", "notification_delivery_v2",
    "line_owner_portal", "owner_proxy_confirm", "mgt176_payee_s1", "payment_results_v2", "notification_center_v2", "brand_v3"]) {
    await db.query("UPDATE organizations SET feature_flags=jsonb_set(feature_flags,ARRAY[$2::text],'false') WHERE id=$1", [ORG_ID, gate]);
    assert.deepEqual(await reportedDue(f.payment), [], "org " + gate);
    await db.query("UPDATE organizations SET feature_flags=jsonb_set(feature_flags,ARRAY[$2::text],'true') WHERE id=$1", [ORG_ID, gate]);
    if (gate === "brand_v3") continue;
    const prior = (await db.query("SELECT value FROM platform_settings WHERE key=$1", [gate])).rows[0].value;
    for (const override of [{ enabled: false }, { allowed_org_ids: [ORG2_ID] },
      ...(["owner_payment_reminders", "owner_proxy_confirm", "mgt176_payee_s1"].includes(gate)
        ? [{ expires_at: "2020-01-01T00:00:00Z" }] : [])]) {
      await db.query("UPDATE platform_settings SET value=$2 WHERE key=$1", [gate, { ...prior, ...override }]);
      assert.deepEqual(await reportedDue(f.payment), [], "platform " + gate);
    }
    await db.query("UPDATE platform_settings SET value=$2 WHERE key=$1", [gate, prior]);
    assert.deepEqual(await reportedDue(f.payment), eligible);
  }
  for (const list of [[], [randomUUID()], [f.owner.contact, "malformed"]]) {
    await allowContacts(list);
    assert.deepEqual(await reportedDue(f.payment), []);
  }
  await allowContacts([f.owner.contact.toUpperCase()]);
  assert.deepEqual(await reportedDue(f.payment), eligible);
  await db.query(`INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,principal_id,handoff_action)
    VALUES($1,'owner',$2,$3,false)`, [ORG_ID, f.owner.contact, f.owner.session.userId]);
  assert.deepEqual(await reportedDue(f.payment), []);
  assert.deepEqual(await stageAndQuotaSnapshot([f.payment]), before);
});

test("OPR-AC2/3/5: first-attempt lookup excludes retries, stale reports, day 3 and edits", async () => {
  const f = await fixture();
  const [first] = await stages(f.payment);
  // A late Taipei report is eligible immediately. Keep the original elapsed-time constraint.
  await db.query(`WITH late AS (SELECT (date_trunc('day',clock_timestamp() AT TIME ZONE 'Asia/Taipei')-interval '1 minute')
      AT TIME ZONE 'Asia/Taipei' AS sent_at)
    UPDATE app.owner_payment_reminders SET reported_at=late.sent_at,due_at=late.sent_at
    FROM late WHERE id=$1`, [first.id]);
  assert.deepEqual(await reportedDue(f.payment), [{ id: first.id }]);
  await db.query("UPDATE app.owner_payment_reminders SET retry_after=clock_timestamp()+interval '5 minutes' WHERE id=$1", [first.id]);
  assert.deepEqual(await reportedDue(f.payment), []);
  await expireBackoff(first.id);
  assert.deepEqual(await reportedDue(f.payment), [{ id: first.id }]);
  await db.query("UPDATE app.owner_payment_reminders SET attempted_at=clock_timestamp()-interval '10 minutes' WHERE id=$1", [first.id]);
  assert.deepEqual(await reportedDue(f.payment), []);
  await db.query("UPDATE app.owner_payment_reminders SET attempted_at=NULL WHERE id=$1", [first.id]);
  await advanceToDay3(f.payment);
  assert.deepEqual(await reportedDue(f.payment), []);
  const fresh = await fixture();
  const edit = await changeTenantReport(fresh.payer, { paymentId: fresh.payment, requestId: randomUUID(), kind: "edit",
    amountMajor: 200, paidOn: "2026-12-18", last5: "54321" });
  assert.ok(edit.state === "changed" && edit.newPaymentId);
  assert.deepEqual(await reportedDue(fresh.payment), []);
  assert.deepEqual(await reportedDue(edit.newPaymentId), []);
});

for (const gate of ["line_push", "owner_payment_reminders"]) {
  test(`OPR-AC1/6: ${gate} OFF leaves the committed response, payment, audit and quotas intact`, async t => {
    const f = await readyReport();
    await db.query("UPDATE platform_settings SET value=jsonb_set(value,'{enabled}','false') WHERE key=$1", [gate]);
    const captured = createCapturedLineTransport({ mode: "accepted" });
    const { work } = requestWindow(t, captured);
    const result = await recordPayment(f.payer, reportForm(f.lease));
    assert.equal(JSON.stringify(result), JSON.stringify({ paymentId: result.paymentId, status: "submitted" }));
    const snapshot = async () => ({
      payment: (await db.query("SELECT * FROM payments WHERE id=$1", [result.paymentId])).rows,
      audit: (await db.query("SELECT * FROM audit_log WHERE org_id=$1 ORDER BY id", [ORG_ID])).rows,
      schedule: await stageAndQuotaSnapshot([result.paymentId]), fallback: await fallbackCount(),
    });
    const before = await snapshot();
    await Promise.all(work);
    assert.equal(work.length, 1);
    assert.deepEqual(await snapshot(), before);
    assert.equal(captured.calls.length, 0);
    assert.deepEqual((await stages(result.paymentId)).map(s => s.state), gate === "line_push" ? ["pending", "pending"] : []);
  });
}

// Interpose only at the indicated boundary. All SQL, commits and rollbacks use real connections.
function interceptQuery(t: TestContext, before: (sql: string) => Promise<void>) {
  const query = Client.prototype.query;
  return t.mock.method(Client.prototype, "query", async function(this: Client, sql: string, ...args: unknown[]) {
    if (this !== db && typeof sql === "string") await before(sql);
    return Reflect.apply(query, this, [sql, ...args]);
  });
}

for (const winner of ["kick", "cron"]) {
  test(`OPR-AC5: ${winner} wins a concurrent report and cron claim`, { timeout: 30000 }, async t => {
    const f = await readyReport();
    const captured = createCapturedLineTransport({ mode: "accepted" });
    const kick = latch(), cron = latch(), submitting = latch(), accept = latch();
    const { work } = requestWindow(t, { push: async req => {
      submitting.release();
      await accept.promise;
      return captured.push(req);
    } });
    const release = () => { kick.release(); cron.release(); accept.release(); };
    t.signal.addEventListener("abort", release, { once: true });
    const listed = latch();
    const barrier = interceptQuery(t, async sql => {
      if (sql.includes("app.owner_payment_reminder_reported_due(")) await kick.promise;
      if (sql.includes("app.owner_payment_reminder_line_reconcile(")) {
        // Cron has already selected this stage, but has not yet claimed it.
        listed.release();
        await cron.promise;
      }
    });
    const result = await recordPayment(f.payer, reportForm(f.lease));
    assert.equal(work.length, 1);
    const tick = run();
    try {
      await listed.promise;
      (winner === "kick" ? kick : cron).release();
      await submitting.promise;
      const [held] = await stages(result.paymentId);
      assert.ok(held.held && held.claim_id);
      assert.deepEqual(await reportedDue(result.paymentId), []);
      if (winner === "kick") {
        cron.release();
        await tick;
      } else {
        kick.release();
        await Promise.all(work);
      }
      accept.release();
      await Promise.all([tick, ...work]);
      barrier.mock.restore();
      assert.equal(await gateway(finishSql, [ORG_ID, held.id, held.claim_id, "delivered"]), false);
      await run();
      assertPush(captured.calls, f.binding.subject, result.paymentId, held.id,
        "Synthetic property 12 月租金 NT$100，租客回報已繳，請確認是否已收到。");
      assert.deepEqual(await usage(), { pushed: 1, reserved: 0 });
      assert.deepEqual(await budgetUsage(), { used: 1, reserved: 0 });
      assert.equal((await stages(result.paymentId))[0].held, false);
    } finally {
      release();
      await Promise.allSettled([tick, ...work]);
    }
  });
}

for (const failure of ["lookup", "credential", "org budget", "channel quota", "timeout", "finish"] as const) {
  test(`OPR-AC5: ${failure} cannot change report success or cause a second submission`, async t => {
    const f = await readyReport();
    if (failure === "org budget") {
      await db.query("SELECT app.b033_org_budget_set($1,$2,date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date,0)", [channel, ORG_ID]);
    }
    if (failure === "channel quota") {
      await db.query(`INSERT INTO public.line_push_usage(line_channel_id,period_month,pushed_count)
        VALUES($1,date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date,50)
        ON CONFLICT(line_channel_id,period_month) DO UPDATE SET pushed_count=50`, [channel]);
    }
    const warning = t.mock.method(console, "warn", () => {});
    const captured = createCapturedLineTransport({ mode: failure === "timeout" ? "timeout" : "accepted" });
    let attempts = 0;
    const fault = interceptQuery(t, async sql => {
      if ((failure === "lookup" && sql.includes("app.owner_payment_reminder_reported_due("))
          || (failure === "finish" && sql.includes("app.owner_payment_reminder_finish("))) {
        attempts++;
        throw new Error("private query failure");
      }
    });
    const { work, runner } = requestWindow(t, failure === "credential" ? {
      push: captured.push, preparePush: async () => { throw new Error("private credential failure"); },
    } : captured);
    const result = await recordPayment(f.payer, reportForm(f.lease));
    await Promise.all(work);
    fault.mock.restore();
    runner.mock.restore();
    assert.equal(work.length, 1);
    assert.equal(result.status, "submitted");
    assert.equal(attempts, failure === "finish" ? 2 : failure === "lookup" ? 1 : 0);
    const [first] = await stages(result.paymentId);
    const held = failure === "timeout" || failure === "finish";
    assert.deepEqual(warning.mock.calls.map(c => c.arguments),
      [[held || failure === "lookup" ? "owner_payment_reminder_kick_unknown" : "owner_payment_reminder_kick_retry"]]);
    assert.equal(captured.calls.length, held ? 1 : 0);
    assert.deepEqual(await usage(), { pushed: failure === "channel quota" ? 50 : 0, reserved: held ? 1 : 0 });
    assert.deepEqual(await budgetUsage(), { used: 0, reserved: held ? 1 : 0 });
    if (held) {
      assert.equal(first.held, true);
      assert.equal((await run()).calls.length, 0);
      await db.query("UPDATE app.owner_payment_reminders SET attempted_at=clock_timestamp()-interval '25 hours' WHERE id=$1", [first.id]);
      assert.equal((await run()).calls.length, 0);
      assert.equal((await stages(result.paymentId))[0].state, "suppressed");
      assert.deepEqual(await usage(), { pushed: 0, reserved: 0 });
      assert.deepEqual(await budgetUsage(), { used: 0, reserved: 0 });
    } else {
      assert.equal(first.state, "pending");
      if (failure !== "lookup") {
        assertDeferred(first, failure);
        await expireBackoff(first.id);
        assert.deepEqual(await reportedDue(result.paymentId), []);
      }
      await db.query("SELECT app.b033_org_budget_set($1,$2,date_trunc('month',now() AT TIME ZONE 'Asia/Taipei')::date,180)", [channel, ORG_ID]);
      await db.query("UPDATE public.line_push_usage SET pushed_count=0 WHERE line_channel_id=$1", [channel]);
      assertPush((await run()).calls, f.binding.subject, result.paymentId, first.id,
        "Synthetic property 12 月租金 NT$100，租客回報已繳，請確認是否已收到。");
    }
  });
}

test("OPR-AC1/3: staff entry, failed report and edit do not register work, management collection never sends", async t => {
  const existing = await fixture();
  const f = await readyReport();
  const captured = createCapturedLineTransport({ mode: "accepted" });
  const { work, runner } = requestWindow(t, captured);
  await assert.rejects(recordPayment(f.payer, { ...reportForm(f.lease), amountMajor: 100000 }));
  await assert.rejects(recordPayment(f.manager, { ...reportForm(f.lease), requestId: randomUUID() }));
  const changed = await changeTenantReport(existing.payer, { paymentId: existing.payment, requestId: randomUUID(),
    kind: "edit", amountMajor: 200, paidOn: "2026-11-29", last5: "54321" });
  assert.equal(changed.state, "changed");
  assert.equal(work.length, 0);
  await db.query("UPDATE leases SET payee_bank_account_id=NULL WHERE org_id=$1 AND id=$2", [ORG_ID, f.lease]);
  const recorded = await recordPayment(f.manager, { ...reportForm(f.lease), requestId: randomUUID() });
  assert.equal(recorded.status, "confirmed");
  // Spec-Change: PLT-55 / G4: a payment that is confirmed at once registers the payer's own message, never the owner's reminder.
  assert.equal(work.length, 1);
  await Promise.all(work);
  assert.equal(runner.mock.callCount(), 0);
  const management = await recordPayment(f.payer, reportForm(f.lease));
  await Promise.all(work);
  assert.equal(management.status, "submitted");
  assert.deepEqual(await stages(management.paymentId), []);
  assert.equal(captured.calls.length, 0);
});

test("OPR-AC4 Gate b counts both stages and a real quota hold without touching them", async () => {
  const f = await fixture();
  const { args, context } = await claimedContext(f.payment, f.owner.contact);
  assert.equal(await gateway(reserveSql, [...args, context, 50]), "reserved");
  const before = await stageAndQuotaSnapshot([f.payment]);
  const census = await asService(async () => {
    await db.query("SELECT set_config('app.active_org_id',$1,true)", [ORG_ID]);
    return (await db.query("SELECT app.line_pending_readout($1,now()-interval '7 minutes') report", [ORG_ID])).rows[0].report;
  });
  assert.deepEqual(census.opr, { reported: 1, day3: 1, held: 1 });
  assert.equal(census.lanes.ownerPaymentReminder.gate_pending, 2);
  assert.equal(census.opr_switch_off, false);
  assert.equal(census.clear, false);
  assert.deepEqual(await stageAndQuotaSnapshot([f.payment]), before);
});

// PLT-55-AC8: where the message leads. The link that was really sent, pressed inside LINE, up to what the page shows.
const lineSecret = randomBytes(32).toString("hex");
const linkOf = (calls: Awaited<ReturnType<typeof run>>["calls"]) => {
  assert.equal(calls.length, 1);
  assert.ok(calls[0].method === "push");
  return new URL(pushText(calls[0].request.messages[0]).split("\n").at(-1)!);
};
/** The one LINE page for all roles, as companies have it. Before an owner is connected: new channel settings forget the recipients. */
async function oneEntry(on = true) {
  await db.query("SELECT app.b033_liff_configure_unified($1,'1234567890-Shared')", [channel]);
  await db.query("SELECT app.b033_channel_verify($1)", [channel]);
  if (on) await setOwnerPaymentFlags(db, true, ["line_unified_entry"]);
}
/** LINE says who pressed; our own sign-in decides what they get. `token`: who was signed in here before. */
async function press(link: URL, subject: string, token?: string) {
  process.env.LINE_PLATFORM_ENABLED = "true";
  const to = parseLiffSelectors(link.search);
  assert.ok(to.kind === "portal");
  const now = Math.floor(Date.now() / 1000), proof = { browser: randomProof(), csrf: randomProof() };
  const claims = [{ alg: "HS256" }, { iss: "https://access.line.me", aud: "local-login", sub: subject, iat: now - 1, exp: now + 300 }]
    .map(value => Buffer.from(JSON.stringify(value)).toString("base64url")).join(".");
  const flow = await createLineFlow({ purpose: "login", orgId: to.org, persona: to.portal, returnPath: to.next }, proof);
  const result = await exchangeLineSession(flow.flow, proof, `${claims}.${createHmac("sha256", lineSecret).update(claims).digest("base64url")}`,
    async () => ({ secret: lineSecret, identityPepper: pepper, destination: "synthetic-bot" }), { ua: "synthetic", ip: null }, token ? { sessionToken: token } : {});
  if (!("token" in result) || !result.token) return { result, next: undefined };
  const user = (await db.query("SELECT user_id FROM auth_sessions WHERE token_hash=$1", [lineHash(result.token)])).rows[0].user_id as string;
  return { result, user, org: result.orgId, next: result.next, token: result.token };
}
/** The rows that the page at `next` looks the payment up in. */
async function shown(session: Awaited<ReturnType<typeof syntheticOwner>>["session"], orgId = session.orgId) {
  const list = await ownerPendingPayments({ ...session, orgId, liveOrgId: orgId });
  return list.state === "ready" ? list.rows.map(row => row.id) : list.state;
}

test("PLT-55-AC8: both messages open their payment through LINE, also after the terms", async () => {
  await oneEntry();
  const f = await fixture();
  const next = `/o?payment=${f.payment}`, first = linkOf((await run()).calls);
  await advanceToDay3(f.payment);
  const second = linkOf((await run()).calls);
  assert.equal(second.href, first.href);
  assert.equal(first.href, `https://liff.line.me/1234567890-Shared?${new URLSearchParams({ portal: "owner", org: ORG_ID, next })}`);
  const pressed = await press(first, f.binding!.subject);
  assert.deepEqual([pressed.user, pressed.org, pressed.next], [f.owner.session.userId, ORG_ID, next]);
  assert.deepEqual(await shown(f.owner.session), [f.payment]);
  // The terms have to be accepted first: the payment waits behind them.
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source,recorded_at) SELECT user_id,accepted_at,'2020-01-01',privacy_version,source,clock_timestamp() FROM consents WHERE user_id=$1 LIMIT 1", [f.owner.session.userId]);
  assert.equal((await press(first, f.binding!.subject)).next, `/consent/portal?next=${encodeURIComponent(next)}`);
});

test("PLT-55-AC8: an owner at two companies gets the payment's company, whichever was open", async () => {
  await oneEntry();
  const f = await fixture();
  await db.query("INSERT INTO contacts(org_id,user_id,display_name,is_owner) VALUES($1,$2,'Synthetic owner',true)", [ORG2_ID, f.owner.session.userId]);
  const link = linkOf((await run()).calls);
  assert.equal(link.searchParams.get("org"), ORG_ID);
  const before = await press(link, f.binding!.subject);
  // Signed in already, with the other company open. There the payment isn't in the list, which the page reads as changed.
  assert.deepEqual(await shown(f.owner.session, ORG2_ID), []);
  const again = await press(link, f.binding!.subject, before.token);
  assert.equal(again.org, ORG_ID);
  assert.deepEqual(await shown(f.owner.session, again.org), [f.payment]);
});

test("PLT-55-AC8: the payment's id gives nobody anything", async () => {
  await oneEntry();
  const f = await fixture();
  const link = linkOf((await run()).calls), next = `/o?payment=${f.payment}`;
  // Another owner of this company, and a co-owner of this home who doesn't collect: signed in as themselves, without the payment.
  const other = await syntheticOwner(db), coOwner = await syntheticOwner(db);
  await db.query("UPDATE property_owners SET ownership_bp=5000 WHERE property_id=$1", [f.property]);
  await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary,effective_from) VALUES($1,$2,$3,5000,false,current_date-365)", [ORG_ID, f.property, coOwner.contact]);
  for (const one of [other, coOwner]) {
    const pressed = await press(link, (await bindOwner(one)).subject);
    assert.deepEqual([pressed.user, pressed.org, pressed.next], [one.session.userId, ORG_ID, next]);
    assert.deepEqual(await shown(one.session), []);
  }
  // An owner of another company, a tenant of this one and somebody unknown: not signed in at all.
  const elsewhere = await bindOwner(await syntheticOwner(db, ORG2_ID)), tenant = "U" + randomBytes(16).toString("hex");
  const identity = await one("INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona) VALUES($1,$2,$3,'tenant') RETURNING id", [channel, providerUserHash(provider, tenant, pepper), f.payer.userId]);
  await db.query(`INSERT INTO line_account_links(org_id,contact_id,line_channel_id,status,linked_at,login_identity_id,identity_verified_at,persona)
    SELECT org_id,id,$3,'linked',now(),$4,now(),'tenant' FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant AND archived_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM line_account_links l WHERE l.contact_id=contacts.id AND l.unlinked_at IS NULL) LIMIT 1`, [ORG_ID, f.payer.userId, channel, identity]);
  for (const subject of [elsewhere.subject, tenant, "U" + randomBytes(16).toString("hex")])
    assert.deepEqual((await press(link, subject)).result, { action: "account_required" });
  assert.equal(await shown({ ...f.payer }), "forbidden");
});

for (const action of ["confirmed", "withdrawn"] as const) test(`PLT-55-AC8: the payment is ${action} between the message and the press`, async () => {
  await oneEntry();
  const f = await fixture();
  const link = linkOf((await run()).calls);
  if (action === "confirmed") await confirmPayment(f.manager, f.payment, { proxyOwnerConfirmed: true, proxyOwnerContactId: f.owner.contact });
  else assert.equal((await changeTenantReport(f.payer, { paymentId: f.payment, requestId: randomUUID(), kind: "withdraw" })).state, "changed");
  // Signed in at the right company; the payment is gone from the list, so the page says that it has changed.
  const pressed = await press(link, f.binding!.subject);
  assert.deepEqual([pressed.org, pressed.next], [ORG_ID, `/o?payment=${f.payment}`]);
  assert.deepEqual(await shown(f.owner.session), []);
});

test("PLT-55-AC8: an owner who has disconnected LINE gets no message, and an earlier link signs nobody in", async () => {
  await oneEntry();
  const f = await fixture();
  const link = linkOf((await run()).calls);
  await db.query("UPDATE line_account_links SET status='unlinked',unlinked_at=now(),notification_opt_in=false WHERE id=$1", [f.binding!.linkId]);
  assert.deepEqual((await press(link, f.binding!.subject)).result, { action: "account_required" });
  await advanceToDay3(f.payment);
  assert.equal((await run()).calls.length, 0);
  assert.equal((await stages(f.payment))[1].state, "suppressed");
});

test("PLT-55-AC8: an owner who hasn't joined yet gets no message", async () => {
  await oneEntry();
  const f = await fixture({ bind: false });
  assert.equal((await run()).calls.length, 0);
  assert.equal((await stages(f.payment))[0].state, "suppressed");
});

test("PLT-34-AC4: while the channel has no address for its LINE page the link is the page's own address", async () => {
  const f = await fixture();
  await setOwnerPaymentFlags(db, true, ["line_unified_entry"]);
  assert.equal(linkOf((await run()).calls).href, `${site}/o?payment=${f.payment}`);
});

test("PLT-34-AC4: a link built before the LINE settings changed isn't sent; the next run builds it anew", async () => {
  await oneEntry(false);
  const f = await fixture();
  const first = await run(async input => { await setOwnerPaymentFlags(db, true, ["line_unified_entry"]); return resolver(input); });
  assert.equal(first.calls.length, 0);
  const [stage] = await stages(f.payment);
  assertDeferred(stage, "waits for the next run");
  assert.deepEqual(await usage(), { pushed: 0, reserved: 0 });
  await expireBackoff(stage.id);
  assert.equal(linkOf((await run()).calls).pathname, "/1234567890-Shared");
});
