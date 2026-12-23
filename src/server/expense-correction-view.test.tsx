// MGT-198-AC8: what the staff read, with the examples of the story, and the form's two steps. Amounts in whole dollars here.
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CorrectForm, SettleCorrection } from "../components/v3/m/expenses/correct-form";
import { expenseCorrectStaffCopy } from "../i18n/lanes/brand-v3-expense-correct-staff";
import { calculatedText, correctionText, leftOverText, olderText, tooMuchText } from "./expense-correction-view";
import type { CorrectedReport, CorrectionOverview } from "./statement-corrections";

const minor = (major: number) => String(major * 100);
type Step = Partial<CorrectionOverview["steps"][number]>;
type Difference = Partial<CorrectionOverview["differences"][number]> & { major?: number };
const overview = (steps: Step[], differences: Difference[] = [{}], reported = ["2026-12"]): CorrectionOverview => ({ reported, older: [],
  steps: steps.map((step, n) => ({ id: `s${n}`, on: "2027-01-08", by: "Colleague", was: minor(60000), wasOwner: true, now: minor(6000), nowOwner: true, reason: "typed wrong", ...step })),
  differences: differences.map(({ major = -54000, ...d }, n) => ({ id: `d${n}`, correctionId: `s${steps.length - 1}`, on: "2027-01-08", month: "2026-12", ownerId: "o", owner: "Owner", amount: minor(major), follows: false, held: null, next: "2027-01", settled: null, ...d })) });
const expense = (major = 60000, more: { owner?: boolean; bill?: boolean } = {}) => ({ amount: minor(major), owner: true, bill: false, currency: "TWD", ...more });
const text = (o: CorrectionOverview, e = expense(), locale: "zh-TW" | "en" = "zh-TW") => correctionText(e, o, locale);

test("the expense's page: the hint, the latest correction with its report, the list in short, and the history", () => {
  const said = text(overview([{}]));
  assert.equal(said.reported, "此筆支出已列入 12 月的屋主報表。金額或負擔的人有誤時，請按「更正」，不會改動那份報表。");
  assert.deepEqual([said.line, said.short, said.history], ["已更正為 NT$6,000（2027/1/8），這次更正列在 1 月的屋主報表。", "已更正為 NT$6,000", ["2027/1/8 由Colleague更正：NT$60,000 改為 NT$6,000。原因：typed wrong"]]);
  assert.deepEqual([said.settle, said.tell, said.settled], [[], [], []]);
  // Two corrections: only the latest amount, every step in the history. The report that holds it counts, not a later one.
  const twice = text(overview([{}, { was: minor(6000), now: minor(7000) }], [{ correctionId: "s0", held: "2027-01", next: "2027-02" }, { major: 1000, next: "2027-02" }]));
  assert.deepEqual([twice.line, twice.history.length], ["已更正為 NT$7,000（2027/1/8），這次更正列在 2 月的屋主報表。", 2]);
  // Several owners: every month, once. One of them has no next report.
  assert.equal(text(overview([{}], [{ next: "2027-02" }, { next: "2027-01" }, { next: "2027-01" }, { next: null }])).line, "已更正為 NT$6,000（2027/1/8），這次更正列在 1 月和 2 月的屋主報表。");
  assert.equal(text(overview([{}], [{ next: null }])).line, "已更正為 NT$6,000（2027/1/8），這次更正沒有列在屋主報表。");
  assert.deepEqual(correctionText(expense(), overview([], [], []), "zh-TW"), { reported: null, older: null, line: null, short: null, history: [], settle: [], tell: [], settled: [] });
  assert.equal(text(overview([{}]), expense(), "en").line, "Corrected to NT$6,000 on Jan 8, 2027. This correction goes on the owner's January report.");
});

test("who pays: an ordinary expense, a Taipower bill both ways, and both at once", () => {
  const moved = { was: minor(3000), now: minor(3000), nowOwner: false };
  assert.deepEqual([text(overview([moved]), expense(3000)).short, text(overview([moved]), expense(3000)).history], ["已改由管理公司負擔", ["2027/1/8 由Colleague更正：費用負擔由屋主改為管理公司。原因：typed wrong"]]);
  const both = text(overview([{ was: minor(3000), wasOwner: false, now: minor(2000) }]), expense(3000, { owner: false }));
  assert.deepEqual([both.line, both.history.length], ["已更正為 NT$2,000（2027/1/8），已改由屋主負擔（2027/1/8），這次更正列在 1 月的屋主報表。", 2]);
  const bill = text(overview([{ was: minor(6000), now: "0", nowOwner: false }]), expense(6000, { bill: true }));
  assert.deepEqual([bill.short, bill.history], ["已改由屋主繳", ["2027/1/8 由Colleague更正：台電帳單改由屋主繳。原因：typed wrong"]]);
  assert.equal(text(overview([{ was: minor(6000), now: "0", nowOwner: false }]), expense(6000, { bill: true }), "en").line, "Now paid by the owner, since Jan 8, 2027. This correction goes on the owner's January report.");
  assert.equal(text(overview([{ was: minor(6000), wasOwner: false, now: minor(6000) }]), expense(6000, { bill: true, owner: false })).short, "已改由公司繳");
});

test("AC8i and AC8k: one direction and one amount for each owner, what was settled, and a give-back after a new version", () => {
  const back = text(overview([{}], [{ next: null }]));
  assert.deepEqual(back.settle, [{ text: "Owner之後沒有報表，這次更正不會出現在任何報表上。請自行退還屋主 NT$54,000，並告知原因。", button: "記錄已退還", ask: "已退還Owner NT$54,000？", amount: minor(-54000), ids: ["d0"] }]);
  const two = text(overview([{}, {}], [{ next: null, correctionId: "s0" }, { next: null, major: 56000 }]));
  assert.deepEqual(two.settle.map(s => [s.button, s.amount, s.ids]), [["記錄已收取", minor(2000), ["d0", "d1"]]]);
  assert.deepEqual(text(overview([{}], [{ next: null, major: 0 }])).tell, ["Owner之後沒有報表，這次更正不會出現在任何報表上。沒有需要退還或收取的金額，請將正確金額告知屋主。"]);
  const settled = { request: "r", amount: minor(-54000), on: "2027-01-09", by: "Colleague", note: "transferred" }, done = text(overview([{}], [{ next: "2027-02", settled }]));
  assert.deepEqual([done.settle, done.settled, done.line], [[], ["已退還 NT$54,000。2027/1/9，由Colleague記錄。transferred"], "已更正為 NT$6,000（2027/1/8），這次更正沒有列在屋主報表。"]);
  assert.equal(text(overview([{}], [{ major: 0 }, { major: -3000, follows: true, on: "2027-02-01" }])).history[1], "2027/2/1 12 月的報表更正後多扣 NT$3,000，已列為加回。");
});

const report = (more: Partial<Record<"deducted" | "waiting" | "target" | "difference", number>> & Partial<Omit<CorrectedReport, "deducted" | "waiting" | "target" | "difference">> = {}): CorrectedReport => {
  const { deducted = 60000, waiting = 0, target = 6000, difference = -54000, ...rest } = more;
  return { reportId: "r", versionId: null, ownerContactId: "o", owner: "Owner", month: "2026-12", next: "2027-01", freed: [], several: false, costs: [],
    deducted: minor(deducted), waiting: minor(waiting), target: minor(target), difference: minor(difference), ...rest };
};
const calculated = (reports: CorrectedReport[], locale: "zh-TW" | "en" = "zh-TW") =>
  calculatedText({ state: "ready", token: "t", reports, currency: "TWD", amount: minor(6000), was: { amount: minor(60000), owner: true } }, "e", locale).reports.map(r => [r.owner, r.rows.map(row => row[1]), r.notes]);

test("AC8g: 屋主報表會怎麼變, for the pictures of group 6", () => {
  assert.deepEqual(calculated([report()]), [[null, ["NT$60,000", "NT$6,000", "加回 NT$54,000"], ["這次更正不會改動 12 月的報表。差額會列在 1 月的報表，並寫出原本和正確的金額。"]]]);
  assert.deepEqual(calculated([report({ deducted: 4000, target: 4000, difference: 0, costs: [{ id: "e", name: "Bill", amount: minor(6000), deducted: minor(4000), open: minor(2000) }] })])[0].slice(1),
    [["NT$4,000", "NT$4,000", "不變"], ["12 月的報表共扣了 NT$4,000 的支出，沒有多扣，所以不會加回。", "更正後，「Bill」尚有 NT$2,000 未扣，不會自動扣在下個月。請與屋主另行處理。"]]);
  const low = calculated([report({ deducted: 600, difference: 5400 })])[0];
  assert.deepEqual([(low[1] as string[])[2], (low[2] as string[])[1]], ["再扣 NT$5,400", "最多扣到公司當月收到的房租（扣除管理費後）和水電費，不足的部分會留在報表頁提醒你。"]);
  assert.deepEqual(calculated([report({ deducted: 10000, target: 8000, difference: -2000, several: true, freed: [{ id: "h", name: "Heater", amount: minor(3000) }] })])[0][2],
    ["金額是那份報表所有支出的合計，包含之前的更正。", "更正後空出的金額，先用來扣 12 月尚未扣完的「Heater」NT$3,000。", "這次更正不會改動 12 月的報表。差額會列在 1 月的報表，並寫出原本和正確的金額。"]);
  const last = calculated([report({ next: null })])[0];
  assert.deepEqual([(last[1] as string[])[2], last[2]], ["退還屋主 NT$54,000", ["Owner之後沒有報表，這次更正不會出現在任何報表上。請自行退還屋主 NT$54,000，並告知原因。"]]);
  // A line that waits already is part of what the next report does.
  assert.equal((calculated([report({ deducted: 6000, waiting: 3000, target: 5000, difference: -4000 })])[0][1] as string[])[2], "加回 NT$1,000");
  // Co-owners: each report under its owner, with its own month.
  const shared = calculated([report(), report({ owner: "Second", next: "2027-02" })]);
  assert.deepEqual(shared.map(r => r[0]), ["Owner", "Second"]);
  assert.match(String(shared[1][2]), /2 月的報表/);
  assert.match(String(calculated([report()], "en")[0][2]), /The difference goes on the January report/);
});

test("the form: what is recorded now, both choices, nothing chosen for the staff; a bill that was never entered says no amount", () => {
  const copy = expenseCorrectStaffCopy("zh-TW"), choices = [{ value: "owner" as const, label: "屋主" }, { value: "manager" as const, label: "管理公司" }];
  const shown = (more: object) => renderToStaticMarkup(<CorrectForm copy={copy} calculate="試算" edit="修改" now="目前記錄為 NT$60,000。" initial={{ amount: "60000", billTo: "owner" }} choices={choices} expenseId="e" bill={false} action={async state => state} {...more} />);
  const form = shown({});
  assert.match(form, /目前記錄為 NT\$60,000。/);
  assert.match(form, /物件或日期填錯時/);
  assert.match(form, /只有公司的人看得到。/);
  assert.match(form, /value="owner"[^>]*checked|checked[^>]*value="owner"/);
  assert.ok(!form.includes("確認更正"), "nothing can be confirmed before 試算");
  const bill = shown({ now: null, runId: "run", bill: true, initial: { amount: "", billTo: "manager" } });
  assert.ok(!bill.includes("目前記錄為") && !bill.includes("物件或日期填錯時") && bill.includes("台電帳單由誰繳？"));
  const settle = renderToStaticMarkup(<SettleCorrection copy={copy} cancel="取消" button="記錄已退還" ask="已退還Owner NT$54,000？" amount="-5400000" ids={["a", "b"]} expenseId="e" today="2027-01-09" action={async state => state} />);
  assert.match(settle, /租多啦只做記錄，不會轉帳。/);
  assert.match(settle, /name="ids" value="a,b"/);
});

test("AC8k: what staff read before a corrected report that deducts too much", () => {
  const found = { owner: "Owner", next: "2027-02", currency: "TWD", amount: minor(-3000), expenses: ["Heater"] };
  assert.equal(tooMuchText(found, "zh-TW"), "這份更正後的報表會多扣 NT$3,000，因為「Heater」先前已更正。多扣的金額會加回 2 月的報表。");
  assert.equal(tooMuchText({ ...found, next: null, expenses: ["Heater", "repair"] }, "zh-TW"), "這份更正後的報表會多扣 NT$3,000，因為「Heater」、「維修」先前已更正。Owner之後沒有報表，請自行退還屋主 NT$3,000，並告知原因。");
  assert.equal(tooMuchText(found, "en"), 'This corrected report deducts NT$3,000 too much, because "Heater" was corrected before. The amount is added back on the February report.');
});

test("AC8n, AC5: an older report, and what the report that is about to be issued can't deduct", () => {
  assert.equal(text({ ...overview([]), older: ["2026-12"] }).older, "12 月的報表是舊版，未保存扣款明細，因此無法在此更正。請與屋主另行處理。");
  assert.equal(olderText(["2026-12"], "en"), "The December report is an older version without its deductions, so this can't be corrected here. Please settle it with the owner directly.");
  const bill = { property: "Home", unit: "1F", name: "台電帳單", bill: true, assessed: minor(6000), applied: minor(4000), open: minor(2000) }, why = "當月收到的房租和水電費不足以扣完。此筆不會自動扣在下個月，請與屋主另行處理。";
  assert.deepEqual(leftOverText([bill, { ...bill, unit: null, name: "repair", bill: false }], "TWD", "zh-TW"),
    [`Home1F：台電帳單 NT$6,000，這份報表扣了 NT$4,000，尚有 NT$2,000 未扣。${why}`, `Home：維修 NT$6,000，報表扣了 NT$4,000，尚有 NT$2,000 未扣。${why}`]);
  assert.match(leftOverText([bill], "TWD", "en")[0], /^Home 1F: of the NT\$6,000 Taipower bill, this report deducts NT\$4,000. NT\$2,000 is still open. That month's rent/);
});
