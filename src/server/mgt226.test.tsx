import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PayConfirmDrawer } from "../components/v3/m/money/confirm-panel";
import { TenantPayHistory } from "../components/v3/tenant/pay";
import { makeT } from "../i18n";
import { errorText } from "../i18n/errors";
import { mgt226Copy } from "../i18n/lanes/brand-v3-mgt226";
import { reportHref } from "../lib/report-href";
import { payHistoryLines, payMonthFacts, type PayMonthReportRow, type PayMonthRow } from "./b090-tenant-pay-rules";
import type { PayConfirmPanel } from "./b057-pay-confirm";
import type { RecordedPayment, RecordedQuestion } from "./one-transfer";
import type { Session } from "./types";

// MGT-226: the words and rows of the question, and what the tenant reads afterwards. The clicks run in mgt226-mounted, the
// rule and the server in one-transfer.integration.
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const staff = (locale: Session["locale"] = "zh-TW"): Session => ({ userId: id(1), sessionId: id(2), orgId: id(3), liveOrgId: id(3), environment: "live", kind: "staff", role: "manager", locale, calendar: "gregorian", leaseId: null, name: "", email: "" });
const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} };
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replaceAll("&#x27;", "'").replace(/\s+/g, " ").trim();
const paid = (n: number, amountMinor: string, months: string[], wider = false): RecordedPayment => ({ id: id(n), amountMinor, currency: "TWD", paidOn: "2026-12-21", months, report: false, wider });
const panel = (recorded: Partial<RecordedQuestion> | undefined, locale: Session["locale"] = "zh-TW", reject = true) => {
  const ready: PayConfirmPanel = { state: "ready", id: id(7), status: "submitted", amountMinor: "1200000", currency: "TWD", paidOn: "2026-12-20", last5: "12345", note: null, place: "民生 A", tenant: "王小明",
    ...(recorded ? { recorded: { shown: "x", payments: [paid(8, "1200000", ["2026-12"])], company: "租多啦", tenantAmount: null, ...recorded } } : {}) };
  return renderToStaticMarkup(<AppRouterContext.Provider value={router as never}><PayConfirmDrawer session={staff(locale)} panel={ready} closeHref="/m/payments" retryHref="/m/payments" returnTo="/m/payments"
    action={async () => {}} sameHref="/m/payments?done=same" {...(reject ? { reject: { doneHref: "/m/payments?done=rejected" } } : {})} /></AppRouterContext.Provider>);
};

test("MGT-226-AC4: the panel asks before anything can be confirmed, and nothing changes without a question", () => {
  const html = panel({});
  assert.match(text(html), /此筆款項可能已經記錄過。請對照銀行明細，確認是同一筆，還是另一筆。 租客的回報 NT\$12,000，2026年12月20日 匯款 已記錄的款項 NT\$12,000，2026年12月21日 收到，用於 12 月帳單 是同一筆 是另一筆 不通過 取消$/);
  assert.doesNotMatch(html, /data-testid="confirm-payment"|btn pri/);
  // Also where 「不通過」 isn't offered.
  assert.match(panel({}, "zh-TW", false), /data-testid="recorded-question"/); assert.doesNotMatch(panel({}, "zh-TW", false), /reject-report/);
  assert.match(panel(undefined), /data-testid="confirm-payment"/); assert.doesNotMatch(panel(undefined), /recorded/);
  // Another amount: string 4b. One of several with the report's amount: string 4.
  assert.ok(text(panel({ payments: [paid(8, "1198500", ["2026-12", "2027-01"], true)] })).includes("但金額不同。") && text(panel({ payments: [paid(8, "1198500", ["2026-12", "2027-01"], true)] })).includes("用於 12 月和 1 月帳單"));
  const several = text(panel({ payments: [paid(8, "1198500", ["2026-12"], true), paid(9, "1200000", ["2026-12"], true)] }));
  assert.ok(!several.includes("但金額不同") && several.match(/已記錄的款項/g)?.length === 2);
  assert.match(text(panel({}, "en")), /is it the same payment or a different one\? Tenant's report NT\$12,000, transferred Dec 20, 2026 Recorded payment NT\$12,000, received Dec 21, 2026, December bill Same payment Different payment/);
});

test("MGT-226-AC11: string 10 stands directly under the recorded payment, in the staff panel", () => {
  const row = { ...paid(8, "1200000", ["2026-12"]), matched: { amountMinor: "1100000", paidOn: "2026-12-18" } };
  assert.match(text(panel({ payments: [row] })), /用於 12 月帳單 此筆記錄已確認與另一筆回報相同（NT\$11,000，2026年12月18日 匯款）。如果租客匯了兩次，請選「是另一筆」。/);
  assert.doesNotMatch(panel({}), /recorded-matched/);
});

test("MGT-226: the strings are the adopted ones", () => {
  const c = mgt226Copy("zh-TW");
  assert.deepEqual([c.matched("NT$12,000", "D"), c.notAgain, c.typed, c.confirmedReport], ["此筆記錄已確認與另一筆回報相同（NT$12,000，D 匯款）。如果租客匯了兩次，請選「是另一筆」。", "此筆款項已經記錄過，未重複記錄。", "要記錄的款項", "已確認的回報"]);
  assert.deepEqual([c.transferredFor("NT$12,000", "D", [12, 1]), mgt226Copy("en").transferredFor("NT$12,000", "D", [12])], ["NT$12,000，D 匯款，用於 12 月和 1 月帳單", "NT$12,000, transferred D, December bill"]);
  assert.equal(c.sameNote(c.tenantAmount("租多啦", "NT$11,985")), "此筆回報不會再計入帳單。租客會看到：「租多啦已記錄此筆付款，金額為 NT$11,985，不需要重新回報。」");
  assert.deepEqual([c.sameTitle, c.sameDone, c.confirmSame, c.back, c.other, c.view, c.tag], ["此筆款項已經記錄過", "已確認是同一筆款項，此筆回報不計入帳單。", "確認是同一筆", "返回", "這是另一筆款項", "查看回報", "已記錄"]);
  for (const locale of ["zh-TW", "en"] as const) for (const key of ["errors.paymentMaybeRecorded", "errors.paymentReportWaiting"]) assert.equal(errorText(makeT(locale), key), mgt226Copy(locale).row);
  assert.equal(makeT("zh-TW")("i_pay_recorded"), "已記錄");
  assert.deepEqual([reportHref(true, id(7)), reportHref(false, id(7))], [`/m/payments?tab=yours&confirm=${id(7)}`, `/m/payments/list?ask=${id(7)}#payment-${id(7)}`]);
});

test("MGT-226-AC6: the tenant's line is grey 「已記錄」 with the sentence, counts nothing and decides no month's state", () => {
  const month = (extra: Partial<PayMonthRow> = {}): PayMonthRow => ({ ym: "2026-12", n: 2, currencies: 1, counted: "1198500", any_submitted: false, any_confirmed: true, newest_status: "recorded", newest_amount: "1200000", currency: "TWD", newest_reason: null, newest_live_status: "confirmed", newest_live_amount: "1198500", ...extra });
  const row = (n: number, status: string, extra: Partial<PayMonthReportRow> = {}): PayMonthReportRow => ({ id: id(n), kind: "own", status, amount: "1200000", currency: "TWD", paid_on: "2026-12-20", rejected_reason: null, ym: "2026-12", ...extra });
  const show = (months: PayMonthRow[], rows: PayMonthReportRow[], recorded: Map<string, string | null>) => {
    const facts = payMonthFacts(months, rows, recorded); assert.ok(facts);
    return renderToStaticMarkup(<TenantPayHistory lines={payHistoryLines(facts)} today="2027-01-05" locale="zh-TW" actions={{ enabled: true, pending: new Set(), company: "租多啦" }} />);
  };
  const company = row(8, "confirmed", { id: null, kind: "company", amount: "1198500" });
  const named = show([month()], [row(7, "recorded"), company], new Map([[id(7), "1198500"]]));
  assert.match(named, /t-pay-mute" data-status="recorded">已記錄/);
  assert.ok(text(named).includes("租多啦已記錄此筆付款，金額為 NT$11,985，不需要重新回報。")); assert.match(text(named), /12 月 NT\$11,985 已確認/);
  assert.ok(text(show([month()], [row(7, "recorded"), company], new Map([[id(7), null]]))).includes("租多啦已記錄此筆付款，不需要重新回報。"));
  // Alone in its month it decides nothing; once the recorded payment was reversed it is 「確認已撤銷」 without the sentence.
  const alone = show([month({ n: 1, counted: "0", any_confirmed: false, newest_live_status: null, newest_live_amount: null })], [row(7, "recorded")], new Map([[id(7), null]]));
  assert.match(alone, /data-status="none"/);
  const undone = text(show([month({ n: 1, counted: "0", any_confirmed: false, newest_status: "reversed", newest_live_status: "reversed", newest_live_amount: "1200000" })], [row(7, "reversed")], new Map([[id(7), null]])));
  assert.ok(undone.includes("確認已撤銷") && !undone.includes("已記錄此筆付款"));
  for (const html of [named, alone]) assert.doesNotMatch(html, /未通過|重新回報。.*重新回報/);
});
