import assert from "node:assert/strict";
import test from "node:test";
import { mgt202, monthList, moveOutLineText, moveOutNoticeText, recordMoveOutLabel } from "../i18n/lanes/brand-v3-mgt202";
import { billRunsTo, moveOutLines, moveOutProblem, moveOutRemovalLines, type MoveOutFacts } from "./move-out-date";

const base: MoveOutFacts = { version: "v", today: "2026-12-22", startDate: "2026-01-10", endDate: "2027-06-30", ended: false, day: null, planned: null, blocked: null, place: "room",
  monthly: true, fullBill: true, electricity: true, electricityTo: null, billable: true, covers: [], deadMonths: [], unpaid: 0, tenantTold: false, reminders: false, stopBills: false, autoEnds: true };
const text = (over: Partial<MoveOutFacts>, day: string) => moveOutLines({ ...base, ...over }, day).map(line => moveOutLineText(line, base));
const removal = (over: Partial<MoveOutFacts>) => moveOutRemovalLines({ ...base, ...over }).map(line => moveOutLineText(line, base));
const whole = (month: string, last: number, state: "unpaid" | "paid" | "written_off" | "void" = "paid") => ({ from: `${month}-01`, to: `${month}-${last}`, state });
const electricity = (month: string) => `${month} 月的電費不會列入這張帳單，目前也無法另外開立帳單。請自行與租客結清。`;
const gap = (from: string, to: string) => `${from} 至 ${to} 的租金不會另外開立帳單，請自行與租客結清。`;
const refund = "如需退還差額，請自行與租客結清，目前無法在租多啦記錄。";
const taken = "這個房間到 2027-06-30 為止仍算已出租，新租約的起租日須在這一天之後。";

test("MGT-202-AC3: a month without a bill runs up to the day; its electricity is named only when the tenant pays it", () => {
  const runs = "12 月的帳單會計算到 2026-12-15，之後不再開立帳單。";
  assert.deepEqual(text({}, "2026-12-15"), [runs, "12 月的電費不會列入這張帳單，目前也無法另外開立帳單。請自行與租客結清。", taken]);
  assert.deepEqual(text({ electricity: false }, "2026-12-15"), [runs, taken]);
  assert.deepEqual(text({ electricity: false, place: "unit" }, "2026-12-15").length, 2);
  assert.match(moveOutLineText({ key: "taken", until: "2027-06-30" }, { today: base.today, place: "unit" }), /^這個單位到 /);
  assert.equal(text({ electricity: false }, "2027-01-15")[0], "2027 年 1 月的帳單會計算到 2027-01-15，之後不再開立帳單。");
});

test("MGT-202-AC3: a billed month stays whole, never suggests voiding, and later bills are named", () => {
  const covers = [whole("2026-12", 31), whole("2027-01", 31, "unpaid"), whole("2027-02", 28, "void"), whole("2027-03", 31, "written_off")];
  const kept = "12 月的帳單已以整月開立，不會更動。之後不再開立帳單。";
  assert.deepEqual(text({ covers, unpaid: 1 }, "2026-12-15"), [kept, electricity("12"), refund, "2027 年 1 月的帳單也已開立，不會自動取消。",
    "租客還有 1 張帳單未繳。租約結束後，租客無法在租多啦回報繳款，請自行聯絡租客。", taken]);
  assert.deepEqual(text({ covers: [covers[0]] }, "2026-12-31"), [kept, electricity("12"), taken], "the last day leaves no difference");
  // Its electricity goes on the next bill, unless a bill has it already.
  for (const over of [{ electricity: false }, { electricityTo: "2026-12-31" }]) assert.deepEqual(text({ covers: [covers[0]], ...over }, "2026-12-15"), [kept, refund, taken]);
  assert.equal(text({ covers: [covers[0]], electricityTo: "2026-12-04" }, "2026-12-15")[1], electricity("12"));
  // The month the tenant moved in was billed from that day on: never called a whole month.
  assert.deepEqual(text({ covers: [{ from: "2026-01-10", to: "2026-01-31", state: "paid" }], electricity: false, today: "2026-01-20" }, "2026-01-15"), [refund, taken]);
  assert.equal(text({ covers, stopBills: true }, "2026-12-15")[3], "2027 年 1 月的帳單也已開立，不會自動取消。搬離日過後，可到「繳款」對這幾張帳單選「不再收這筆」。");
  assert.equal(text({ covers: [covers[0], whole("2027-01", 31)], stopBills: true }, "2026-12-15")[3], "2027 年 1 月的帳單也已開立，不會自動取消。", "nothing left to stop collecting");
  assert.equal(text({ covers: [whole("2026-10", 31), whole("2026-11", 30), whole("2026-12", 31), whole("2027-01", 31)] }, "2026-10-15")[3], "11、12 月、2027 年 1 月的帳單也已開立，不會自動取消。");
  assert.equal(text({ unpaid: 2, reminders: true, electricity: false }, "2026-12-15")[1],
    "租客還有 2 張帳單未繳。租約結束後，租客無法在租多啦回報繳款，請自行聯絡租客。搬離日過後，系統不會再自動提醒。");
  assert.doesNotMatch(text({ covers, unpaid: 1 }, "2026-12-15").join(), /作廢/);
});

test("MGT-202-AC4: the days a bill of an earlier day left out are named; a month that can't be billed never promises a bill", () => {
  const part = { from: "2026-12-01", to: "2026-12-10", state: "paid" } as const, day = "2026-12-10", stays = "12 月的帳單已依原本的搬離日計算，不會更動。";
  assert.deepEqual(text({ covers: [part], day }, "2026-12-20"), [stays, electricity("12"), gap("2026-12-11", "2026-12-20"), taken]);
  assert.deepEqual(text({ covers: [part], day }, "2026-12-05"), [stays, electricity("12"), refund, taken]);
  assert.deepEqual(text({ covers: [part], day, electricity: false }, "2027-01-05"), [stays, gap("2026-12-11", "2026-12-31"), "2027 年 1 月的帳單會計算到 2027-01-05，之後不再開立帳單。", taken]);
  assert.deepEqual(removal({ covers: [part], day, tenantTold: true }), [stays, gap("2026-12-11", "2026-12-31"), "儲存後，已加入的租客會在租多啦收到通知。"]);
  assert.deepEqual(removal({ covers: [whole("2026-12", 31)], day }), []);
  for (const over of [{ covers: [whole("2026-12", 31, "void")] }, { covers: [whole("2026-12", 31, "written_off")] }, { deadMonths: ["2026-12"] }, { billable: false }, { fullBill: false }]) {
    // Rent-only billing has its own electricity bills.
    assert.deepEqual(text(over, "2026-12-15"), [gap("2026-12-01", "2026-12-15"), ...("fullBill" in over ? [] : [electricity("12")]), taken]);
    assert.equal(billRunsTo({ ...base, ...over }, "2026-12-15"), false);
  }
  assert.equal(text({ fullBill: false }, "2026-01-20")[0], gap("2026-01-10", "2026-01-20"));
  assert.deepEqual(text({ monthly: false }, "2026-12-15"), [taken], "no sentence about months for a quarterly lease");
  assert.equal(billRunsTo(base, "2026-12-15"), true);
});

test("MGT-202-AC4: months voided, written off or stopped after the first day are named when the lease runs on, and count as no bill", () => {
  const day = "2026-10-15", part = { from: "2026-10-01", to: day, state: "paid" } as const, stays = "10 月的帳單已依原本的搬離日計算，不會更動。";
  const over = { day, electricity: false, covers: [part, whole("2026-11", 30, "written_off"), whole("2026-12", 31, "void")], deadMonths: ["2027-01"] };
  assert.deepEqual(removal(over), [stays, gap("2026-10-16", "2027-01-31")]);
  assert.deepEqual(text(over, "2026-12-20"), [stays, gap("2026-10-16", "2026-12-20"), taken]);
  assert.deepEqual(text(over, "2027-02-10"), [stays, gap("2026-10-16", "2027-01-31"), "2027 年 2 月的帳單會計算到 2027-02-10，之後不再開立帳單。", taken]);
  // An earlier day adds none of them, and neither does the first record.
  assert.deepEqual(text(over, "2026-10-05"), [stays, refund, taken]);
  assert.deepEqual(text({ ...over, day: null, covers: over.covers.slice(1) }, "2027-02-10").length, 2);
  // The month of the old day itself was written off: from its first day, or the start of the lease.
  assert.deepEqual(removal({ day, covers: [whole("2026-10", 31, "written_off")] }), [gap("2026-10-01", "2026-10-31")]);
  assert.deepEqual(removal({ day: "2026-01-20", covers: [whole("2026-01", 31, "void")] }), [gap("2026-01-10", "2026-01-31")]);
  // Two rent lines of one month: the one that stands counts.
  assert.deepEqual(removal({ day, covers: [whole("2026-10", 31, "void"), whole("2026-10", 31)] }), []);
});

test("MGT-202-AC4b/5/6: when the lease ends, until when it is taken, and who is told", () => {
  const ends = "儲存後，租約會在隔天結束。之後仍可更正日期，但不能移除。", past = { endDate: "2026-12-01", electricity: false };
  assert.deepEqual(text(past, "2026-12-20").slice(1), [ends]);
  assert.deepEqual(text(past, "2026-12-23").slice(1), []);
  assert.deepEqual(text({ ...past, autoEnds: false }, "2026-12-20").slice(1), []);
  assert.deepEqual(text({ ...past, ended: true, day: "2026-12-10" }, "2026-12-20").slice(1), []);
  assert.deepEqual(text({ electricity: false }, "2027-06-30").slice(1), []);
  assert.deepEqual(text({ electricity: false, tenantTold: true }, "2027-06-30").slice(1), ["儲存後，已加入的租客會在租多啦收到通知。"]);
});

test("MGT-202-AC2/7: any real day from the start on; today at the latest once the lease has ended", () => {
  assert.deepEqual(["2026-01-10", "2026-01-09", "2028-12-22", "2028-12-23", "2026-02-30", "", "0000-01-01"].map(day => moveOutProblem(base, day)), [null, "beforeStart", null, "invalid", "invalid", "invalid", "invalid"]);
  const ended = { ...base, ended: true, day: "2026-12-01" };
  assert.deepEqual(["2026-12-22", "2026-12-23"].map(day => moveOutProblem(ended, day)), [null, "invalid"]);
});

test("MGT-202: the notice texts in both languages, with names holding $& kept as typed", () => {
  const notice = { company: "安居$&", place: "松江路 5F", day: "2026-12-15", runs: true };
  assert.deepEqual(moveOutNoticeText(notice, "zh-TW"), { title: "搬離日：2026-12-15", line: "安居$&已登記你在松江路 5F的搬離日，最後一期租金會計算到這一天。如日期有誤，請聯絡安居$&。" });
  assert.deepEqual(moveOutNoticeText({ ...notice, runs: false }, "en"), { title: "Move-out date: 2026-12-15", line: "安居$& recorded your move-out date for 松江路 5F. If the date is wrong, please contact 安居$&." });
  assert.deepEqual(moveOutNoticeText({ ...notice, day: null }, "zh-TW"), { title: "搬離日已取消", line: "安居$&已取消你在松江路 5F的搬離日，租約照常進行。如有疑問，請聯絡安居$&。" });
  assert.equal(moveOutNoticeText({ ...notice, day: null }, "en").title, "Move-out date removed");
  assert.deepEqual([monthList(["2026-11", "2026-12", "2027-01"], "2027"), recordMoveOutLabel("en"), mgt202.record], ["2026 年 11、12 月、1", "Record move-out date", "登記搬離日"]);
});
