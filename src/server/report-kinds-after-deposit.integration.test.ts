// MGT-236-AC4/AC6/AC12: reducing a deduction reopens the charges it released.
// A later payment fills those charges even if an earlier receipt reached electricity.
// The issued month keeps its receipts. Only cash appears in 收支報表 and its CSV.
import assert from "node:assert/strict";
import test from "node:test";
import { incomeExpenseExportData, incomeExpenseLines } from "./b3-income-report";
import { incomeReportCsv } from "./b3-income-report-csv";
import { reversePayment } from "./domain";
import { bill, counted, type Home, issue, leave, type Months, pays, report, saved, settledHome, settlement, staff, startSettledOwner } from "./fixtures/settled-owner";
import { reportChargeRows } from "./report-charge-rows";
import { cloneTestDatabase } from "./test-database-clone";

let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, m: Months;
test.before(async () => {
  clone = await cloneTestDatabase();
  m = await startSettledOwner();
});
test.after(async () => { await clone?.cleanup(); });

async function sent(amount: number, before = 0) {
  const x = await settledHome(), invoice = await bill(x, m.last, ["rent", 20000], ["utility", 1200]);
  if (before) await pays(x, before, m.today);
  await leave(x, m.today);
  const s = await settlement(x);
  await s.take(invoice);
  await s.change(invoice, amount);
  saved(await s.send());
  return { x, change: (next: number | null) => s.correct(() => s.change(invoice, next)) };
}

// The fixture uses whole NT$. Check every cash row, including its source, and the uncapped totals.
async function cash(x: Home, expected: [string, string, number][]) {
  const input = { mode: "range", from: m.today, to: `${m.next}-28`, property: x.property };
  const data = await incomeExpenseLines(staff, input);
  assert.ok(data.state === "ready");
  assert.deepEqual(data.rows.map(r => [r.sourceId, r.itemType, Number(r.amountMinor) / 100]).sort(), expected.sort());
  assert.ok(data.rows.every(r => r.kind === "income"));
  assert.equal(data.totals[0]?.incomeMinor ?? "0", String(expected.reduce((sum, [, , amount]) => sum + amount * 100, 0)));
  const exported = await incomeExpenseExportData(staff, input);
  assert.deepEqual(exported.rows, data.rows);
  return incomeReportCsv(exported, "zh-TW");
}

test("MGT-236: 20,000 settled, 1,200 received, corrected to 19,000, 1,000 received restores rent and its fee", async () => {
  const { x, change } = await sent(20000);
  const first = await pays(x, 1200, m.today);
  await change(19000);
  const second = await pays(x, 1000, m.today);
  assert.deepEqual(await counted(x), { rent: 19000 });
  const calc = await report(x.owner, m.now);
  assert.deepEqual([calc.rent, calc.companyUtility, calc.fee], [2000000, 120000, 200000].map(BigInt));
  const rows = reportChargeRows(calc.payments, null, "zh-TW");
  assert.deepEqual(rows.map(r => [r.line.charge_type, Number(r.received) / 100]).sort(), [["rent", 1000], ["utility", 1200]]);
  assert.deepEqual(await issue(x.owner, m.now), [20000, 1200, 2000, 0, 19200]);
  await cash(x, [[first.paymentId, "utility", 1200], [second.paymentId, "rent", 1000]]);
});

test("MGT-236 / MGT-128-AC8: cash report and CSV show only the 1,200 of electricity", async () => {
  const { x } = await sent(20000);
  await cash(x, []);
  const payment = await pays(x, 1200, m.today);
  const csv = await cash(x, [[payment.paymentId, "utility", 1200]]);
  assert.match(csv.split("\r\n")[1], /,"電費",.*,"1200\.00",/);
});

test("MGT-236-AC12: the next month takes back rent against the new payment and returns the original fee once", async () => {
  const { x, change } = await sent(20000);
  const first = await pays(x, 1200, m.today);
  const issued = await issue(x.owner, m.now);
  assert.deepEqual(issued, [20000, 1200, 2000, 0, 19200]);
  await change(19000);
  const second = await pays(x, 1000, m.today);
  const later = await report(x.owner, m.next);
  assert.equal(later.payments.find(p => p.id === second.paymentId)?.allocations[0].attributed.rent, BigInt(100000));
  assert.deepEqual(later.settled?.map(r => [r.amount_minor, r.fee_back_minor]), [["-100000", "10000"]]);
  assert.deepEqual(later.settledOpen, []);
  assert.deepEqual(await issue(x.owner, m.next), [0, 0, 0, 0, 0]);
  assert.deepEqual(await issue(x.owner, m.now), issued);
  assert.deepEqual(await issue(x.owner, m.third), [0, 0, 0, 0, 0]);
  await cash(x, [[first.paymentId, "utility", 1200], [second.paymentId, "rent", 1000]]);
});

test("MGT-236-AC6: increasing the deduction after cash takes the next part of the bill", async () => {
  const { x, change } = await sent(18000);
  const first = await pays(x, 1000, m.today);
  await change(19500);
  const second = await pays(x, 700, m.today);
  assert.deepEqual(await counted(x), { rent: 19000, utility: 500 });
  assert.deepEqual(await issue(x.owner, m.now), [20000, 1200, 2000, 0, 19200]);
  await cash(x, [[first.paymentId, "rent", 1000], [second.paymentId, "utility", 700]]);
});

test("MGT-236-AC6: after two reductions one receipt covers both reopened rent and the remaining electricity", async () => {
  const { x, change } = await sent(20000);
  const first = await pays(x, 400, m.today);
  await change(19500);
  const middle = await pays(x, 200, m.today);
  await change(19000);
  const last = await pays(x, 1600, m.today);
  const calc = await report(x.owner, m.now);
  const split = calc.payments.find(p => p.id === last.paymentId)!.allocations[0].attributed;
  assert.deepEqual([split.rent, split.utility], [BigInt(80000), BigInt(80000)]);
  assert.deepEqual(await issue(x.owner, m.now), [20000, 1200, 2000, 0, 19200]);
  await cash(x, [[first.paymentId, "utility", 400], [middle.paymentId, "rent", 200], [last.paymentId, "rent", 800], [last.paymentId, "utility", 800]]);
});

test("MGT-236-AC4: a payment before the settlement keeps its rent", async () => {
  const { x } = await sent(19000, 1000);
  const last = await pays(x, 1200, m.today);
  const calc = await report(x.owner, m.now);
  const first = calc.payments.find(p => p.id !== last.paymentId)!;
  assert.equal(first.allocations[0].attributed.rent, BigInt(100000));
  assert.deepEqual(await issue(x.owner, m.now), [20000, 1200, 2000, 0, 19200]);
  await cash(x, [[first.id, "rent", 1000], [last.paymentId, "utility", 1200]]);
});

test("MGT-236: one payment spans two bills, only the first has a deduction", async () => {
  const x = await settledHome(), a = await bill(x, m.last, ["rent", 20000], ["utility", 1200]);
  await bill(x, m.now, ["rent", 3000]);
  await leave(x, m.today);
  const s = await settlement(x);
  await s.take(a); await s.change(a, 20000); saved(await s.send());
  const p = await pays(x, 4200, m.today);
  assert.deepEqual(await issue(x.owner, m.now), [23000, 1200, 2300, 0, 21900]);
  await cash(x, [[p.paymentId, "utility", 1200], [p.paymentId, "rent", 3000]]);
});

test("MGT-236: a voided payment uses no charge, even when the deduction is removed entirely", async () => {
  const { x, change } = await sent(20000);
  const voided = await pays(x, 400, m.today);
  await reversePayment(staff, voided.paymentId, "Synthetic reversal");
  const first = await pays(x, 1200, m.today);
  await change(null);
  const second = await pays(x, 20000, m.today);
  assert.deepEqual(await counted(x), {});
  assert.deepEqual(await issue(x.owner, m.now), [20000, 1200, 2000, 0, 19200]);
  await cash(x, [[first.paymentId, "utility", 1200], [second.paymentId, "rent", 20000]]);
});
