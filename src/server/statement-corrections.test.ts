import assert from "node:assert/strict";
import test from "node:test";
import { correctionDifference, rightMonth, type ReportedMonth, type RightExpense } from "./statement-corrections";
import { allocateReport } from "./statement-offsets";

// MGT-198-AC8, the amounts of the adopted story. Everything in minor units; 100 = NT$1.
const minor = (major: number) => String(major * 100);
type Cost = { id: string; major: number; category?: string; day?: string };
const cost = ({ id, major, category = "repair", day = "2030-11-10" }: Cost) => ({ id, category, incurred_on: day, amount_minor: minor(major), utility_run_id: null });
/** A report as it is stored, made by the calculation itself. */
function reported(rent: number, costs: Cost[], more: { utility?: number; fee?: number } = {}): ReportedMonth {
  const { utility = 0, fee = 0 } = more, made = allocateReport(BigInt(minor(rent)), BigInt(minor(fee)), costs.map(cost), BigInt(minor(utility)), []);
  return { rent: minor(rent), utility: minor(utility), fee: { assessed: minor(fee), applied: String(made.fee) }, carried: [],
    costs: made.expenses.map(({ id, category, incurred_on, amount_minor, utility_run_id, applied }) => ({ id, category, incurred_on, amount_minor, utility_run_id, applied: String(applied) })) };
}
const right = (item: Cost, owner = true): RightExpense => ({ cost: cost(item), amount: minor(item.major), owner });
const deducted = (month: ReportedMonth) => month.costs.reduce((total, c) => total + BigInt(c.applied), BigInt(0));
/** [should be deducted, difference for the next report, still open per expense] */
function corrected(month: ReportedMonth, items: RightExpense[], since = 0) {
  const now = rightMonth(month, items)!;
  return [Number(now.target) / 100, Number(correctionDifference(now.target, deducted(month) + BigInt(minor(since)), BigInt(0))) / 100,
    Object.fromEntries(now.costs.map(c => [c.id, Number(c.open) / 100]))];
}

test("AC8b: 60,000 typed for 6,000 gives back what was really deducted too much, never more", () => {
  const typed = { id: "a", major: 60000 }, fixed = right({ id: "a", major: 6000 });
  assert.deepEqual(corrected(reported(100000, [typed]), [fixed]), [6000, -54000, { a: 0 }]);
  assert.deepEqual(corrected(reported(4000, [typed]), [fixed]), [4000, 0, { a: 2000 }]);
  assert.deepEqual(corrected(reported(20000, [typed]), [fixed]), [6000, -14000, { a: 0 }]);
  assert.deepEqual(corrected(reported(100000, [typed]), [right({ id: "a", major: 0 })]), [0, -60000, {}], "it shouldn't have been there");
  assert.deepEqual(corrected(reported(100000, [typed]), [right({ id: "a", major: 60000 }, false)]), [0, -60000, {}], "the company bears it");
});

test("AC8c and AC8d: typed too low, then corrected back: only what a later report really took goes back", () => {
  const month = reported(100000, [{ id: "a", major: 600 }]);
  assert.deepEqual(corrected(month, [right({ id: "a", major: 6000 })]), [6000, 5400, { a: 0 }]);
  // January had room for 1,000 of the 5,400.
  assert.deepEqual(corrected(month, [right({ id: "a", major: 600 })], 1000), [600, -1000, { a: 0 }]);
});

test("AC8g: several expenses share one limit, so the freed room first covers another one", () => {
  const month = reported(10000, [{ id: "a", major: 8000, day: "2030-11-05" }, { id: "b", major: 5000, day: "2030-11-20" }]);
  assert.deepEqual(month.costs.map(c => c.applied), [minor(8000), minor(2000)]);
  assert.deepEqual(corrected(month, [right({ id: "a", major: 3000 })]), [8000, -2000, { a: 0, b: 0 }]);
});

test("AC8e: a bill the company paid after all is charged with the limit of its own month, from the utilities first", () => {
  const bill = { id: "t", major: 3000, category: "utility", day: "2030-11-30" };
  assert.deepEqual(corrected(reported(1000, [], { utility: 500 }), [right(bill)]), [1500, 1500, { t: 1500 }]);
  assert.deepEqual(corrected(reported(1000, [], { utility: 500, fee: 200 }), [right(bill)]), [1300, 1300, { t: 1700 }], "the fee comes first");
});

test("a report whose stored amounts don't give back what it deducted has no amounts, instead of wrong ones", () => {
  const month = reported(10000, [{ id: "a", major: 8000 }, { id: "b", major: 5000, day: "2030-11-20" }]);
  assert.equal(rightMonth({ ...month, costs: month.costs.map(c => c.id === "b" ? { ...c, applied: minor(1999) } : c) }, [right({ id: "a", major: 1 })]), null);
  // An expense that went to another category since: the utilities would pay for it now.
  const mixed = reported(1000, [{ id: "a", major: 1500 }], { utility: 1000 });
  assert.equal(rightMonth({ ...mixed, costs: mixed.costs.map(c => ({ ...c, category: "utility" })) }, [right({ id: "a", major: 1 })]), null);
});

test("AC8c: a correction stands where the expense would, and a give-back never makes room for other expenses", () => {
  const line = (id: string, major: number, day: string, category = "repair", from = "r1") => ({ id, reported_id: from, category, incurred_on: day, amount_minor: minor(major) });
  const run = (rent: number, own: Cost[], corrections: ReturnType<typeof line>[], utility = 0) => {
    const made = allocateReport(BigInt(minor(rent)), BigInt(0), own.map(cost), BigInt(minor(utility)), corrections);
    return Object.fromEntries([...made.expenses, ...made.corrections].map(e => [e.id, Number(e.applied) / 100]));
  };
  const december = [{ id: "own", major: 1000, day: "2030-12-05" }];
  assert.deepEqual(run(1500, december, [line("c", 1200, "2030-11-10")]), { own: 300, c: 1200 }, "by its own date, so before December's expense");
  assert.deepEqual(run(1500, december, [line("c", 1200, "2030-11-10", "utility")], 700), { own: 1000, c: 1200 }, "a Taipower bill among the utilities");
  assert.deepEqual(run(500, december, [line("c", -900, "2030-11-10")]), { own: 500, c: -900 }, "the refund doesn't pay for December's expense");
  assert.deepEqual(run(0, [], [line("c", 900, "2030-11-10"), line("d", -900, "2030-11-20")]), { c: 900, d: -900 }, "one report, two corrections: set off");
  assert.deepEqual(run(0, [], [line("c", 900, "2030-11-10"), line("d", -900, "2030-11-20", "repair", "r2")]), { c: 0, d: -900 }, "not between two reports");
});
