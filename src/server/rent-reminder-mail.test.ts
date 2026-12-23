import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "pg";
import type { MailMessage, MailResult } from "./mail";
import { createCaptureAdapter, runDeliveryAttempts, type DeliveryRequest } from "./notification-delivery";
import { rentReminderMailAdapter, rentReminderMailOrgs, runRentReminderMail } from "./rent-reminder-mail";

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
