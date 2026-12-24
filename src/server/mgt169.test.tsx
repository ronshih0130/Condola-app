import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import postcss from "postcss";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PayConfirmDrawer } from "../components/v3/m/money/confirm-panel";
import { MoneyPage } from "../components/v3/m/money/money";
import { BillsFailed, BillsLoading, BillsMaking, BillsPage } from "../components/v3/m/money/bills";
import { NoBills, TodayPage } from "../components/v3/m/today/today";
import { statusTones } from "../components/v3/status-tone";
import { mgt169Copy } from "../i18n/lanes/brand-v3-mgt169";
import { billPostingEnabledForOrg, billPreviewEnabledForOrg, billsView, generateBills, todayBillsNotice, type BillLease, type BillPreview } from "./b169-bills";
import { BILLS_PATH, REJECT_REASON_MAX, reasonLength } from "./b169-paths";
import { quietRejectAvailable, rejectReport } from "./b169-reject";
import type { PayConfirmPanel } from "./b057-pay-confirm";
import type { MoneyMonthBill, MoneyMonthBills } from "./b3-money-month";
import { FlowError } from "./errors";
import { readTodayMonthly } from "./today-v3";
import type { Session } from "./types";

// MGT-169 (J3 rent pilot gaps; hub c92ade6f stories.md § MGT-169, screens.md § Round 35 R35-*, lab 「第三十五輪」).
// SSR and unit coverage for every frame state and role; the mounted panel and the database run in their own files.
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ORG = id(3);
const staff = (role: Session["role"]): Session => ({ userId: id(1), sessionId: id(2), orgId: ORG, liveOrgId: ORG, environment: "live", kind: "staff", role,
  locale: "zh-TW", calendar: "gregorian", leaseId: null, name: "陳美玲", email: "" });
const strip = (html: string) => html.replace(/<script[\s\S]*?<\/script>/g, "").replace(/<[^>]+>/g, "");
const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} };

test("copy: every new string is verbatim from the approved Round 35 frames (P52)", () => {
  const c = mgt169Copy("zh-TW");
  assert.deepEqual([c.reject, c.rejectTitle, c.reason, c.reasonHint, c.confirmReject, c.reasonEmpty, c.reasonTooLong, c.rejectedToast, c.rejectedLine, c.rejectedTag],
    ["不通過", "不通過此筆回報", "原因", "租客會看到這段原因。", "確認不通過", "請填原因。", "原因最多 500 字。", "此筆回報未通過，租客會在 App 看到原因。", "回報未通過・{date}", "未通過"]);
  assert.deepEqual([c.todayNoBills, c.previewLink, c.rentOnly, c.doneLead, c.toMoney, c.partLead, c.partHint, c.notGenerated, c.generated],
    ["{month} 月帳單尚未產生", "預覽帳單", "此次僅產生租金，電費與其他費用不在此次帳單內。", "{month} 月帳單已產生：{n} 份租約，應繳 {amount}。", "前往收款",
      "{month} 月帳單已產生 {n} 份，{k} 份未產生。", "請查看原因後再試一次。", "未產生", "{n} 份已產生"]);
  // R1-BILL's approved lead with 尚未 (r16) and its button; reused approved strings.
  assert.equal(c.previewLead, "{month} 月帳單尚未產生：{n} 份租約，應繳 {amount}。");
  assert.equal(c.generate, "產生 {month} 月帳單");
  assert.deepEqual([c.saveFailed, c.retry, c.readFailed, c.required, c.cancel], ["沒有存成功，請再試一次。", "再試一次", "目前無法載入，請再試一次。", "（必填）", "取消"]);
  assert.equal(statusTones.manager["未產生"], "danger"); assert.equal(statusTones.manager["未通過"], "mute");
});

// ---- R35-REJ-ENTRY: the panel with 「不通過」 -----------------------------------------------------------------------
const ready = (extra: Partial<Extract<PayConfirmPanel, { state: "ready" }>> = {}): PayConfirmPanel => ({ state: "ready", id: id(7), status: "submitted",
  amountMinor: "1000000", currency: "TWD", paidOn: "2026-11-12", last5: "54321", note: null, place: "民生 3F 房間 A", tenant: "王小明", ...extra });
const drawer = (panel: PayConfirmPanel, role: Session["role"] = "manager", reject = true) => renderToStaticMarkup(<AppRouterContext.Provider value={router as never}>
  <PayConfirmDrawer session={staff(role)} panel={panel}
  closeHref="/m/payments?month=2026-11&tab=all" retryHref={`/m/payments?month=2026-11&tab=all&confirm=${id(7)}`} returnTo="/m/payments?month=2026-11&tab=all"
  action={async () => {}} {...(reject ? { available: yes, reject: { doneHref: "/m/payments?month=2026-11&tab=all&done=rejected" } } : {})} /></AppRouterContext.Provider>);

test("R35-REJ-ENTRY (MGT-169-AC1): P-ADM / P-MGR / P-ACC see 「不通過」 bottom left; 「確認已繳款」 stays the only solid button and the confirm form has only hidden routing fields", () => {
  for (const role of ["admin", "manager", "accountant"] as const) {
    const html = drawer(ready(), role);
    assert.equal((html.match(/class="btn pri"/g) ?? []).length, 1, role);
    assert.match(html, /<button type="button" class="btn txt v3-r169-reject" data-testid="reject-report">不通過<\/button>/);
    const foot = html.slice(html.indexOf("v3-r169-foot"));
    assert.ok(foot.indexOf("不通過") < foot.indexOf("取消") && foot.indexOf("取消") < foot.indexOf("確認已繳款"), "不通過 left, 取消 then the solid confirm");
    // Spec-Change: MGT-169-AC6 Deposit Q6 (hub 106545cd); hidden drawer return marker.
    // Spec-Change: MGT-195-AC1 — the panel always says which bills it showed, or that it showed none.
    assert.deepEqual([...html.matchAll(/<input [^>]*name="([^"]+)"/g)].map(m => m[1]), ["paymentId", "confirmPanel", "returnTo", "confirmPlan"], "no reason field before 不通過");
    for (const text of ["確認已繳款．王小明", "民生 3F 房間 A・王小明", "金額", "NT$10,000", "繳款日期", "帳號末五碼", "54321", "備註"]) assert.ok(html.includes(text), text);
    assert.match(html, /href="\/brand\/v3\/mgt169\.css"/);
  }
});
test("R35-REJ-ENTRY: no 「不通過」 without the wiring, on a report that is not waiting, or on the read error / no-permission states", () => {
  assert.doesNotMatch(drawer(ready(), "manager", false), /不通過|v3-r169/, "the panel without MGT-169 wiring is the approved MGT-114 panel");
  for (const status of ["confirmed", "rejected", "reversed", "withdrawn", "replaced", "other"] as const) assert.doesNotMatch(drawer(ready({ status })), /不通過|reject-report/, status);
  for (const state of ["forbidden", "unavailable", "not_found"] as const) assert.doesNotMatch(drawer({ state }), /不通過|reject-report/, state);
});

// ---- R35-REJ-REASON / R35-REJ-ERR: the command ------------------------------------------------------------------------
const yes = async () => true;
test("MGT-169-AC2/AC4 command: required, at most 500 characters (code points), race and lost-reply mapping; the writer gets the trimmed reason", async () => {
  const calls: unknown[][] = [];
  const reject = async (...args: unknown[]) => { calls.push(args); };
  const s = staff("manager");
  assert.deepEqual(await rejectReport(s, { paymentId: id(7), reason: "  \n " }, { available: yes, reject: reject as never }), { ok: false, reason: "required" });
  assert.deepEqual(await rejectReport(s, { paymentId: id(7), reason: "字".repeat(REJECT_REASON_MAX + 1) }, { available: yes, reject: reject as never }), { ok: false, reason: "too_long" });
  for (const bad of [null, [], { paymentId: "x", reason: "r" }, { paymentId: id(7) }, { paymentId: id(7), reason: 5 }])
    assert.deepEqual(await rejectReport(s, bad, { available: yes, reject: reject as never }), { ok: false, reason: "failed" }, JSON.stringify(bad));
  assert.equal(calls.length, 0, "nothing reaches the writer before validation passes");
  const emoji = "🙂".repeat(REJECT_REASON_MAX);
  assert.equal(emoji.length, 1000); assert.equal(reasonLength(emoji), 500);
  assert.deepEqual(await rejectReport(s, { paymentId: id(7), reason: ` ${emoji} ` }, { available: yes, reject: reject as never }), { ok: true });
  assert.deepEqual(calls.at(-1)?.slice(1), [id(7), emoji, { quiet: true, bell: true }], "Codex r1 #1: the 3.0 path always asks for the quiet writer (J3 bell: with the approved 3.0 bell row)");
  const failing = (key: string) => async () => { throw new FlowError(key); };
  assert.deepEqual(await rejectReport(s, { paymentId: id(7), reason: "r" }, { available: yes, reject: failing("errors.paymentChangedByTenant") }), { ok: false, reason: "changed" });
  assert.deepEqual(await rejectReport(s, { paymentId: id(7), reason: "r" }, { available: yes, reject: failing("errors.generic") }), { ok: false, reason: "failed" });
  assert.deepEqual(await rejectReport(s, { paymentId: id(7), reason: "r" }, { available: yes, reject: failing("errors.paymentResultsActive") }), { ok: false, reason: "failed" });
  assert.deepEqual(await rejectReport(s, { paymentId: id(7), reason: "r" }, { available: yes, reject: async () => { throw new Error("db down"); } }), { ok: false, reason: "failed" });
  for (const [status, expected] of [["rejected", { ok: true }], ["withdrawn", { ok: false, reason: "changed" }], ["replaced", { ok: false, reason: "changed" }], ["confirmed", { ok: false, reason: "failed" }]] as const) {
    const read = async () => ready({ status });
    assert.deepEqual(await rejectReport(s, { paymentId: id(7), reason: "r" }, { available: yes, reject: failing("errors.paymentState"), read: read as never }), expected, status);
  }
  // Codex r2 #3: A failed availability lookup refuses before the writer runs.
  const before = calls.length;
  assert.deepEqual(await rejectReport(s, { paymentId: id(7), reason: "r" }, { available: async () => false, reject: reject as never }), { ok: false, reason: "failed" });
  assert.equal(calls.length, before, "the writer was never called");
  // P-MNT has no pay.record: refused before the writer.
  assert.deepEqual(await rejectReport(staff("maintenance"), { paymentId: id(7), reason: "r" }, { available: yes, reject: reject as never }), { ok: false, reason: "failed" });
  assert.equal(calls.length, before);
});

// ---- R35-REJ-DONE: the row, the toast -------------------------------------------------------------------------------
function bill(status: MoneyMonthBill["status"], leaseId: string): MoneyMonthBill {
  return { leaseId, status, month: "2026-11", place: "民生 3F 房間 A", tenantName: "王小明", currency: "TWD", dueDate: "2026-11-10", propertyToday: "2026-11-14",
    totalMinor: "1200000", confirmedMinor: "0", remainingMinor: "1200000" };
}
const bills = (rows: MoneyMonthBill[], filteredTotals?: unknown): MoneyMonthBills => ({ state: "ready", month: "2026-11", today: "2026-11-14", timezone: "Asia/Taipei", population: "rent_roll_active_unarchived",
  counts: { all: rows.length, paid: 0, reported: 0, overdue: 1, due_today: 0, future: 0 }, filteredCount: rows.length, totals: [],
  outstanding: { leaseCount: 1, currencies: [] }, rows, nextCursor: null, ...(filteredTotals ? { filteredTotals } : {}) } as MoneyMonthBills);
const reports = { state: "ready", month: "2026-11", today: "2026-11-14", timezone: "Asia/Taipei", yourTurn: 0, attachedCount: 0, otherCount: 0, otherScope: "all_pending", attached: [], other: [], nextCursor: null } as Extract<Parameters<typeof MoneyPage>[0]["reports"], { state: "ready" }>;
const changes = { withdrawn: {}, edited: {}, rejected: { [id(9)]: "2026-11-13T02:00:00.000000Z" } };
const money = (props: Partial<Parameters<typeof MoneyPage>[0]>, locale: Session["locale"] = "zh-TW") => renderToStaticMarkup(<MoneyPage session={{ ...staff("manager"), locale }} month="2026-11" tab="all"
  bills={bills([bill("overdue", id(9))])} reports={reports} changes={changes} {...props} />);

test("R35-REJ-DONE (MGT-169-AC3): the row keeps its own status, 來源 reads 「回報未通過・{日期}」, and the toast shows once; OFF none of it", () => {
  const on = money({ payConfirm: true });
  assert.match(on, /data-status="overdue"/, "no new row status");
  assert.match(on, /data-testid="money-rejected">回報未通過・2026年11月13日</);
  assert.doesNotMatch(on, /reject-toast/);
  const toast = money({ payConfirm: true, rejectedToast: true });
  assert.match(toast, /role="status" aria-live="polite" data-testid="reject-toast">此筆回報未通過，租客會在 App 看到原因。</);
  const off = money({});
  assert.doesNotMatch(off, /回報未通過|money-rejected|reject-toast/, "without daily_ops_pay_confirm the page is unchanged");
  assert.equal(off, money({ changes: { withdrawn: {}, edited: {} } }), "OFF markup does not depend on the rejected lines");
  assert.doesNotMatch(money({ rejectedToast: true }), /reject-toast/, "the toast exists only with the panel");
  // The wide (1280) table: 來源 cell too.
  const wide = money({ payConfirm: true, bills: bills([bill("overdue", id(9))], [{ status: "overdue", currency: "TWD", count: 1, totalMinor: "1200000", confirmedMinor: "0", remainingMinor: "1200000" }]) });
  assert.equal((wide.match(/回報未通過・2026年11月13日/g) ?? []).length, 2, "the wide and the narrow table");
});

// ---- R35-TODAY-NOBILL -------------------------------------------------------------------------------------------------
test("R35-TODAY-NOBILL (MGT-169-AC5): 「{月} 月帳單尚未產生」 instead of an amount or progress; 「預覽帳單」 only for P-ADM / P-ACC", () => {
  const adm = renderToStaticMarkup(<NoBills month={12} preview locale="zh-TW" />);
  assert.equal(strip(adm), "12 月帳單12 月帳單尚未產生預覽帳單");
  assert.match(adm, /<a class="btn txt"[^>]*data-testid="today-preview-bills"[^>]*>預覽帳單<\/a>/);
  assert.ok(adm.includes(`href="${BILLS_PATH}"`));
  assert.doesNotMatch(adm, /NT\$|<progress|btn pri/);
  const mgr = renderToStaticMarkup(<NoBills month={12} preview={false} locale="zh-TW" />);
  assert.equal(strip(mgr), "12 月帳單12 月帳單尚未產生"); assert.doesNotMatch(mgr, /<a /);
  const turns = { payments: { state: "off" }, rentals: { state: "off" }, overdue: { state: "off" }, roomUnits: {} } as never;
  const page = (monthly: unknown, role: Session["role"] = "accountant") => renderToStaticMarkup(<TodayPage session={staff(role)} turns={turns} monthly={monthly as never} query={{}} />);
  const empty = { rows: [{ currency: "TWD", due: "0", received: "0" }], month: 12, defaultCurrency: "TWD" };
  assert.match(page({ ...empty, noBills: { preview: true } }), /today-no-bills[\s\S]*預覽帳單/);
  assert.doesNotMatch(page({ ...empty, noBills: { preview: false } }, "manager"), /預覽帳單/);
  assert.doesNotMatch(page(empty), /today-no-bills|尚未產生/, "billing_previews OFF: 今天 is unchanged");
  assert.doesNotMatch(page({ ...empty, noBills: { preview: true } }), /<li data-turn-kind/, "no 今天 row is added");
  const billed = { rows: [{ currency: "TWD", due: "1200000", received: "0" }], month: 12, defaultCurrency: "TWD", noBills: { preview: true } };
  assert.match(page(billed), /confirmed-bills/); assert.doesNotMatch(page(billed), /today-no-bills/, "once bills exist the approved large number applies");
});
test("todayBillsNotice: needs an active lease, no bill this month and billing_previews; the link follows stmt.generate; a failed lookup is OFF", async () => {
  const on = async () => true, off = async () => false, boom = async () => { throw new Error("lookup"); };
  const none = { rows: [{ currency: "TWD", due: "0", received: "0", lease_id: id(5) }], month: 12, defaultCurrency: "TWD", counts: { billed: 0, missing: 1 } } as never;
  for (const [role, preview] of [["admin", true], ["accountant", true], ["manager", false]] as const)
    assert.deepEqual(await todayBillsNotice(staff(role), none, on), { preview }, role);
  assert.equal(await todayBillsNotice(staff("admin"), none, off), undefined);
  assert.equal(await todayBillsNotice(staff("admin"), none, boom), undefined);
  assert.equal(await todayBillsNotice(staff("admin"), { rows: [{ currency: "TWD", due: "100", received: "0", lease_id: id(5) }], month: 12, defaultCurrency: "TWD" } as never, on), undefined);
  assert.equal(await todayBillsNotice(staff("admin"), { rows: [{ currency: "TWD", due: "0", received: "0", lease_id: null }], month: 12, defaultCurrency: "TWD", counts: { billed: 0, missing: 0 } } as never, on), undefined, "no lease: nothing to generate");
  const context = async () => ({ period: "2026-12", currency: "TWD" }), rows = async () => [{ currency: "TWD", due: "0", received: "0" }] as never;
  assert.deepEqual(await readTodayMonthly(staff("admin"), { context: context as never, rows }), { rows: [{ currency: "TWD", due: "0", received: "0" }], month: 12, defaultCurrency: "TWD" }, "own deps: today's result");
  assert.deepEqual((await readTodayMonthly(staff("admin"), { context: context as never, rows, bills: async () => ({ preview: true }) }))?.noBills, { preview: true });
  assert.equal((await readTodayMonthly(staff("admin"), { context: context as never, rows, bills: async () => { throw new Error("x"); } }))?.noBills, undefined, "a failure only drops the sentence");
});

// ---- R35-BILL-RENT / R35-BILL-DONE / R35-BILL-PART --------------------------------------------------------------------
const row = (n: number, state: BillLease["state"], amountMinor: string | null, extra: Partial<BillLease> = {}): BillLease => ({ leaseId: id(n), place: `八德路 ${n}F`, tenant: `蔡先生${n}`, currency: "TWD",
  state, amountMinor, digest: state === "ready" ? String(n).repeat(64).slice(0, 64) : null, reason: state === "unsupported" ? "partial_or_moveout" : null, ...extra });
const preview = (rows: BillLease[]): Extract<BillPreview, { state: "ready" }> => ({ state: "ready", month: "2026-12", rows });
const page = (rows: BillLease[], tried = false, posting = true) => renderToStaticMarkup(<BillsPage view={billsView(preview(rows), tried)} locale="zh-TW" posting={posting} action={async () => {}} />);
const headers = (html: string) => [...html.matchAll(/<th scope="col">([^<]*)<\/th>/g)].map(m => m[1]);

test("billsView (Ron 2026-11-30): empty / nothing / preview / done / part; refused leases are never counted or 未產生; entries only for leases that can be generated", () => {
  const p = billsView(preview([row(1, "ready", "3000000"), row(2, "ready", "2800000"), row(3, "unsupported", null)]), false);
  assert.equal(p.mode, "preview"); assert.equal(p.ready.count, 2); assert.deepEqual(p.ready.amounts, [{ currency: "TWD", amountMinor: "5800000" }]);
  assert.deepEqual(p.entries, [`${id(1)}:${"1".repeat(64)}`, `${id(2)}:${"2".repeat(64)}`]);
  assert.equal(billsView(preview([row(1, "ready", "3000000")]), true).mode, "part", "an attempt that generated nothing is a result");
  assert.equal(billsView(preview([row(1, "generated", "3000000"), row(2, "generated", "2800000")]), false).mode, "done");
  const done = billsView(preview([row(1, "generated", "3000000"), row(3, "unsupported", null)]), true);
  assert.deepEqual([done.mode, done.missing, done.generated.count], ["done", 0, 1], "a refused part-month lease does not make the result partial");
  const part = billsView(preview([row(1, "generated", "3000000"), row(2, "ready", "900000"), row(3, "unsupported", null)]), true, [id(2), id(3), "x"]);
  assert.deepEqual([part.mode, part.missing, part.generated.count], ["part", 1, 1]); assert.deepEqual(part.entries, [`${id(2)}:${"2".repeat(64)}`]);
  assert.deepEqual(part.conflicts, [id(2)], "only a lease that can still be generated carries the conflict line");
  assert.equal(billsView(preview([]), false).mode, "empty");
  assert.equal(billsView(preview([row(3, "unsupported", null)]), true).mode, "nothing");
});
test("R35-BILL-RENT (MGT-169-AC6): only 租金 and 合計 (電費/其他 hidden, never —), the 尚未 lead and the rent-only line, one solid 「產生 12 月帳單」", () => {
  const html = page([row(1, "ready", "3000000"), row(2, "ready", "2800000"), row(3, "unsupported", null)]);
  assert.deepEqual(headers(html), ["物件・租客", "租金", "合計"]);
  const table = html.slice(html.indexOf("<table"), html.indexOf("</table>"));
  assert.doesNotMatch(table, /電費|其他/, "no column, no empty cell for them");
  assert.match(html, /<h1 data-testid="bills-lead">12 月帳單尚未產生：2 份租約，應繳 NT\$58,000。<\/h1>/);
  assert.match(html, /data-testid="bills-rent-only">此次僅產生租金，電費與其他費用不在此次帳單內。</);
  assert.equal((html.match(/class="btn pri"/g) ?? []).length, 1); assert.match(html, />產生 12 月帳單<\/button>/);
  assert.deepEqual([...html.matchAll(/name="lease" value="([^"]+)"/g)].map(m => m[1].split(":")[0]), [id(1), id(2)]);
  assert.match(html, /name="month" value="2026-12"/);
  assert.match(html, /收款 › 帳單預覽/);
  assert.match(strip(html), /2 份租約NT\$58,000NT\$58,000$/, "the total row");
  // A lease the existing preview cannot bill shows its existing reason, never a tag before any attempt.
  assert.match(html, /data-testid="bills-reason">租約只涵蓋本月部分期間或記錄了搬離日期。</);
  assert.doesNotMatch(html, /bills-not-generated|v3-wide-danger/, "no 未產生 tag before any attempt");
  assert.doesNotMatch(page([row(1, "ready", "3000000")], false, false), /<form|btn pri/, "monthly_rent_posting OFF: a read-only preview");
});
test("R35-BILL-DONE (MGT-169-AC7): the lead with the total and the outline 「前往收款」 to this month; no solid button; amounts as previewed", () => {
  const html = page([row(1, "generated", "3000000"), row(2, "generated", "2800000")], true);
  assert.match(html, /<h1 data-testid="bills-lead">12 月帳單已產生：2 份租約，應繳 NT\$58,000。<\/h1>/);
  assert.match(html, /<a class="btn o"[^>]*data-testid="bills-to-money"[^>]*>前往收款<\/a>/);
  assert.ok(html.includes('href="/m/payments?month=2026-12&amp;tab=all"'));
  assert.doesNotMatch(html, /btn pri|<form|此次僅產生租金/);
  assert.match(strip(html), /NT\$30,000NT\$30,000[\s\S]*2 份租約NT\$58,000NT\$58,000$/);
});
test("R35-BILL-PART (MGT-169-AC7 + Ron 2026-11-30): 「已產生 n 份，k 份未產生。」, danger 「未產生」 with 「狀態已變更，請重新整理。」 or 「沒有存成功，請再試一次。」, refused rows with their B-008 reason and —, 「{n} 份已產生」, solid 「再試一次」", () => {
  const rows = [row(1, "generated", "3000000"), row(2, "ready", "900000"), row(4, "ready", "800000"), row(3, "unsupported", null)];
  // Spec-Change: Design hub #332 — only a row that failed in this visit is a failed row
  const html = renderToStaticMarkup(<BillsPage view={billsView(preview(rows), true, [id(4)], [`${id(2)}:${"2".repeat(64)}`])} locale="zh-TW" posting action={async () => {}} />);
  assert.match(html, /<h1 data-testid="bills-lead">12 月帳單已產生 1 份，2 份未產生。<\/h1>/);
  assert.match(html, /data-testid="bills-part-hint">請查看原因後再試一次。</);
  // Spec-Change: Design hub #332 — only a row that failed in this visit is a failed row
  assert.equal((html.match(/data-testid="bills-not-generated"/g) ?? []).length, 2, "only leases that failed in this visit");
  assert.match(strip(html), /八德路 2F蔡先生2未產生沒有存成功，請再試一次。NT\$9,000—/, "rejected_disabled, an error or no answer: GS-02; 租金 as previewed, 合計 —");
  assert.match(strip(html), /八德路 4F蔡先生4未產生狀態已變更，請重新整理。NT\$8,000—/, "rejected_conflict");
  assert.match(strip(html), /八德路 3F蔡先生3租約只涵蓋本月部分期間或記錄了搬離日期。——/, "a refused lease: its B-008 reason and —, no 未產生 tag");
  assert.match(strip(html), /1 份已產生NT\$30,000NT\$30,000$/, "the total counts generated bills only");
  assert.equal((html.match(/class="btn pri"/g) ?? []).length, 1); assert.match(html, />再試一次<\/button>/);
  assert.deepEqual([...html.matchAll(/name="lease" value="([^"]+)"/g)].map(m => m[1].split(":")[0]), [id(2), id(4)], "再試一次 never resends a generated or refused lease");
});
test("R1-BILL empty frame (Ron 2026-11-30): no active lease → 「12 月沒有要產生的帳單」, 「有生效中的租約，才會產生帳單。」, 「補上租約」 for admins only; no NT$0, no 0 份租約", () => {
  const empty = (addLease: boolean) => renderToStaticMarkup(<BillsPage view={billsView(preview([]), false)} locale="zh-TW" posting action={async () => {}} addLease={addLease} />);
  const adm = empty(true);
  assert.match(adm, /<h1>12 月沒有要產生的帳單<\/h1><p>有生效中的租約，才會產生帳單。<\/p>/);
  assert.match(adm, /<a class="btn pri"[^>]*data-testid="bills-add-lease"[^>]*>補上租約<\/a>/); assert.ok(adm.includes('href="/m/leases/new"'));
  assert.doesNotMatch(empty(false), /補上租約|btn pri/, "accountants see no button");
  for (const html of [adm, empty(false)]) assert.doesNotMatch(html, /NT\$|0 份租約|<table|<form/);
  // Leases exist but none can be billed: the frame's headline, the rows with their reasons, no count, no total, no button.
  const nothing = renderToStaticMarkup(<BillsPage view={billsView(preview([row(3, "unsupported", null)]), false)} locale="zh-TW" posting action={async () => {}} />);
  assert.match(nothing, /<h1 data-testid="bills-lead">12 月沒有要產生的帳單<\/h1>/);
  assert.doesNotMatch(nothing, /NT\$|份租約|bills-total|<form|未產生/);
  assert.ok(nothing.includes("租約只涵蓋本月部分期間或記錄了搬離日期。"));
});
test("MGT-169-AC8: skeleton without numbers, read failure 「目前無法載入，請再試一次。」 with 「再試一次」", () => {
  const loading = renderToStaticMarkup(<BillsLoading label="帳單預覽" />);
  assert.match(loading, /aria-busy="true"/); assert.doesNotMatch(strip(loading), /\d|NT\$/);
  const failed = renderToStaticMarkup(<BillsFailed locale="zh-TW" retryHref="/m/payments/bills?month=2026-12" />);
  assert.match(failed, /role="alert"><p>目前無法載入，請再試一次。<\/p><a class="btn o" href="\/m\/payments\/bills\?month=2026-12">再試一次<\/a>/);
});
test("generateBills: P-ADM / P-ACC only; valid, de-duplicated entries; one writer call each with the previewed digest and a fresh request id; a failure continues", async () => {
  const calls: { leaseId: string; month: string; requestId: string; expectedDigest: string }[] = [];
  const write = async (_s: Session, input: { leaseId: string; month: string; requestId: string; expectedDigest: string }) => {
    calls.push(input); if (input.leaseId === id(2)) throw new Error("db"); return { status: "created" as const };
  };
  const entries = [`${id(1)}:${"a".repeat(64)}`, `${id(1)}:${"b".repeat(64)}`, `${id(2)}:${"c".repeat(64)}`, "junk", `${id(3)}:short`, 5];
  for (const role of ["manager", "maintenance"] as const)
    await assert.rejects(generateBills(staff(role), { month: "2026-12", entries }, { write: write as never }), (e: unknown) => e instanceof FlowError && e.key === "errors.forbidden");
  assert.deepEqual(await generateBills(staff("admin"), { month: "2026-13", entries }, { write: write as never }), { month: null, outcomes: [] });
  const result = await generateBills(staff("accountant"), { month: "2026-12", entries }, { write: write as never });
  assert.deepEqual(result.outcomes, [{ leaseId: id(1), status: "created" }, { leaseId: id(2), status: "error" }]);
  assert.deepEqual(calls.map(c => [c.leaseId, c.month, c.expectedDigest]), [[id(1), "2026-12", "a".repeat(64)], [id(2), "2026-12", "c".repeat(64)]]);
  assert.notEqual(calls[0].requestId, calls[1].requestId);
});
test("flag predicates: billing_previews alone for the page; both J3 flags for generating; a failed lookup is OFF", async () => {
  const flags = (on: Record<string, boolean>) => async (_o: string, key: string) => on[key] === true;
  assert.equal(await billPreviewEnabledForOrg(ORG, flags({ billing_previews: true })), true);
  assert.equal(await billPostingEnabledForOrg(ORG, flags({ billing_previews: true })), false);
  assert.equal(await billPostingEnabledForOrg(ORG, flags({ billing_previews: true, monthly_rent_posting: true })), true);
  assert.equal(await billPostingEnabledForOrg(ORG, flags({ monthly_rent_posting: true })), false);
  for (const fn of [billPreviewEnabledForOrg, billPostingEnabledForOrg]) {
    assert.equal(await fn(ORG, async () => { throw new Error("lookup"); }), false);
    assert.equal(await fn(ORG, async () => "true"), false, "strict boolean");
    assert.equal(await fn(null, async () => true), false);
  }
});
test("MGT-169 CSS is wholly v3-scoped, token-only, and loaded only by the ON pieces", () => {
  const css = postcss.parse(readFileSync("public/brand/v3/mgt169.css", "utf8"));
  css.walkRules(rule => { for (const selector of rule.selectors) assert.ok(selector.startsWith('html[data-brand="v2"][data-brand-v3]'), selector); });
  css.walkDecls(decl => assert.doesNotMatch(decl.value, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i, decl.toString()));
});

// ---- Codex r1 regressions ---------------------------------------------------------------------------------------------
test("Codex r1 #1: 不通過 is offered with payment_results_v2 ON or OFF; a failed lookup hides it", async () => {
  assert.equal(await quietRejectAvailable(ORG, async () => false), true);
  assert.equal(await quietRejectAvailable(ORG, async () => true), true);
  for (const answer of [async () => { throw new Error("lookup"); }, async () => "false", async () => undefined])
    assert.equal(await quietRejectAvailable(ORG, answer as never), false);
  assert.equal(await quietRejectAvailable(null, async () => false), false);
  // The writer's quiet branch: no producer, no center ticket unless the J3 bell asks for it, under v2 only the in-app-only source emitter (source pin).
  const writer = readFileSync("src/server/domain.ts", "utf8");
  const body = writer.slice(writer.indexOf("export async function rejectPayment"), writer.indexOf("// Property and owner spreadsheets"));
  assert.match(body, /const source=enabled \? \(options\.quiet \? await emitQuietPaymentRejection\(client,session\.orgId,paymentId\) : await emitPaymentResult\(client,paymentId,"payment_rejected"\)\) : null;/);
  assert.match(body, /const center=options\.quiet && !options\.bell \? null : await beginPaymentCenter\(/);
  assert.match(body, /if \(!options\.quiet\) await producePaymentResultEvent\(client,session,paymentId\);/);
  assert.match(body, /if \(options\.quiet && Array\.from\(reason\.trim\(\)\)\.length > 500\) throw new FlowError\("errors\.reasonTooLong"\);/, "Codex r2 #2: the cap is 3.0-only");
});
test("Codex r1 #2: a generated bill without its amount is never totalled or shown as NT$0", () => {
  const view = billsView(preview([row(1, "generated", null)]), false);
  assert.deepEqual([view.mode, view.generated], ["done", { count: 1, amounts: [] }]);
  const html = page([row(1, "generated", null)], true);
  assert.doesNotMatch(html, /NT\$0\b/);
  assert.match(html, /12 月帳單已產生：1 份租約，應繳 —。/);
});
test("after-start 12/23: in the wide table the opened 看紀錄 has a row of its own, 來源 keeps only the link; the narrow list opens it inside the bill", () => {
  const history = { leaseId: id(9), data: { state: "ready" as const, lines: [{ id: id(11), tenant: "王小明", amountMinor: "1000000", currency: "TWD", at: "2026-11-13T02:05:00.000000Z", reason: "金額不符，請補繳差額。" }] } };
  const html = money({ payConfirm: true, bills: bills([bill("overdue", id(9))], []), changes: { ...changes, rejectedLog: [id(9)] }, rejectedHistory: history });
  const wide = html.slice(html.indexOf('data-testid="money-wide"')).split("</table>")[0], narrow = html.replace(wide, "");
  const source = wide.match(/<td class="v3-wide-source">.*?<\/td>/)![0];
  assert.match(source, /看紀錄<\/a>/); assert.doesNotMatch(source, /金額不符/);
  const own = wide.match(/<tr data-testid="money-wide-below"><td colSpan="9">.*?<\/td><\/tr>/)![0];
  assert.match(strip(own), /王小明送出回報 NT\$10,000 未通過金額不符，請補繳差額。/);
  assert.equal(wide.match(/<th /g)!.length, 9);
  assert.match(narrow, /金額不符，請補繳差額。/);
  assert.doesNotMatch(money({ payConfirm: true, bills: bills([bill("overdue", id(9))], []), changes: { ...changes, rejectedLog: [id(9)] } }), /money-wide-below/, "nothing is opened");
});
test("after-start 12/23: 帳單預覽 goes from this month to the next and back, never to an earlier one, and says that it is working", () => {
  const months = (month: string, current?: string) => [...renderToStaticMarkup(<BillsPage view={billsView({ ...preview([row(1, "ready", "3000000")]), month }, false)} locale="zh-TW" posting action={async () => {}} current={current} />)
    .matchAll(/href="(\/m\/payments\/bills\?month=[^"]+)"[^>]*>([‹›])</g)].map(m => `${m[2]}${m[1].slice(-7)}`);
  assert.deepEqual(months("2026-12", "2026-12"), ["›2027-01"], "earlier months may be paid from before Condola");
  assert.deepEqual(months("2027-01", "2026-12"), ["‹2026-12"]);
  assert.deepEqual(months("2026-10", "2026-12"), ["›2026-11"], "from an earlier address only forward");
  assert.deepEqual(months("2026-12"), []);
  // MGT-169-AC9: how many this run makes, in the place of the small line.
  const making = (n: number, pending: boolean, locale: "zh-TW" | "en" = "zh-TW") => strip(renderToStaticMarkup(<BillsMaking n={n} pending={pending} locale={locale}><p>此次僅產生租金</p></BillsMaking>));
  assert.deepEqual([making(12, true), making(1, true), making(12, false)], ["正在產生 12 份帳單，請稍候。", "正在產生 1 份帳單，請稍候。", "此次僅產生租金"]);
  assert.deepEqual([making(12, true, "en"), making(1, true, "en")], ["Generating 12 bills. Please wait.", "Generating 1 bill. Please wait."]);
});
test("Codex r1 #3 / r2 #1 (MGT-169-AC3): 看紀錄 stays on the row whenever the lease has a rejected report, also after a newer report; the temporary line follows its own rule; OFF none", () => {
  const history = { leaseId: id(9), data: { state: "ready" as const, lines: [{ id: id(11), tenant: "王小明", amountMinor: "1000000", currency: "TWD", at: "2026-11-13T02:05:00.000000Z", reason: "金額不符，請補繳差額。" }] } };
  const closed = money({ payConfirm: true, changes: { ...changes, rejectedLog: [id(9)] } });
  assert.match(closed, />看紀錄<\/a>/); assert.ok(closed.includes(`rlog=${id(9)}#bill-${id(9)}`));
  assert.doesNotMatch(closed, /money-rejected-history"/);
  // The temporary line is gone (a newer report or payment arrived) but the log stays.
  const later = money({ payConfirm: true, changes: { withdrawn: {}, edited: {}, rejected: {}, rejectedLog: [id(9)] }, rejectedHistory: history });
  assert.doesNotMatch(later, /回報未通過・/);
  assert.match(later, /看紀錄：此筆回報改過什麼。/);
  assert.match(strip(later), /王小明送出回報 NT\$10,000 未通過金額不符，請補繳差額。11\/13 10:05/);
  assert.match(later, /class="v3-wide-status v3-wide-mute" data-manager-status="未通過" data-testid="money-rejected-tag">未通過</);
  // A pending report on the row: 租客回報 in 來源, and the log is still there.
  const pending = renderToStaticMarkup(<MoneyPage session={staff("manager")} month="2026-11" tab="all" bills={bills([bill("reported", id(9))])}
    reports={{ ...reports, attached: [{ id: id(12), leaseId: id(9), place: "民生 3F 房間 A", tenantName: "王小明", amountMinor: "1000000", currency: "TWD", paidOn: "2026-11-14",
      submittedAt: "2026-11-14T01:00:00Z", source: "tenant_portal", bankTransactionId: null, proofFileId: null, billRows: [{ leaseId: id(9), month: "2026-11" }], attachment: "oldest_unpaid" }], yourTurn: 1 }}
    changes={{ withdrawn: {}, edited: {}, rejected: {}, rejectedLog: [id(9)] }} payConfirm />);
  assert.match(pending, /租客回報/); assert.match(pending, />看紀錄<\/a>/);
  const failed = money({ payConfirm: true, changes: { ...changes, rejectedLog: [id(9)] }, rejectedHistory: { leaseId: id(9), data: { state: "unavailable" } } });
  assert.match(failed, /data-testid="money-rejected-history-failed">目前無法載入，請再試一次。</);
  assert.doesNotMatch(money({ changes: { ...changes, rejectedLog: [id(9)] }, rejectedHistory: history }), /看紀錄|未通過/, "without daily_ops_pay_confirm nothing shows");
  assert.doesNotMatch(money({ payConfirm: true }), />看紀錄</, "no rejected report on the lease: no link");
});

// ---- Codex r3 ---------------------------------------------------------------------------------------------------------
test("Codex r3 #1: the quiet writer stores the row's bill in the rejecting UPDATE; the readers read it and never recompute", () => {
  const writer = readFileSync("src/server/domain.ts", "utf8");
  assert.match(writer, /UPDATE payments SET status='rejected',rejected_reason=\$2,rejected_row_invoice_id=\$4 WHERE id=\$1 AND org_id=\$3 AND status='submitted'/);
  // Codex r4 / Ron 「Fix + 5th round」: one rule, the month page's own SQL; no second copy of the attachment logic.
  assert.match(writer, /maybe<\{invoice_id:string\}>\(client,reportRowSql\(leaseEnd\),/);
  assert.doesNotMatch(writer, /REJECTED_ROW_SQL/);
  const page = readFileSync("src/server/b3-money-month.ts", "utf8");
  const rowSql = page.slice(page.indexOf("export function reportRowSql"));
  assert.match(rowSql, /\$\{leaseEnd \? B124_POPULATION_SQL : POPULATION_SQL\}/);
  assert.match(rowSql, /FROM attachments a\s+JOIN payments r ON r\.org_id = \$1 AND r\.id = a\.report_id AND r\.lease_id = a\.lease_id/);
  assert.match(writer, /: await client\.query\(`UPDATE payments SET status='rejected',rejected_reason=\$2 WHERE id=\$1 AND org_id=\$3 AND status='submitted'`/, "the legacy UPDATE is unchanged");
  const readers = readFileSync("src/server/b3-money-month.ts", "utf8");
  const cte = readers.slice(readers.indexOf("export const rejectedTargetsCte"), readers.indexOf("/** R35-REJ-DONE"));
  assert.match(cte, /p\.rejected_row_invoice_id IS NOT NULL/); assert.match(cte, /i\.id = r\.rejected_row_invoice_id/);
  assert.doesNotMatch(cte, /payment_allocations|confirmed_at|sum\(/, "no attachment is recomputed at read time");
  const sql = readFileSync("supabase/migrations/20261130130000_mgt169_rejection_row.sql", "utf8");
  assert.match(sql, /ADD COLUMN IF NOT EXISTS rejected_row_invoice_id uuid;/);
  assert.match(sql, /FOREIGN KEY \(org_id, lease_id, rejected_row_invoice_id\) REFERENCES public\.invoices\(org_id, lease_id, id\)/);
  assert.match(sql, /ADD CONSTRAINT invoices_org_lease_identity UNIQUE \(org_id, lease_id, id\);/);
  assert.doesNotMatch(sql.replace(/^--.*$/gm, ""), /(?<!IS )NOT NULL|GRANT|CREATE (OR REPLACE )?FUNCTION|CREATE TRIGGER|UPDATE |INSERT /, "additive DDL only");
});
test("Codex r3 #2 (R10-PAY-SHOT-HIST, MGT-156-AC2/AC6): a line with a viewable screenshot shows the image (history view) and 「・附截圖」; without, neither", () => {
  const line = { id: id(11), tenant: "王小明", amountMinor: "1000000", currency: "TWD", at: "2026-11-13T02:05:00.000000Z", reason: "金額不符。" };
  const render = (screenshot?: boolean) => money({ payConfirm: true, changes: { ...changes, rejectedLog: [id(9)] },
    rejectedHistory: { leaseId: id(9), data: { state: "ready", lines: [{ ...line, ...(screenshot === undefined ? {} : { screenshot }) }] } } });
  const shot = render(true);
  assert.match(strip(shot), /王小明送出回報 NT\$10,000・附截圖 未通過/);
  assert.ok(shot.includes(`/api/payment-report-screenshots/${id(11)}?view=history&amp;retry=0`), "the existing B-086 route, history view");
  for (const html of [render(false), render()]) {
    assert.doesNotMatch(html, /附截圖|payment-report-screenshots/);
    assert.match(strip(html), /王小明送出回報 NT\$10,000 未通過/);
  }
});

test("Design hub #332 rent-only: fresh partial view is a preview for the unattempted ready row", () => {
  const rows = [row(1, "generated", "3000000"), row(2, "ready", "2400000"), row(3, "unsupported", null)];
  const html = page(rows);
  assert.match(html, /12 月帳單已產生 1 份，1 份未產生。/);
  assert.doesNotMatch(html, /bills-not-generated|bills-part-hint|沒有存成功/);
  assert.match(strip(html), /八德路 2F蔡先生2NT\$24,000NT\$24,000/);
  assert.match(html, />產生 12 月帳單<\/button>/);
  assert.match(strip(html), /1 份已產生NT\$30,000NT\$30,000$/);
});

test("Design hub #332 rent-only: failed rows retain their submitted digests; unattempted ready rows keep preview amounts", () => {
  const rows = [row(1, "generated", "3000000"), row(2, "ready", "2400000"), row(3, "ready", "1900000"), row(4, "unsupported", null)];
  const original = `${id(2)}:${"a".repeat(64)}`;
  const partial = billsView(preview(rows), true, [], [original, `${id(4)}:${"b".repeat(64)}`]);
  assert.deepEqual(partial.failures, [id(2)]);
  const html = renderToStaticMarkup(<BillsPage view={partial} locale="zh-TW" posting action={async () => {}} />);
  assert.equal((html.match(/data-testid="bills-not-generated"/g) ?? []).length, 1);
  assert.match(strip(html), /八德路 2F蔡先生2未產生沒有存成功，請再試一次。NT\$24,000—/);
  assert.match(strip(html), /八德路 3F蔡先生3NT\$19,000NT\$19,000/);
  assert.match(html, /data-testid="bills-part-hint"/);
  assert.match(html, />再試一次<\/button>/);
  assert.deepEqual([...html.matchAll(/name="lease" value="([^"]+)"/g)].map(m => m[1]), [original, `${id(3)}:${"3".repeat(64)}`]);
});

test("MGT-169-AC7 S2c r3: rejected rent-only action retains previous rows and submitted digests for retry", async () => {
  const { submitBillsView } = await import("../components/v3/m/money/bills");
  const initial = billsView(preview([row(1, "generated", "3000000"), row(2, "ready", "2400000"), row(3, "ready", "1900000")]), true, [id(2)]);
  const form = new FormData();
  form.set("month", initial.month);
  const entries = [`${id(2)}:${"a".repeat(64)}`, `${id(3)}:${"b".repeat(64)}`];
  for (const entry of entries) form.append("lease", entry);
  form.append("lease", `${id(2)}:${"c".repeat(64)}`);
  const calls: string[][] = [];
  const action = async (data: FormData) => { calls.push(data.getAll("lease").map(String)); throw new Error("network drop"); };
  const partial = await submitBillsView(initial, form, action);
  assert.ok(partial);
  assert.equal(partial.mode, "part");
  assert.deepEqual(partial.rows, initial.rows);
  assert.deepEqual(partial.generated, initial.generated);
  assert.deepEqual(partial.failures, [id(2), id(3)]);
  assert.deepEqual(partial.conflicts, []);
  assert.deepEqual(partial.entries, entries);
  const html = renderToStaticMarkup(<BillsPage view={partial} locale="zh-TW" posting action={action} />);
  assert.equal((html.match(/data-testid="bills-not-generated"/g) ?? []).length, 2);
  assert.match(strip(html), /八德路 2F蔡先生2未產生沒有存成功，請再試一次。NT\$24,000—/);
  assert.match(strip(html), /八德路 3F蔡先生3未產生沒有存成功，請再試一次。NT\$19,000—/);
  assert.match(html, /data-testid="bills-part-hint"/);
  assert.match(html, />再試一次<\/button>/);
  assert.match(strip(html), /1 份已產生NT\$30,000NT\$30,000$/);
  const retry = new FormData();
  retry.set("month", initial.month);
  for (const match of html.matchAll(/name="lease" value="([^"]+)"/g)) retry.append("lease", match[1]);
  await submitBillsView(partial, retry, action);
  assert.deepEqual(calls, [[...entries, `${id(2)}:${"c".repeat(64)}`], entries]);
});

test("MGT-169-AC7 S2c r3: rejected rent-only action validates the first 2000 form entries and keeps null state", async () => {
  const { submitBillsView } = await import("../components/v3/m/money/bills");
  const initial = billsView(preview([row(1, "ready", "3000000"), row(2, "ready", "2400000"), row(3, "ready", "1900000")]), false);
  const form = new FormData();
  form.append("lease", `${id(1)}:short`);
  form.append("lease", new Blob(["not a string"]));
  const first = `${id(1)}:${"a".repeat(64)}`;
  form.append("lease", first);
  form.append("lease", `${id(1)}:${"b".repeat(64)}`);
  while (form.getAll("lease").length < 1999) form.append("lease", "invalid");
  const last = `${id(2)}:${"c".repeat(64)}`;
  form.append("lease", last);
  form.append("lease", `${id(3)}:${"d".repeat(64)}`);
  const action = async () => { throw new Error("network drop"); };
  const partial = await submitBillsView(initial, form, action);
  assert.ok(partial);
  assert.deepEqual(partial.failures, [id(1), id(2)]);
  assert.deepEqual(partial.entries, [first, last, initial.entries[2]]);
  assert.equal(await submitBillsView(null, form, action), null);
});

test("MGT-169-AC7 S2c r3: redirect and notFound are rethrown by the rent-only action reducer", async () => {
  const { submitBillsView } = await import("../components/v3/m/money/bills");
  const { redirect, notFound } = await import("next/navigation");
  const initial = billsView(preview([row(1, "ready", "3000000")]), false);
  for (const control of [() => redirect("/m/noperm?need=stmt.generate"), notFound]) {
    let thrown: unknown;
    try { control(); } catch (error) { thrown = error; }
    assert.ok(thrown);
    await assert.rejects(submitBillsView(initial, new FormData(), async () => { throw thrown; }), error => error === thrown);
  }
});

test("MGT-169-AC7/AC8 S2c r3: component action rejection renders failed rows; null readback renders a plain reload link", async () => {
  // Drive the real component's reducer using the same module-mock pattern as the flag-off tests.
  // A Next Link stub deliberately fails so client-side navigation cannot masquerade as a reload anchor.
  const { createRequire } = await import("node:module");
  const ts = (await import("typescript")).default;
  const path = "../components/v3/m/money/bills.tsx";
  const url = new URL(path, import.meta.url);
  const requireBills = createRequire(url);
  type View = import("./b169-bills").BillsView;
  const initial = billsView(preview([row(1, "ready", "3000000")]), false);
  let current: View | null = initial;
  let reduce: ((previous: View | null, form: FormData) => Promise<View | null>) | undefined;
  const react = { ...React, useActionState: (reducer: typeof reduce) => { reduce = reducer; return [current, () => {}, false]; } };
  const code = ts.transpileModule(readFileSync(url, "utf8"), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => name === "react" ? react
    : name === "@/components/link" ? { default: () => assert.fail("retry must be a plain anchor, not Next Link"), __esModule: true }
    : requireBills(name), exports);
  const Page = exports.BillsPage as typeof BillsPage;
  let reject = true;
  const element = <Page view={initial} locale="zh-TW" posting action={async () => { if (reject) throw new Error("network drop"); return null; }} />;
  assert.match(renderToStaticMarkup(element), /data-mode="preview"/);
  assert.ok(reduce);
  const form = new FormData();
  form.set("month", initial.month);
  form.append("lease", initial.entries[0]);
  current = await reduce(current, form);
  assert.deepEqual(current?.failures, [id(1)]);
  assert.deepEqual(current?.entries, initial.entries);
  const partial = renderToStaticMarkup(element);
  assert.match(partial, /data-testid="bills-not-generated"/);
  assert.match(partial, />再試一次<\/button>/);
  reject = false;
  current = await reduce(current, form);
  assert.equal(current, null);
  const html = renderToStaticMarkup(element);
  assert.match(html, /data-testid="bills-failed"/);
  assert.match(html, /role="alert"><p>目前無法載入，請再試一次。<\/p><a class="btn o" href="\/m\/payments\/bills\?month=2026-12">再試一次<\/a>/);
  assert.doesNotMatch(html, /<form|<button/);
});
