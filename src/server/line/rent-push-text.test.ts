import assert from "node:assert/strict";
import test from "node:test";
import { dueTenantMail, dueTenantMailEn, overdueTenantMail, overdueTenantMailEn } from "../b129-reminder-copy";
import { rentPushMessage } from "./rent-pushes";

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
    assert.equal(rentPushMessage({ ...bill, kind, locale }, org), `${sentence}\n${locale === "en" ? "Open Condola" : "開啟租多啦"}\n${url}`);
    assert.ok(sent.text.includes(sentence), `${kind} ${locale}`);
  }
});

test("PLT-55 a bill without a period uses the month it is due; a name with braces stays a name; no date, no message", () => {
  const text = (more: object) => rentPushMessage({ ...bill, kind: "rent_due", locale: "zh-TW", ...more }, org).split("\n")[0];
  assert.equal(text({ period_start: null }), "測試公司提醒你：1 月帳單尚欠 NT$18,000，將於 2027年1月5日 到期。");
  assert.equal(text({ company: "{month}$&NT${amount}" }), "{month}$&NT${amount}提醒你：12 月帳單尚欠 NT$18,000，將於 2027年1月5日 到期。");
  assert.throws(() => text({ due_date: null }));
});
