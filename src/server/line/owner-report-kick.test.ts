import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { inspect } from "node:util";
import { submitScreenshotReport } from "../b086-screenshots";
import { Client } from "pg";
import { linePushRunners } from "./push-runner";
import type { Session } from "../types";
import { pushText } from "../test-line-text";

const orgId = "10000000-0000-4000-8000-000000000001";
const paymentId = "20000000-0000-4000-8000-000000000002";
const tenant: Session = { userId: orgId, sessionId: orgId, orgId, liveOrgId: orgId, environment: "live",
  kind: "tenant", role: null, email: "", name: "", locale: "en", calendar: "gregorian", leaseId: orgId };
const worker = Symbol.for("__cloudflare-context__");
const globals = globalThis as Record<symbol, unknown>;
const enabled = { LINE_PLATFORM_ENABLED: "true", B137_LINE_PUSH_ENABLED: "true", LINE_LIVE_TRANSPORT: "true",
  LINE_PUSH_QUOTA_GUARD: "true", LINE_PUSH_MONTHLY_LIMIT: "50", CONDOLA_SITE_URL: "https://staging.condola.app", CONDOLA_ENV: "staging" };

function setup(t: TestContext, waitUntil?: (p: Promise<unknown>) => void) {
  const prior = globals[worker], env = process.env;
  process.env = { ...env, ...enabled };
  globals[worker] = { ctx: { waitUntil } };
  t.after(() => {
    process.env = env;
    if (prior === undefined) delete globals[worker]; else globals[worker] = prior;
  });
}

function submit(replayed: unknown, commit: () => void, session = tenant) {
  return submitScreenshotReport(session, { leaseId: orgId, screenshotIntentId: orgId, amountMinor: 10000,
    paidOn: "2026-12-18", last5: "12345", reference: "" }, {
    transaction: (async (_user: unknown, fn: (client: unknown) => Promise<unknown>) => {
      const value = await fn({ query: async () => ({ rows: [{ result: { status: "submitted", paymentId, replayed } }] }) });
      commit();
      return value;
    }) as never,
  });
}

test("OPR-AC1_REPORT_TIME: only a fresh screenshot report registers after commit", async t => {
  let committed = false;
  const registrations: boolean[] = [], work: Promise<unknown>[] = [];
  setup(t, p => {
    registrations.push(committed);
    work.push(p);
    // Close the gate between registration and task entry. No external work.
    process.env.LINE_LIVE_TRANSPORT = "false";
  });
  const expected = { status: "submitted", paymentId };
  for (const replay of [true, undefined, null, 0]) assert.deepEqual(await submit(replay, () => {}), expected);
  await assert.rejects(submit(false, () => { throw new Error("rollback"); }));
  assert.deepEqual(await submit(false, () => { committed = true; }), expected);
  await Promise.all(work);
  assert.equal(registrations.length, 1, "OPR_REPORT_TIME_EXPECTED_ONE");
  assert.deepEqual(registrations, [true]);
});

test("OPR-AC1/6: registration failures never detach a task or disclose the exception", async t => {
  const work: Promise<unknown>[] = [];
  setup(t, p => { work.push(p); throw new Error("private diagnostic"); });
  const connect = t.mock.method(Client.prototype, "connect", async () => { throw new Error("unexpected lookup"); });
  const warn = t.mock.method(console, "warn", () => {});
  for (const mode of ["throws", "missing", "getter"]) {
    if (mode === "missing") delete globals[worker];
    if (mode === "getter") globals[worker] = { get ctx() { throw new Error("private context"); } };
    assert.deepEqual(await submit(false, () => {}), { status: "submitted", paymentId });
  }
  await Promise.all(work);
  assert.equal(work.length, 1);
  assert.equal(connect.mock.callCount(), 0);
  assert.deepEqual(warn.mock.calls.map(c => c.arguments), Array(3).fill(["owner_payment_reminder_kick_unavailable"]));
});

test("OPR-AC6: only a matching live scope and trusted HTTPS origin register work", async t => {
  const work: Promise<unknown>[] = [];
  setup(t, p => work.push(p));
  const connect = t.mock.method(Client.prototype, "connect", async () => { throw new Error("unexpected lookup"); });
  await submit(false, () => {}, { ...tenant, environment: "sandbox" });
  await submit(false, () => {}, { ...tenant, liveOrgId: paymentId });
  process.env.CONDOLA_ENV = "local";
  delete process.env.CONDOLA_SITE_URL;
  await submit(false, () => {});
  await Promise.all(work);
  assert.equal(work.length, 0);
  assert.equal(connect.mock.callCount(), 0);
});

test("OPR-AC5: the eight-second HTTP start window includes waitUntil scheduling and import", async t => {
  const work: Promise<unknown>[] = [];
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  setup(t, p => { work.push(p); now += 8000; });
  const connect = t.mock.method(Client.prototype, "connect", async () => { throw new Error("unexpected lookup"); });
  await submit(false, () => {});
  await Promise.all(work);
  assert.equal(work.length, 1);
  assert.equal(connect.mock.callCount(), 0);
});

test("OPR-AC1/5: failures and caught lane outcomes emit sanitized diagnostics", async t => {
  const work: Promise<unknown>[] = [];
  setup(t, p => work.push(p));
  const warn = t.mock.method(console, "warn", () => {});
  const error = t.mock.method(console, "error", () => {});
  const http = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected HTTP"); });
  let failure = "lookup";
  const privateDiagnostic = "private diagnostic 0912345678 U" + "a".repeat(32) + " " + paymentId;
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "end", async () => {});
  t.mock.method(Client.prototype, "query", async (sql: string) => {
    if (!sql.includes("allowed_contact_ids")) return { rows: [] };
    if (failure === "lookup") throw Object.assign(new Error(privateDiagnostic), { code: "23505", detail: privateDiagnostic });
    return { rows: [{ ids: [orgId] }] };
  });
  const lane = t.mock.method(linePushRunners, "ownerPaymentReminder", async () => {
    if (failure === "runner") throw new Error(privateDiagnostic);
    return { claimed: 1, results: [failure] };
  });
  for (failure of ["lookup", "runner", "retry", "unknown", "sent"]) {
    assert.deepEqual(await submit(false, () => {}), { status: "submitted", paymentId });
    await Promise.all(work);
  }
  assert.equal(work.length, 5);
  assert.equal(lane.mock.callCount(), 4);
  assert.equal(http.mock.callCount(), 0);
  for (const call of [...error.mock.calls, ...warn.mock.calls]) {
    assert.doesNotMatch(inspect(call.arguments, { depth: null }),
      /(?:\d[ .()+-]*){10}|U[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|private diagnostic/i);
  }
  assert.deepEqual(warn.mock.calls.map(c => c.arguments), ["failed", "failed", "retry", "unknown"]
    .map(s => ["owner_payment_reminder_kick_" + s]));
});

test("OPR-AC1_REPORT_TIME: ordinary report returns before acceptance and only its first stage reaches transport",
  { timeout: 15000 }, async t => {
    const { recordPayment } = await import("../domain");
    const { providerUserHash } = await import("./identity-hash");
    const { createCapturedLineTransport } = await import("./transport");
    const work: Promise<unknown>[] = [], events: string[] = [];
    setup(t, p => { events.push("register"); work.push(p); });
    const stage = "30000000-0000-4000-8000-000000000003";
    const to = "U" + "a".repeat(32), identityPepper = "synthetic-pepper";
    const captured = createCapturedLineTransport({ mode: "accepted" });
    const http = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected HTTP"); });
    t.mock.method(Client.prototype, "connect", async () => {});
    t.mock.method(Client.prototype, "end", async () => {});
    t.mock.method(Client.prototype, "query", async (sql: string, args: string[]) => {
      if (sql.includes("FROM leases WHERE id")) return { rows: [{ property_id: orgId, currency: "TWD", org_id: orgId, status: "active" }] };
      if (sql.includes("f20_lease_due")) return { rows: [{ balance: "100000", pending: "0" }] };
      if (sql.includes("paid-date")) return { rows: [{ today: "2026-12-18" }] };
      if (sql.includes("current_user AS role")) return { rows: [{ role: "authenticated" }] };
      if (sql.includes("AS v2,")) return { rows: [{ v2: true, v3: true }] };
      if (sql.includes("FROM lease_parties")) return { rows: [{ id: orgId }] };
      if (sql.includes("INSERT INTO payments")) return { rows: [{ id: paymentId }] };
      if (sql === "COMMIT" && !events.length) events.push("commit");
      if (sql.includes("allowed_contact_ids")) return { rows: [{ ids: [orgId] }] };
      if (sql.includes("owner_payment_reminder_reported_due")) {
        events.push("lookup", ...args);
        return { rows: [{ id: stage }] };
      }
      if (sql.includes("owner_payment_reminder_claim")) {
        events.push("claim", ...args);
        return { rows: [{ stage_id: stage, payment_id: paymentId, stage: "reported", owner_contact_id: orgId, claim_id: "claim" }] };
      }
      if (sql.includes("owner_payment_reminder_line_context")) return { rows: [{ context: {
        status: "ready", contactId: orgId, stage: "reported", channelId: "channel", linkId: "link",
        providerId: "provider", providerHash: providerUserHash("provider", to, identityPepper),
        propertyLabel: "測試公寓", month: 12, amountMinor: "10000",
      } }] };
      if (sql.includes("owner_payment_reminder_line_reserve")) return { rows: [{ status: "reserved" }] };
      if (sql.includes("owner_payment_reminder_finish")) { events.push(args[3]); return { rows: [{ ok: true }] }; }
      if (sql.includes("owner_payment_reminder") || sql.includes("app.b037_enabled")) events.push("unexpected discovery");
      return { rows: [] };
    });
    let release!: () => void;
    const acceptance = new Promise<void>(resolve => { release = resolve; });
    t.signal.addEventListener("abort", release, { once: true });
    const run = linePushRunners.ownerPaymentReminder;
    t.mock.method(linePushRunners, "ownerPaymentReminder", (id: string, opts: Parameters<typeof run>[1]) =>
      run(id, { ...opts, resolveRecipient: async () => ({ to, identityPepper }),
        transport: { push: async request => { await acceptance; return captured.push(request); } } }));
    try {
      const result = await recordPayment(tenant, { leaseId: orgId, amountMajor: 100, paidOn: "2026-12-18", last5: "12345", reference: "" });
      assert.deepEqual(result, { paymentId, status: "submitted" });
      release();
      await Promise.all(work);
      assert.equal(captured.calls.length, 1, "OPR_REPORT_TIME_EXPECTED_ONE");
      assert.equal(work.length, 1);
      assert.deepEqual(events, ["commit", "register", "lookup", orgId, paymentId, "claim", orgId, stage, "delivered"]);
      const call = captured.calls[0];
      assert.ok(call.method === "push");
      assert.equal(call.request.headers["X-Line-Retry-Key"], stage);
      assert.equal(call.request.to, to);
      assert.equal(call.request.messages[0].type, "flex");
      assert.ok(pushText(call.request.messages[0]).endsWith(enabled.CONDOLA_SITE_URL + "/o?payment=" + paymentId));
      assert.equal(http.mock.callCount(), 0);
    } finally { release(); }
  });
