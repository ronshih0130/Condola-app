import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "typescript";
import { dueTenantMail, dueTenantMailEn, overdueTenantMail, overdueTenantMailEn } from "../b129-reminder-copy";
import { rentPushMessage } from "./rent-pushes";
import { pushText } from "../test-line-text";

const org = "00000000-0000-4000-8000-000000000001", url = `https://liff.line.me/1234567890-Fixture?org=${org}`;
const bill = { company: "測試公司", amount_minor: "1800000", currency: "TWD", due_date: "2027-01-05", period_start: "2026-12-01", liff_id: "1234567890-Fixture" };

test("PLT-55 / PLT-57 the rent message is the mails' sentence, the open line and the address", () => {
  const mail = { name: "", company: bill.company, address: "", space: "", amount: "18,000", url: "https://example.test/t/pay", contact: "" } as Parameters<typeof dueTenantMail>[0];
  const cases = [
    ["rent_due", "zh-TW", "測試公司提醒你：12 月帳單尚欠 NT$18,000，將於 2027年1月5日 到期。", dueTenantMail({ ...mail, month: "12", due: "2027年1月5日" })],
    ["rent_overdue", "zh-TW", "測試公司提醒你：12 月帳單尚欠 NT$18,000，已過繳款日 2027年1月5日。", overdueTenantMail({ ...mail, month: "12", due: "2027年1月5日" })],
    ["rent_due", "en", "A reminder from 測試公司: NT$18,000 of your December bill is still unpaid. It is due on January 5, 2027.", dueTenantMailEn({ ...mail, month: "December", due: "January 5, 2027" })],
    ["rent_overdue", "en", "A reminder from 測試公司: NT$18,000 of your December bill is still unpaid. It was due on January 5, 2027.", overdueTenantMailEn({ ...mail, month: "December", due: "January 5, 2027" })],
  ] as const;
  for (const [kind, locale, sentence, sent] of cases) {
    assert.equal(pushText(rentPushMessage({ ...bill, kind, locale }, org)), `${sentence}\n${locale === "en" ? "Open Condola" : "開啟租多啦"}\n${url}`);
    assert.ok(sent.text.includes(sentence), `${kind} ${locale}`);
  }
});

test("PLT-55 a bill without a period uses the month it is due; a name with braces stays a name; no date, no message", () => {
  const text = (more: object) => pushText(rentPushMessage({ ...bill, kind: "rent_due", locale: "zh-TW", ...more }, org)).split("\n")[0];
  assert.equal(text({ period_start: null }), "測試公司提醒你：1 月帳單尚欠 NT$18,000，將於 2027年1月5日 到期。");
  assert.equal(text({ company: "{month}$&NT${amount}" }), "{month}$&NT${amount}提醒你：12 月帳單尚欠 NT$18,000，將於 2027年1月5日 到期。");
  assert.throws(() => text({ due_date: null }));
});

/** One claim. `bills` is what the bill says each time it is read; `push` counts what LINE would get. */
function dispatcher(bills: { amount: string; currency?: string }[]) {
  const requireHere = createRequire(import.meta.url), sent: string[] = [];
  let at = 0, verdicts: string[] = [];
  const bill = () => { const { amount, currency = "TWD" } = bills[Math.min(at, bills.length - 1)]; return { amount_minor: amount, currency, due_date: "2027-01-05" }; };
  const query = async (sql: string) => {
    const rows = sql.includes("b037_prepare") ? [{ ...bill(), state: "eligible", kind: "rent_due", locale: "zh-TW", company: "測試公司", channel_id: "channel", notification_id: "notice",
      link_id: "link", recipient_contact_id: "contact", liff_id: "1234567890-Fixture" }]
      : sql.startsWith("SET LOCAL") ? [] : sql.includes("line_rent_bill") ? [{ ...bill(), period_start: "2026-12-01" }] : sql.includes("AS ok") ? [{ ok: true }]
      : sql.includes("b033_unified_enabled") ? [{ enabled: false }] : sql.includes("b037_mark") ? [{ state: sent.length ? "sent" : "claimed" }] : null;
    if (!rows) throw new Error(`unexpected query: ${sql}`);
    return { rows, rowCount: rows.length };
  };
  const mocks: Record<string, unknown> = {
    "../db": { svc: async (_: unknown, work: (c: unknown) => unknown) => work({ query }) },
    "./handoff-policy": { legacyLineAllowed: async () => true },
    "./quota": { dispatchLinePush: async (request: import("./quota").LinePush, _transport: unknown, _env: unknown, options: { authorize: import("./quota").LinePushAuthorize }) => {
      at++; // Between reading and sending.
      const verdict = await options.authorize({ query } as never);
      verdicts = [...verdicts, verdict];
      if (verdict !== "ok") return { status: verdict === "defer" ? "deferred" : "skipped" };
      assert.equal(request.messages[0].type, "flex");
      sent.push(pushText(request.messages[0]).split("\n")[0]);
      return { status: "accepted" };
    } },
  };
  const loaded = { exports: {} as typeof import("./rent-pushes") };
  const code = ts.transpileModule(readFileSync("src/server/line/rent-pushes.ts", "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function("require", "exports", code)((name: string) => mocks[name] ?? requireHere(name), loaded.exports);
  const run = () => loaded.exports.dispatchRentPush(org, "claim", new Date(), { push: async () => { throw new Error("no real transport"); } },
    async () => ({ to: "fixture", identityPepper: "fixture" }), { LINE_PLATFORM_ENABLED: "true" });
  return { run, sent, verdicts: () => verdicts };
}

test("PLT-55 the amount is read again right before sending: the old one never goes out, the new one goes out once", async () => {
  const same = dispatcher([{ amount: "1200000" }]);
  assert.equal((await same.run()).outcome, "sent");
  assert.deepEqual(same.sent, ["測試公司提醒你：12 月帳單尚欠 NT$12,000，將於 2027年1月5日 到期。"]);
  const paid = dispatcher([{ amount: "1200000" }, { amount: "1100000" }]);
  assert.equal((await paid.run()).outcome, "sent");
  assert.deepEqual(paid.verdicts(), ["defer", "ok"]);
  assert.deepEqual(paid.sent, ["測試公司提醒你：12 月帳單尚欠 NT$11,000，將於 2027年1月5日 到期。"]);
  const moving = dispatcher([{ amount: "1200000" }, { amount: "1100000" }, { amount: "1000000" }]);
  assert.equal((await moving.run()).outcome, "retry", "changed twice: the next run sends it");
  assert.deepEqual(moving.sent, []);
});

test("PLT-55 a bill that isn't in TWD gets no message", async () => {
  const usd = dispatcher([{ amount: "1200000", currency: "USD" }]);
  assert.equal((await usd.run()).outcome, "unavailable");
  assert.deepEqual([usd.sent, usd.verdicts()], [[], []]);
});
