import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "pg";
import type { MailMessage, MailResult } from "./mail";
import { createCaptureAdapter, runDeliveryAttempts, type DeliveryRequest } from "./notification-delivery";
import { rentReminderMailAdapter, rentReminderMailOrgs, runRentReminderMail, STEP_LIMIT_MS } from "./rent-reminder-mail";

const ORG = "11111111-1111-4111-8111-111111111111";
const request: DeliveryRequest = { attemptId: "a", sourceKind: "b136_rent", sourceId: "s", recipientKey: "tenant:t", attempt: 1, rentKind: "rent_due",
  message: { to: "tenant@example.test", subject: "Subject", text: "Text", html: "<p>Text</p>", path: "/t/pay", replyTo: "office@example.test" } };

function fake(answer: MailResult) {
  const calls: { message: MailMessage; kind: string }[] = [];
  return { calls, adapter: rentReminderMailAdapter(async (message, kind) => { calls.push({ message, kind }); return answer; }) };
}
const accepted: MailResult = { ok: true, messageId: "fake-1", provider: "cloudflare" };

test("the adapter sends the two rent reminders under their own kind and refuses everything else", async () => {
  const { calls, adapter } = fake(accepted);
  for (const kind of ["b028_event", "b120_handoff", "line_notification", "invitation", "rent_due", "rent_overdue", "reminder", ""]) {
    assert.deepEqual(await adapter.deliver({ ...request, sourceKind: kind }), { result: "failed", failureCode: "kind_refused" }, kind);
  }
  for (const rentKind of [undefined, "rent_manual", "lease_expiry"]) {
    assert.deepEqual(await adapter.deliver({ ...request, rentKind: rentKind as DeliveryRequest["rentKind"] }), { result: "failed", failureCode: "kind_refused" });
  }
  assert.deepEqual(await adapter.deliver({ ...request, message: undefined }), { result: "failed", failureCode: "kind_refused" });
  assert.equal(calls.length, 0);
  for (const rentKind of ["rent_due", "rent_overdue"] as const) {
    assert.deepEqual(await adapter.deliver({ ...request, rentKind }), { result: "accepted", providerRef: "fake-1" });
  }
  assert.deepEqual(calls.map(call => call.kind), ["rent_due", "rent_overdue"]);
  assert.deepEqual(calls[0].message, { to: "tenant@example.test", subject: "Subject", html: "<p>Text</p>", text: "Text", replyTo: "office@example.test" });
});

test("only an answer from the provider counts as accepted", async () => {
  const no = (outcome?: "rejected" | "unknown"): MailResult => ({ ok: false, skipped: true, reason: "x", outcome });
  assert.deepEqual(await fake(no("unknown")).adapter.deliver(request), { result: "unknown", failureCode: "mail_unknown" });
  for (const outcome of ["rejected", undefined] as const) {
    assert.deepEqual(await fake(no(outcome)).adapter.deliver(request), { result: "failed", failureCode: "mail_refused" });
  }
});

test("the setting is on only when it is exactly right", () => {
  assert.deepEqual(rentReminderMailOrgs({ enabled: true, allowed_org_ids: [ORG, ORG] }), [ORG]);
  for (const value of [undefined, null, true, "on", [], {}, { enabled: true }, { enabled: "true", allowed_org_ids: [ORG] }, { enabled: 1, allowed_org_ids: [ORG] },
    { enabled: false, allowed_org_ids: [ORG] }, { enabled: true, allowed_org_ids: ORG }, { enabled: true, allowed_org_ids: [ORG, null] }, { enabled: true, allowed_org_ids: ["*"] }]) {
    assert.deepEqual(rentReminderMailOrgs(value), []);
  }
});

function database(t: { mock: typeof test.mock }, answer: (sql: string) => unknown[]) {
  const statements: string[] = [], before = { ...process.env };
  process.env.DATABASE_URL = "mock";
  process.env.HYPERDRIVE_ENABLED = "false";
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "end", async () => {});
  t.mock.method(Client.prototype, "query", async (sql: string) => { statements.push(sql); return { rows: answer(sql) }; });
  return { statements, restore: () => { process.env = before; } };
}

test("a setting that can't be read is off, and the job goes on", async t => {
  const errors = t.mock.method(console, "error", () => {});
  const { statements, restore } = database(t, sql => { if (sql.includes("platform_settings")) throw Object.assign(new Error("tenant@example.test"), { code: "57014" }); return []; });
  try {
    const { calls, adapter } = fake(accepted);
    assert.deepEqual(await runRentReminderMail(new Date(), { adapter }), { planned: 0, processed: 0, accepted: 0, failed: 0, skipped: "unreadable" });
    assert.deepEqual(calls, []);
    assert.deepEqual(statements.filter(sql => /_schedule\(|_claim\(|invoices/.test(sql)), []);
    assert.doesNotMatch(JSON.stringify(errors.mock.calls.map(call => call.arguments)), /@/);
  } finally { restore(); }
});

test("without a mail provider nothing is planned", async t => {
  const { statements, restore } = database(t, sql => sql.includes("platform_settings") ? [{ value: { enabled: true, allowed_org_ids: [ORG] } }] : []);
  try {
    assert.equal((await runRentReminderMail(new Date(), { ready: async () => ({ ok: false, reason: "x" }) })).skipped, "mail not ready");
    assert.deepEqual(statements.filter(sql => /_schedule\(|_claim\(|invoices/.test(sql)), []);
  } finally { restore(); }
});

type Handlers = { locale?: string; schedule?: () => unknown; claim?: () => Promise<void> | void; start?: () => Promise<void> | void; complete?: () => Promise<void> | void };
/** One company with `count` bills on a fake database and a fake clock. `skew` moves the step's clock ahead at once. */
function simulate(t: { mock: typeof test.mock }, count: number, on: Handlers, deliver?: () => Promise<{ result: "accepted" }>) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });
  const errors = t.mock.method(console, "error", () => {});
  const seen = { claims: 0, starts: 0, sent: 0, results: [] as unknown[], released: [] as unknown[] };
  const queue = Array.from({ length: count }, (_, i) => `bill-${i}`);
  const time = { skew: 0 }, before = { ...process.env }, began = Date.now();
  process.env.DATABASE_URL = "mock";
  process.env.HYPERDRIVE_ENABLED = "false";
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "end", async () => {});
  t.mock.method(Client.prototype, "query", async (sql: string, params: unknown[] = []) => {
    if (sql.includes("platform_settings")) return { rows: [{ value: { enabled: true, allowed_org_ids: [ORG] } }] };
    if (sql.includes("public.invoices")) return { rows: queue.map(id => ({ id })) };
    if (sql.includes("_schedule(")) { const people = on.schedule?.(); return { rows: [{ people: people === undefined ? 1 : people }] }; }
    if (sql.includes("_claim(")) {
      if (!queue.length) return { rows: [] };
      seen.claims++;
      await on.claim?.();
      const id = queue.shift();
      return { rows: [{ attempt_id: id, token: `token-${id}`, source_kind: "b136_rent", source_id: "s", recipient_key: "tenant:t", attempt: 1 }] };
    }
    if (sql.includes("b136_email_start(")) {
      seen.starts++;
      await on.start?.();
      return { rows: [{ context: { kind: "rent_due", email: "tenant@example.test", locale: on.locale ?? "zh-TW", name: "Synthetic", company: "Synthetic", companyEmail: null, companyPhone: null,
        dueDate: "2026-12-05", periodStart: "2026-12-01", balanceMinor: "100", currency: "TWD", address: "Synthetic", unitLabel: null, roomLabel: null } }] };
    }
    if (sql.includes("_complete(")) { await on.complete?.(); seen.results.push(params[2]); }
    if (sql.includes("_release(")) seen.released.push(params.slice(1));
    return { rows: [] };
  });
  const adapter = { channel: "email" as const, deliver: () => { seen.sent++; return deliver ? deliver() : Promise.resolve({ result: "accepted" as const }); } };
  const elapsed = () => Date.now() - began + time.skew;
  return { seen, queue, time, elapsed,
    logs: (name: string) => errors.mock.calls.map(call => call.arguments).filter(line => line[0] === name).map(line => line[1]),
    left: () => errors.mock.calls.map(call => call.arguments).filter(line => line[0] === "rent_reminder_mail_left_out").map(line => line[1]),
    async run() {
      try {
        let result: Awaited<ReturnType<typeof runRentReminderMail>> | undefined;
        void runRentReminderMail(undefined, { ready: async () => ({ ok: true, provider: "cloudflare" }), adapter, elapsed }).then(value => { result = value; });
        for (let i = 0; i < 5000 && !result; i++) {
          await new Promise(resolve => setImmediate(resolve));
          t.mock.timers.tick(100);
        }
        assert.ok(result, "the step ended");
        return result;
      } finally { process.env = before; }
    } };
}
const wait = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });
const never = () => new Promise<never>(() => {});

test("taken up at the last moment, with a slow database and a sender that hangs: the step ends within 4 minutes", async t => {
  const slow = () => wait(9000);
  const s = simulate(t, 1, { schedule: () => { s.time.skew = 179_000; }, claim: slow, start: slow, complete: slow }, never);
  await s.run();
  assert.ok(s.elapsed() <= STEP_LIMIT_MS, String(s.elapsed()));
  assert.deepEqual([s.seen.claims, s.seen.sent, s.seen.results], [1, 1, ["unknown"]]);
});

test("209,999 ms gone: nothing is taken up any more", async t => {
  const s = simulate(t, 1, { schedule: () => { s.time.skew = 209_999; }, claim: () => wait(2000) }, never);
  await s.run();
  assert.ok(s.elapsed() <= STEP_LIMIT_MS);
  assert.deepEqual([s.seen.claims, s.seen.sent], [0, 0]);
  assert.deepEqual(s.left(), [{ reason: "time", companies: 0, bills: 0, mails: 1, planned: 1, sent: 0 }]);
});

test("too late after the claim: the row goes back and nothing is started", async t => {
  const s = simulate(t, 1, { schedule: () => { s.time.skew = 170_000; }, claim: () => { s.time.skew += 35_000; } });
  await s.run();
  assert.deepEqual([s.seen.claims, s.seen.starts, s.seen.sent], [1, 0, 0]);
  assert.deepEqual(s.seen.released, [[["bill-0"], ["token-bill-0"]]]);
  assert.equal(s.left()[0].mails, 1);
});

test("a database that never answers doesn't hold the step", async t => {
  const s = simulate(t, 2, { claim: never });
  await s.run();
  assert.ok(s.elapsed() <= STEP_LIMIT_MS);
  assert.deepEqual([s.seen.claims, s.seen.sent], [2, 0]);
});

test("one lost connection costs nobody a mail; two in a row end the company's run with one line of counts", async t => {
  const lost = () => { throw new Error("Connection terminated unexpectedly"); };
  let drops = 1;
  const one = simulate(t, 3, { claim: () => { if (drops-- > 0) lost(); } });
  const result = await one.run();
  assert.deepEqual([result.planned, result.accepted, result.failed, one.left()], [3, 3, 1, []]);
  t.mock.timers.reset();
  t.mock.restoreAll();
  const two = simulate(t, 3, { claim: lost });
  assert.equal((await two.run()).accepted, 0);
  assert.equal(two.seen.claims, 2);
  assert.deepEqual(two.left(), [{ reason: "error", companies: 0, bills: 0, mails: 3, planned: 3, sent: 0 }]);
});

test("the claim went through but its answer was lost: the others get theirs, and the line counts the one left out", async t => {
  let drops = 1;
  const s = simulate(t, 3, { claim: () => { if (drops-- > 0) { s.queue.shift(); throw new Error("Connection terminated unexpectedly"); } } });
  assert.equal((await s.run()).accepted, 2);
  assert.deepEqual(s.left(), [{ reason: "error", companies: 0, bills: 0, mails: 1, planned: 3, sent: 2 }]);
});

test("a planning step repeated after a lost connection: the line says its number of mails is not known", async t => {
  const answers = ["lost", null, "lost", 1]; // The first bill was planned before its answer was lost, the second one was not.
  const s = simulate(t, 2, { schedule: () => {
    const answer = answers.shift();
    if (answer === "lost") throw new Error("Connection terminated unexpectedly");
    return answer;
  } });
  const result = await s.run();
  assert.deepEqual([result.planned, result.accepted, answers], [1, 2, []]);
  assert.deepEqual(s.left(), [{ reason: "error", companies: 0, bills: 0, mails: 0, planned: 1, sent: 2, unsure: 1 }]);
});

test("a contact whose language has no text: nothing is sent, and one line says why", async t => {
  const s = simulate(t, 1, { locale: "ja" });
  await s.run();
  assert.equal(s.seen.sent, 0);
  assert.deepEqual(s.logs("rent_reminder_mail_no_text"), [{ attempt: "bill-0", locale: "ja" }]);
});

test("a lost connection while starting is never tried again: the mail may count as started", async t => {
  const s = simulate(t, 1, { start: () => { throw new Error("Connection terminated unexpectedly"); } });
  await s.run();
  assert.deepEqual([s.seen.starts, s.seen.sent], [1, 0]);
  assert.deepEqual(s.seen.released, [[["bill-0"], ["token-bill-0"]]], "the database keeps it when it was started");
});

test("a lost connection after the hand-over never sends again", async t => {
  const s = simulate(t, 1, { complete: () => { throw new Error("Connection terminated unexpectedly"); } });
  const result = await s.run();
  assert.deepEqual([s.seen.sent, result.accepted, result.failed, s.seen.released], [1, 1, 1, []]);
});

test("a claim of another kind stops the run before anything is rendered or sent", async t => {
  const { statements, restore } = database(t, sql => sql.includes("_claim(") ? [{ attempt_id: "a", token: "t", source_kind: "b120_handoff", source_id: "s", recipient_key: "r", attempt: 1 }] : []);
  try {
    const capture = createCaptureAdapter("email");
    await assert.rejects(runDeliveryAttempts(ORG, capture, 5, { only: "b136_rent" }), /Delivery kind refused/);
    assert.deepEqual(capture.captures, []);
    assert.equal(statements.some(sql => sql.includes("app.b028_delivery_claim")), false);
    assert.equal(statements.filter(sql => sql.includes("app.rent_reminder_mail_claim")).length, 1);
    assert.equal(statements.some(sql => /_start\(|_complete\(/.test(sql)), false);
  } finally { restore(); }
});
