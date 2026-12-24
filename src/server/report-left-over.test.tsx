// MGT-228: the sentences and the arithmetic, without a database. The amounts themselves are in report-left-over.integration.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MonthCloseChecklist } from "@/components/v3/m/month-close";
import { ExpenseIncluded } from "@/components/v3/m/expenses/included";
import { LeftOverNote } from "@/components/v3/m/left-over-note";
import type { CloseChecks } from "./b3-month-close";
import { closeLeftText } from "./report-left-over-close";
import { expenseLeft, expenseLeftText, leftNote, leftSum, monthLeft, monthMark, plainText, reportLines, unpaidRent, type LeftLine, type StoredReport } from "./report-left-over-rules";

const minor = (major: number) => String(major * 100);
const line = (left: number, deducted: number, more: Partial<LeftLine> = {}): LeftLine => ({ expenseId: "e1", property: "永和中正路公寓", unit: "4F", name: "更換水龍頭", date: "2027-03-12", bill: false, utility: false,
  total: minor(left + deducted), deducted: minor(deducted), left: minor(left), ...more });
const fee = (left: number, deducted: number) => line(left, deducted, { expenseId: null, property: "", unit: null, name: "", date: null });
const bill = (left: number, deducted: number) => line(left, deducted, { expenseId: "b1", name: "台電帳單", date: "2027-03-05", bill: true, utility: true });
const said = (lines: LeftLine[], locale: "zh-TW" | "en" = "zh-TW", rent = 0) => {
  const note = leftNote(lines, "TWD", "2027-03", locale, BigInt(rent * 100));
  return note && [note.sum, ...note.lines.map(plainText), note.why, ...note.unpaid ? [note.unpaid] : []];
};
const one = "公司當月收到的房租不足以扣完。此筆不會自動扣在下個月，請與屋主另行處理。", several = "公司當月收到的房租不足以扣完。未扣的金額不會自動扣在下個月，請與屋主另行處理。";

test("AC2, AC3: the sum, then each cost with something left, then why once", () => {
  assert.deepEqual(said([line(1200, 1800)]), ["尚有 NT$1,200 未扣", "永和中正路公寓4F：更換水龍頭（3/12）NT$3,000，這份報表扣了 NT$1,800，尚有 NT$1,200 未扣。", one]);
  assert.deepEqual(said([fee(1000, 0), bill(1500, 0), line(0, 500, { expenseId: "covered" }), line(3000, 0)]), ["尚有 NT$5,500 未扣", "管理費 NT$1,000，這份報表扣了 NT$0，尚有 NT$1,000 未扣。",
    "永和中正路公寓4F：台電帳單（3/5）NT$1,500，這份報表扣了 NT$0，尚有 NT$1,500 未扣。", "永和中正路公寓4F：更換水龍頭（3/12）NT$3,000，這份報表扣了 NT$0，尚有 NT$3,000 未扣。",
    "公司當月收到的房租和水電費不足以扣完。未扣的金額不會自動扣在下個月，請與屋主另行處理。"]);
  assert.equal(said([line(0, 3000), bill(0, 100)]), null, "everything covered");
});

test("AC2: utilities are named only when a utility cost is what is left; a covered one doesn't count", () => {
  assert.equal(said([bill(0, 1500), line(200, 0)])?.at(-1), one);
  assert.equal(said([bill(200, 0)])?.at(-1), "當月收到的房租和水電費不足以扣完。此筆不會自動扣在下個月，請與屋主另行處理。");
  assert.equal(said([fee(200, 0), line(200, 0)])?.at(-1), several);
  assert.equal(said([fee(200, 0)])?.at(-1), one);
});

test("AC3, AC4: a cost without a description shows its category, and another year is named", () => {
  assert.equal(said([line(700, 1800, { name: "repair", unit: null, date: "2026-12-26" })])?.[1], "永和中正路公寓：維修（2026/12/26）NT$2,500，這份報表扣了 NT$1,800，尚有 NT$700 未扣。");
});

test("AC2 in English", () => {
  assert.deepEqual(said([fee(1000, 0), bill(1500, 0), line(1200, 1800, { property: "Home", unit: "1F", name: "New tap" })], "en"), ["NT$3,700 still open",
    "Of the NT$1,000 management fee, this report deducts NT$0. NT$1,000 is still open.", "永和中正路公寓 4F: of the NT$1,500 Taipower bill (Mar 5), this report deducts NT$0. NT$1,500 is still open.",
    "Home 1F: of NT$3,000 for New tap (Mar 12), this report deducts NT$1,800. NT$1,200 is still open.",
    "The rent and utilities the company received that month weren't enough. What is still open isn't deducted next month automatically. Please settle it with the owner."]);
});

test("AC8: the unpaid rent comes last, and only while something is left", () => {
  assert.equal(said([line(4200, 10800)], "zh-TW", 12000)?.at(-1), "尚有 NT$12,000 房租未繳。如果在 3 月內收到，請先記錄或確認款項，再產生報表，才能用來扣除。");
  assert.equal(said([line(4200, 10800)], "en", 12000)?.at(-1), "NT$12,000 of rent is unpaid. If it is received in March, please record or confirm it before you make the report, so it can cover these costs.");
  assert.equal(said([line(0, 15000)], "zh-TW", 12000), null);
  const lines = [["utility", 1000], ["rent", 12000], ["deposit", 24000], ["credit", -500]].map(([charge_type, amount]) => ({ charge_type: String(charge_type), amount_minor: BigInt(Number(amount) * 100), description: null }));
  assert.deepEqual([0, 5000, 12000, 30000].map(paid => Number(unpaidRent(lines, BigInt(paid * 100))) / 100), [12000, 7000, 0, 0], "a payment pays the rent first, and a deposit or electricity is no rent");
  const reduced = [["rent", 12000], ["credit", -2000]].map(([charge_type, amount]) => ({ charge_type: String(charge_type), amount_minor: BigInt(Number(amount) * 100), description: null }));
  assert.equal(unpaidRent(reduced, BigInt(0)), BigInt(1000000), "a credit makes the bill smaller");
});

const cost = (id: string, amount: number, applied: number) => ({ id, name: id, category: "repair", incurred_on: "2027-03-12", amount_minor: minor(amount), utility_run_id: null, applied: minor(applied) });
/** A report of March that deducted these costs from `rent`, with later corrections of them. */
function stored(rent: number, costs: Array<[id: string, amount: number, applied: number]>, right: Array<[id: string, amount: number, owner?: boolean]> = [], since: { deducted: number; waiting: number; short?: Array<[id: string, amount: number]> } = { deducted: 0, waiting: 0 }): StoredReport {
  return { id: "r1", month: "2027-03", ownerId: "o1", currency: "TWD", older: false, held: costs.map(([id]) => id),
    lines: [{ expenseId: null, assessed: "0", applied: "0" }, ...costs.map(([expenseId, amount, applied]) => ({ expenseId, assessed: minor(amount), applied: minor(applied) }))]
      .map(item => ({ property: "Home", unit: null, name: item.expenseId ?? "", date: item.expenseId && "2027-03-12", bill: false, utility: false, ...item })),
    report: right.length ? { month: { rent: minor(rent), utility: "0", fee: { assessed: "0", applied: "0" }, costs: costs.map(item => cost(...item)), carried: [] },
      right: right.map(([id, amount, owner = true]) => ({ amount: minor(amount), owner, cost: cost(id, amount, 0) })), deducted: minor(since.deducted), waiting: minor(since.waiting),
      short: (since.short ?? []).map(([id, amount]) => ({ id, amount: minor(amount) })) } : null };
}
const left = (report: StoredReport) => reportLines(report)?.filter(item => item.expenseId).map(item => [item.expenseId, Number(item.total) / 100, Number(item.deducted) / 100, Number(item.left) / 100]);
const line9 = (report: StoredReport, id = "a") => expenseLeft([report], id).map(found => plainText(expenseLeftText(found, "2027-03-12", "zh-TW")));

test("AC9: line 9 before a correction, and what is left after one", () => {
  assert.deepEqual(line9(stored(1800, [["a", 3000, 1800]])), ["3 月的報表扣了 NT$1,800，尚有 NT$1,200 未扣"]);
  assert.deepEqual(line9(stored(3000, [["a", 3000, 3000]])), []);
  assert.deepEqual(line9(stored(1800, [["a", 3000, 1800]], [["a", 2000]])), ["3 月的報表扣了 NT$1,800，尚有 NT$200 未扣"]);
  assert.deepEqual(line9(stored(1800, [["a", 3000, 1800]], [["a", 1500]], { deducted: 0, waiting: -300 })), [], "nothing left");
  // 600 for 6,000 with room for all of it: the next report took 1,000 of the 5,400.
  const later = stored(6000, [["a", 600, 600]], [["a", 6000]], { deducted: 1000, waiting: 0 });
  assert.deepEqual([left(later), line9(later)], [[["a", 6000, 600, 4400]], ["尚有 NT$4,400 未扣"]]);
  assert.deepEqual(line9(stored(6000, [["a", 600, 600]], [["a", 6000]], { deducted: 0, waiting: 5400 })), [], "a part that waits for the next open report isn't left over");
  assert.deepEqual(expenseLeft([stored(1800, [["a", 3000, 1800]])], "b"), [], "another expense");
});

test("AC9: what a later report couldn't take stays with the cost whose correction it was", () => {
  // Both 1,000 with room for more, both corrected to 1,500. The next report had 500: it took the correction of a, and nothing of b.
  const two = stored(9000, [["a", 1000, 1000], ["b", 1000, 1000]], [["a", 1500], ["b", 1500]], { deducted: 500, waiting: 0, short: [["b", 500]] });
  assert.deepEqual([left(two), line9(two), line9(two, "b")], [[["a", 1500, 1000, 0], ["b", 1500, 1000, 500]], [], ["3 月的報表扣了 NT$1,000，尚有 NT$500 未扣"]]);
  // b is put back to 1,000, and the 500 of a are tried again under the correction of b, once more without room.
  assert.deepEqual(left(stored(9000, [["a", 1000, 1000], ["b", 1000, 1000]], [["a", 1500], ["b", 1000]], { deducted: 0, waiting: 0, short: [["b", 500], ["b", 500], ["a", 500]] })), [["a", 1500, 1000, 500], ["b", 1000, 1000, 0]]);
  // A shortfall that a later correction settled counts no more.
  assert.deepEqual(left(stored(9000, [["a", 600, 600]], [["a", 600]], { deducted: 0, waiting: 0, short: [["a", 4400]] })), [["a", 600, 600, 0]]);
});

test("AC9: the year is named when the report is of another one than the expense", () => {
  const [found] = expenseLeft([stored(1800, [["a", 3000, 1800]])], "a");
  assert.equal(plainText(expenseLeftText(found, "2026-12-30", "zh-TW")), "2027 年 3 月的報表扣了 NT$1,800，尚有 NT$1,200 未扣");
  assert.equal(plainText(expenseLeftText(found, "2027-03-12", "en")), "The March report deducted NT$1,800. NT$1,200 is still open");
});

test("the lines add up to the sum in every state, also when the month has less room than before", () => {
  // 3,000 were deducted, corrected to 1,000, 2,000 given back; then the report was corrected with no rent at all.
  const reversed = stored(0, [["a", 3000, 0]], [["a", 1000]], { deducted: -2000, waiting: 0 });
  assert.deepEqual(left(reversed), [["a", 1000, 0, 3000]]);
  const gone = stored(0, [["a", 3000, 0]], [["a", 3000, false]], { deducted: -3000, waiting: 0 });
  assert.deepEqual(left(gone), [["a", 0, 0, 3000]]);
  assert.equal(monthMark(monthLeft([gone])[0], "zh-TW"), "尚有 NT$3,000 未扣");
  // The corrected cost is smaller, so the other one gets room.
  const shared = stored(1800, [["a", 1800, 1800], ["b", 900, 0]], [["a", 1000]]);
  assert.deepEqual(left(shared), [["a", 1000, 1800, 0], ["b", 900, 0, 100]]);
  assert.equal(leftSum(reportLines(shared)!), BigInt(10000));
});

test("AC11: an older report and amounts that can't be right are said, and never read as nothing left", () => {
  const older = { ...stored(0, [["a", 3000, 0]]), older: true, lines: [] }, wrong = stored(9999, [["a", 3000, 1800]], [["a", 2000]]);
  assert.deepEqual([older, wrong].map(report => monthMark(monthLeft([report])[0], "zh-TW")), ["這份報表是舊版，未保存扣款明細，因此無法顯示未扣的金額。", "目前無法顯示未扣的金額，請稍後再試一次。"]);
  assert.deepEqual([line9(older), line9(wrong)], [["這份報表是舊版，未保存扣款明細，因此無法顯示未扣的金額。"], ["目前無法顯示未扣的金額，請稍後再試一次。"]]);
  const included = (state: Parameters<typeof ExpenseIncluded>[0]["left"], reported: boolean) => renderToStaticMarkup(<ExpenseIncluded id="a" date="2027-03-12" left={state} reported={reported} locale="zh-TW" open>計入屋主報表</ExpenseIncluded>);
  assert.match(included("unreadable", true), /目前無法顯示未扣的金額，請稍後再試一次。/);
  assert.equal(included("unreadable", false), "計入屋主報表", "not on an issued report");
  assert.equal(included(null, true), "計入屋主報表", "somebody who doesn't read owner reports");
  assert.equal(included(new Map([["a", []]]), true), "計入屋主報表");
  assert.match(included(new Map([["a", expenseLeft([stored(1800, [["a", 3000, 1800]])], "a")]]), true), /<a href="\/m\/statements\/r1">3 月的報表<\/a>扣了 NT\$1,800/);
});

test("AC5: in the note a cost and the fee open their page, for those who may open it", () => {
  const note = leftNote([fee(100, 0), line(100, 0)], "TWD", "2027-03", "zh-TW")!;
  const all = renderToStaticMarkup(<LeftOverNote note={note} ownerId="o1" may={() => true} />), reader = renderToStaticMarkup(<LeftOverNote note={note} ownerId="o1" may={() => false} />);
  assert.match(all, /<a [^>]*href="\/m\/owners\/o1\/billing#management-fee"[^>]*>管理費<\/a> NT\$100/);
  assert.match(all, /<a [^>]*href="\/m\/expenses\/e1"[^>]*>更換水龍頭（3\/12）<\/a>NT\$100/);
  assert.ok(reader.includes("更換水龍頭（3/12）") && !reader.includes("href"));
});

const row = (ownerId: string, amount: string, currency = "TWD") => ({ statementId: ownerId, ownerId, currency, left: amount });
test("AC10, AC11: 月結 has one line under 「屋主報表都已完成」, and the month can still be closed", () => {
  assert.equal(closeLeftText([row("a", minor(3000)), row("b", "0")], "zh-TW"), "1 位屋主尚有 NT$3,000 未扣，請與屋主另行處理。不影響月結。");
  assert.equal(closeLeftText([row("a", minor(3000)), row("b", minor(5500))], "zh-TW"), "2 位屋主共有 NT$8,500 未扣，請與屋主另行處理。不影響月結。");
  assert.equal(closeLeftText([row("a", minor(3000))], "en"), "NT$3,000 is still open for 1 owner. Please settle it with them. You can still close the month.");
  assert.equal(closeLeftText([row("a", "0")], "zh-TW"), null);
  const unread = "目前無法顯示未扣的金額，請到屋主報表查看。不影響月結。";
  for (const state of ["unreadable" as const, [row("a", "older"), row("b", minor(1))], [row("a", "unreadable")]]) assert.equal(closeLeftText(state, "zh-TW"), unread);

  const done: CloseChecks = { bank: 0, statements: 0, changed: 0, expenses: 0, reports: 0, totals: [], closedAt: null };
  const page = (checks: Partial<CloseChecks>, state: Parameters<typeof closeLeftText>[0]) =>
    renderToStaticMarkup(<MonthCloseChecklist locale="zh-TW" month="2027-03" today="2027-04" checks={{ ...done, ...checks }} left={state} action={async () => {}} />);
  const html = page({}, [row("a", minor(3000))]), item = html.match(/<li data-check="statements".*?<\/li>/)?.[0] ?? "";
  assert.match(item, /data-passed="true"/);
  assert.match(item, /屋主報表都已完成.*1 位屋主尚有 NT\$3,000 未扣.*href="\/m\/statements\?month=2027-03">查看<\/a>/);
  assert.match(html, /3 月月結：所有項目皆已處理完。/);
  // Not by one attribute: the page is the same as without the line.
  assert.equal(html.replace(/<p data-testid="close-left-over">.*?<\/p>/, "").replace(/<a class="btn" href="\/m\/statements\?month=2027-03">查看<\/a>/, ""), page({}, []));
  assert.match(page({}, "unreadable"), /目前無法顯示未扣的金額，請到屋主報表查看。不影響月結。.*查看<\/a>/);
  assert.doesNotMatch(page({}, []), /未扣/);
  for (const open of [{ statements: 1 }, { changed: 1 }, { undelivered: 1 }, { statements: "off" as const }, { statements: "retry" as const }, { statements: null }])
    assert.doesNotMatch(page(open, [row("a", minor(3000))]), /未扣/, JSON.stringify(open));
  assert.match(page({ closedAt: "2027-04-03 10:00" }, [row("a", minor(3000))]), /1 位屋主尚有 NT\$3,000 未扣.*查看<\/a>/, "it stays after the close");
});
