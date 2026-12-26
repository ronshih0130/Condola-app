import assert from "node:assert/strict";
import test from "node:test";
import { mgt202, monthList, moveOutElectricityWords, moveOutLineText, moveOutNoticeText, recordMoveOutLabel } from "../i18n/lanes/brand-v3-mgt202";
import { billRunsTo, moveOutLines, moveOutProblem, moveOutRemovalLines, type MoveOutFacts } from "./move-out-date";

const base: MoveOutFacts = { version: "v", today: "2026-12-22", startDate: "2026-01-10", endDate: "2027-06-30", ended: false, day: null, planned: null, tenantNotice: false, blocked: null,
  monthly: true, fullBill: true, electricity: true, electricityTo: null, billable: true, dueDay: 5, covers: [], deadMonths: [], unpaid: 0, tenantTold: false, reminders: false, stopBills: false, autoEnds: true, nextLease: false };
const text = (over: Partial<MoveOutFacts>, day: string) => moveOutLines({ ...base, ...over }, day).map(line => moveOutLineText(line, base));
const removal = (over: Partial<MoveOutFacts>) => moveOutRemovalLines({ ...base, ...over }).map(line => moveOutLineText(line, base));
const whole = (month: string, last: number, state: "unpaid" | "paid" | "written_off" | "void" = "paid") => ({ from: `${month}-01`, to: `${month}-${last}`, state });
const electricity = (month: string) => `${month} 月的電費不會列入這張帳單，目前也無法另外開立帳單。請自行與租客結清。`;
const noBill = (months: string) => `${months} 月的電費目前無法在租多啦開立帳單，請直接與租客結清。`;
const skipped = (months: string) => `${months} 月尚未開立帳單，儲存後可在帳單預覽中產生。`;
const gap = (from: string, to: string) => `${from} 至 ${to} 的租金不會另外開立帳單，請自行與租客結清。`;
const refund = "如需退還差額，請自行與租客結清，目前無法在租多啦記錄。";
const free = (from: string) => `新租約最早可從 ${from} 起租。`; // Spec-Change: MGT-202-AC5b — in place of the sentence that the room stays taken up to the end date.

test("MGT-202-AC3: a month without a bill runs up to the day; its electricity is named only when the tenant pays it", () => {
  const runs = "12 月的帳單會計算到 2026-12-15，之後不再開立帳單。";
  assert.deepEqual(text({}, "2026-12-15"), [runs, "12 月的電費不會列入這張帳單，目前也無法另外開立帳單。請自行與租客結清。", free("2026-12-16")]);
  assert.deepEqual(text({ electricity: false }, "2026-12-15"), [runs, free("2026-12-16")]);
  assert.deepEqual(text({ electricity: false, nextLease: true }, "2026-12-15"), [runs], "the next lease has its own start");
  assert.equal(text({ electricity: false }, "2027-01-15")[0], "2027 年 1 月的帳單會計算到 2027-01-15，之後不再開立帳單。");
});

test("MGT-202-AC3: a billed month stays whole, never suggests voiding, and later bills are named", () => {
  const covers = [whole("2026-12", 31), whole("2027-01", 31, "unpaid"), whole("2027-02", 28, "void"), whole("2027-03", 31, "written_off")];
  const kept = "12 月的帳單已以整月開立，不會更動。之後不再開立帳單。";
  assert.deepEqual(text({ covers, unpaid: 1 }, "2026-12-15"), [kept, electricity("11、12"), refund, "2027 年 1 月的帳單也已開立，不會自動取消。",
    "租客還有 1 張帳單未繳。租約結束後，已加入的租客仍可在租多啦回報繳款。", free("2026-12-16")]);
  assert.deepEqual(text({ covers: [covers[0]] }, "2026-12-31"), [kept, electricity("11、12"), free("2027-01-01")], "the last day leaves no difference");
  // Its electricity goes on the next bill, unless a bill has it already.
  for (const over of [{ electricity: false }, { electricityTo: "2026-12-31" }]) assert.deepEqual(text({ covers: [covers[0]], ...over }, "2026-12-15"), [kept, refund, free("2026-12-16")]);
  assert.equal(text({ covers: [covers[0]], electricityTo: "2026-12-04" }, "2026-12-15")[1], electricity("12"));
  // The month the tenant moved in was billed from that day on: never called a whole month.
  assert.deepEqual(text({ covers: [{ from: "2026-01-10", to: "2026-01-31", state: "paid" }], electricity: false, today: "2026-01-20" }, "2026-01-15"), ["1 月的帳單已開立，不會更動。之後不再開立帳單。", refund, free("2026-01-16")]);
  assert.equal(text({ covers, stopBills: true }, "2026-12-15")[3], "2027 年 1 月的帳單也已開立，不會自動取消。搬離日過後，可到「繳款」對這幾張帳單選「不再收這筆」。");
  assert.equal(text({ covers: [covers[0], whole("2027-01", 31)], stopBills: true }, "2026-12-15")[3], "2027 年 1 月的帳單也已開立，不會自動取消。", "nothing left to stop collecting");
  assert.equal(text({ covers: [whole("2026-10", 31), whole("2026-11", 30), whole("2026-12", 31), whole("2027-01", 31)] }, "2026-10-15")[3], "11、12 月、2027 年 1 月的帳單也已開立，不會自動取消。");
  assert.equal(text({ unpaid: 2, reminders: true, electricity: false }, "2026-12-15")[1],
    "租客還有 2 張帳單未繳。租約結束後，已加入的租客仍可在租多啦回報繳款。搬離日過後，系統不會再自動提醒，請自行提醒租客。");
  assert.doesNotMatch(text({ covers, unpaid: 1 }, "2026-12-15").join(), /作廢/);
});

test("MGT-202-AC4: the days a bill of an earlier day left out are named; a month that can't be billed never promises a bill", () => {
  const part = { from: "2026-12-01", to: "2026-12-10", state: "paid" } as const, day = "2026-12-10", stays = "12 月的帳單已依原本的搬離日計算，不會更動。";
  assert.deepEqual(text({ covers: [part], day }, "2026-12-20"), [stays, electricity("11、12"), gap("2026-12-11", "2026-12-20"), free("2026-12-21")]);
  assert.deepEqual(text({ covers: [part], day }, "2026-12-05"), [stays, electricity("11、12"), refund, free("2026-12-06")]);
  assert.deepEqual(text({ covers: [part], day, electricity: false }, "2027-01-05"), [stays, gap("2026-12-11", "2026-12-31"), "2027 年 1 月的帳單會計算到 2027-01-05，之後不再開立帳單。", free("2027-01-06")]);
  assert.deepEqual(removal({ covers: [part], day, tenantTold: true }), [stays, gap("2026-12-11", "2026-12-31"), "儲存後，已加入的租客會在租多啦收到通知。"]);
  assert.deepEqual(removal({ covers: [whole("2026-12", 31)], day }), []);
  for (const over of [{ covers: [whole("2026-12", 31, "void")] }, { covers: [whole("2026-12", 31, "written_off")] }, { deadMonths: ["2026-12"] }, { billable: false }, { fullBill: false }]) {
    // Rent-only billing has its own electricity bills.
    assert.deepEqual(text(over, "2026-12-15"), [gap("2026-12-01", "2026-12-15"), ...("fullBill" in over ? [] : [noBill("11、12")]), free("2026-12-16")]);
    assert.equal(billRunsTo({ ...base, ...over }, "2026-12-15"), false);
  }
  assert.equal(text({ fullBill: false }, "2026-01-20")[0], gap("2026-01-10", "2026-01-20"));
  assert.deepEqual(text({ monthly: false }, "2026-12-15"), ["此租約並非按月繳租，請確認搬離日前後的帳單是否正確。", free("2026-12-16")], "no sentence about months for a quarterly lease");
  assert.equal(billRunsTo(base, "2026-12-15"), true);
});

test("MGT-202-AC4: months voided, written off or stopped after the first day are named when the lease runs on, and count as no bill", () => {
  const day = "2026-10-15", part = { from: "2026-10-01", to: day, state: "paid" } as const, stays = "10 月的帳單已依原本的搬離日計算，不會更動。";
  const over = { day, electricity: false, covers: [part, whole("2026-11", 30, "written_off"), whole("2026-12", 31, "void")], deadMonths: ["2027-01"] };
  assert.deepEqual(removal(over), [stays, gap("2026-10-16", "2027-01-31")]);
  assert.deepEqual(text(over, "2026-12-20"), [stays, gap("2026-10-16", "2026-12-20"), free("2026-12-21")]);
  assert.deepEqual(text(over, "2027-02-10"), [stays, gap("2026-10-16", "2027-01-31"), "2027 年 2 月的帳單會計算到 2027-02-10，之後不再開立帳單。", free("2027-02-11")]);
  // An earlier day adds none of them, and neither does the first record.
  assert.deepEqual(text(over, "2026-10-05"), [stays, refund, free("2026-10-06")]);
  assert.deepEqual(text({ ...over, day: null, covers: over.covers.slice(1) }, "2027-02-10").length, 2);
  // The month of the old day itself was written off: from its first day, or the start of the lease.
  assert.deepEqual(removal({ day, covers: [whole("2026-10", 31, "written_off")] }), [gap("2026-10-01", "2026-10-31"), skipped("11、12")]);
  assert.deepEqual(removal({ day: "2026-01-20", covers: [whole("2026-01", 31, "void")] }), [gap("2026-01-10", "2026-01-31"), skipped("2、3、4、5、6、7、8、9、10、11、12")]);
  // Two rent lines of one month: the one that stands counts.
  assert.deepEqual(removal({ day, covers: [whole("2026-10", 31, "void"), whole("2026-10", 31)] }), [skipped("11、12")]);
});

test("MGT-202-AC3/4: months the first day kept from being billed are named once they can be billed again", () => {
  const day = "2026-10-15", over = { day, electricity: false };
  assert.deepEqual(removal(over), [skipped("10、11、12")]);
  assert.deepEqual(text(over, "2027-01-10"), [skipped("10、11、12"), "2027 年 1 月的帳單會計算到 2027-01-10，之後不再開立帳單。", free("2027-01-11")]);
  assert.deepEqual(text(over, "2026-11-10")[0], skipped("10"));
  // Nothing was skipped: the first record, an earlier day, and the month that is running.
  for (const lines of [text({ electricity: false }, "2027-01-10"), text(over, "2026-10-05"), removal({ ...over, day: "2026-12-10" })]) assert.ok(!lines.some(line => /尚未開立/.test(line)));
  assert.deepEqual(removal({ ...over, covers: [whole("2026-10", 31), whole("2026-11", 30, "void")] }), [gap("2026-11-01", "2026-11-30"), skipped("12")]);
  assert.deepEqual(removal({ ...over, billable: false }), []);
});

test("MGT-202-AC3: every month whose electricity no later bill takes is named", () => {
  const billed = [whole("2026-10", 31), whole("2026-11", 30), whole("2026-12", 31)], line = (over: Partial<MoveOutFacts>, day = "2026-12-15") => text(over, day).find(item => /電費/.test(item));
  assert.equal(line({ covers: billed, electricityTo: "2026-09-30" }), electricity("10、11、12"));
  assert.equal(line({ covers: billed }), electricity("10、11、12"));
  assert.equal(line({ covers: billed, electricityTo: "2026-11-30" }), electricity("12"));
  // December's own bill is still to come and takes everything before it.
  assert.equal(line({ covers: billed.slice(0, 2), electricityTo: "2026-09-30" }), electricity("12"));
  // November's bill is still to come; December has none for good.
  assert.equal(line({ covers: billed.slice(0, 1), deadMonths: ["2026-12"], electricityTo: "2026-09-30" }), noBill("11、12"));
  assert.equal(line({ startDate: "2026-12-05", covers: [{ from: "2026-12-05", to: "2026-12-31", state: "paid" }] }), electricity("12"), "not before the lease");
});

test("MGT-170-AC8: with 退租結算 on, electricity that no bill takes is taken there; every other sentence stays", () => {
  assert.deepEqual(moveOutElectricityWords("zh-TW"), { bill: "{month} 月的電費不會列入這張帳單，請在退租結算處理。", noBill: "{month} 月的電費請在退租結算處理。" });
  assert.deepEqual(moveOutElectricityWords("en"), { bill: "Electricity used in {month} won't be on this bill. Please add it to the move-out settlement.",
    noBill: "Please handle electricity used in {month} in the move-out settlement." });
  const seen = new Set<boolean>();
  const billed = [whole("2026-10", 31), whole("2026-11", 30), whole("2026-12", 31)];
  for (const over of [{}, { covers: billed }, { covers: billed, unpaid: 1, tenantTold: true }, { covers: billed.slice(0, 1), deadMonths: ["2026-12"] }, { electricity: false }, { monthly: false }] as Partial<MoveOutFacts>[]) {
    for (const line of moveOutLines({ ...base, ...over }, "2026-12-15")) {
      const off = moveOutLineText(line, base), on = moveOutLineText(line, base, true);
      assert.equal(moveOutLineText(line, base, false), off);
      if (line.key === "electricity") {
        const months = line.months.map(month => Number(month.slice(5))).join("、"); seen.add(line.bill);
        assert.deepEqual([off, on], line.bill ? [electricity(months), `${months} 月的電費不會列入這張帳單，請在退租結算處理。`]
          : [noBill(months), `${months} 月的電費請在退租結算處理。`]);
      } else assert.equal(on, off, line.key);
    }
  }
  assert.equal(seen.size, 2, "with and without a bill");
});

// Spec-Change: CoS 2026-12-26, payment day 29 or 30 in a shorter month is its last day, as 31. Before: no bill, so none was promised.
test("MGT-202-AC3: a month without the payment day has its last day instead, so its bill is promised", () => {
  const day = "2027-02-10", promised = "2027 年 2 月的帳單會計算到 2027-02-10，之後不再開立帳單。";
  for (const dueDay of [28, 29, 30, 31]) {
    assert.equal(billRunsTo({ ...base, dueDay }, day), true, String(dueDay)); assert.equal(text({ dueDay }, day)[0], promised, String(dueDay));
    for (const other of ["2027-03-10", "2028-02-10"]) assert.equal(billRunsTo({ ...base, dueDay }, other), true, `${dueDay}, ${other}`);
  }
});

test("MGT-202-AC4b/5/6: when the lease ends, from when a new one can start, and who is told", () => {
  // Spec-Change: MGT-202-AC5b — the first day of a new lease also shows for a day on or after the end date.
  const ends = "儲存後，租約會在隔天結束。之後仍可更正日期，但不能移除。", past = { endDate: "2026-12-01", electricity: false };
  assert.deepEqual(text(past, "2026-12-20").slice(1), [ends, free("2026-12-21")]);
  assert.deepEqual(text(past, "2026-12-23").slice(1), [free("2026-12-24")]);
  assert.deepEqual(text({ ...past, autoEnds: false }, "2026-12-20").slice(1), [free("2026-12-21")]);
  assert.deepEqual(text({ ...past, ended: true, day: "2026-12-10" }, "2026-12-20").slice(1), [free("2026-12-21")]);
  assert.deepEqual(text({ electricity: false }, "2027-06-30").slice(1), [free("2027-07-01")]);
  assert.deepEqual(text({ electricity: false, tenantTold: true }, "2027-06-30").slice(1), ["儲存後，已加入的租客會在租多啦收到通知。", free("2027-07-01")]);
});

test("MGT-202-AC2/7: any real day from the start on; today at the latest once the lease has ended", () => {
  assert.deepEqual(["2026-01-10", "2026-01-09", "2028-12-22", "2028-12-23", "2026-02-30", "", "0000-01-01"].map(day => moveOutProblem(base, day)), [null, "beforeStart", null, "tooFar", "invalid", "invalid", "invalid"]);
  const ended = { ...base, ended: true, day: "2026-12-01" };
  assert.deepEqual(["2026-12-22", "2026-12-23"].map(day => moveOutProblem(ended, day)), [null, "afterToday"]);
});

test("MGT-202: the notice texts in both languages, with names holding $& kept as typed", () => {
  const notice = { company: "安居$&", place: "松江路 5F", day: "2026-12-15", runs: true, noticeStands: false };
  assert.deepEqual(moveOutNoticeText(notice, "zh-TW"), { title: "搬離日：2026-12-15", line: "安居$&已登記你在松江路 5F的搬離日，最後一期租金會計算到這一天。如日期有誤，請聯絡安居$&。" });
  assert.deepEqual(moveOutNoticeText({ ...notice, runs: false }, "en"), { title: "Move-out date: 2026-12-15", line: "安居$& recorded your move-out date for 松江路 5F. If the date is wrong, please contact 安居$&." });
  assert.deepEqual(moveOutNoticeText({ ...notice, day: null }, "zh-TW"), { title: "搬離日已取消", line: "安居$&已取消你在松江路 5F的搬離日，租約照常進行。如有疑問，請聯絡安居$&。" });
  assert.equal(moveOutNoticeText({ ...notice, day: null }, "en").title, "Move-out date removed");
  assert.equal(moveOutNoticeText({ ...notice, day: null, noticeStands: true }, "zh-TW").line, "安居$&已取消你在松江路 5F的搬離日。你的退租通知仍然有效。如有疑問，請聯絡安居$&。");
  assert.equal(moveOutNoticeText({ ...notice, day: null, noticeStands: true }, "en").line, "安居$& removed your move-out date for 松江路 5F. Your move-out notice still stands. If you have questions, please contact 安居$&.");
  assert.deepEqual([monthList(["2026-11", "2026-12", "2027-01"], "2027"), recordMoveOutLabel("en"), mgt202.record], ["2026 年 11、12 月、1", "Record move-out date", "登記搬離日"]);
});
