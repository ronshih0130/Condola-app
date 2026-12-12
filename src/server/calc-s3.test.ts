import assert from "node:assert/strict";
import test from "node:test";
import { allocateStatementOffsets } from "./statement-offsets";
import { computeOwnerNet } from "./owner-net-ledger-rules";

// MGT-60-AC2, MGT-62-AC1…5 / RD-02. The first three arguments are also
// the S1 interface, so base runs the same facts and exposes its rent-only cap.
const n = BigInt, zero = n(0);
function advance(id: string, category: string, amount: bigint, day: string, run: string | null = null) {
  return { id, category, amount_minor: String(amount), incurred_on: "2095-01-" + day, utility_run_id: run };
}

for (const [name, r, u, o, f, x, y, closing, open, fee, utility, repair] of [
  ["S3 vacant month closes at 0", 0, 500, 0, 0, 500, 0, 0, 0, 0, 500, 0],
  ["S3 protects other charges and leaves the fee open", 0, 500, 80, 20, 650, 90, 80, 260, 0, 500, 0],
  ["S3 uses utility cash before rent and before older repairs", 300, 100, 70, 60, 250, 120, 70, 30, 60, 250, 90],
] as const) {
  test(name, () => {
    const result = allocateStatementOffsets(n(r), n(f), [
      ...(y ? [advance("repair", "repair", n(y), "01")] : []),
      advance("bill", "utility", n(x), "20"),
    ], n(u));
    const net = computeOwnerNet({ opening: zero, companyRent: n(r), directRent: zero, otherIncome: n(u + o),
      managementFee: result.fee, expenses: result.expenseTotal, payouts: zero, prepayDraws: zero });
    assert.equal(net.closing, n(closing));
    assert.equal(result.expenses.reduce((sum, e) => sum + e.open, result.feeOffset.open), n(open));
    assert.deepEqual([result.fee, result.expenses[0].applied, result.expenses[1]?.applied ?? zero],
      [n(fee), n(utility), n(repair)]);
  });
}

test("MGT-62-AC3: net the run first, then apply U and R by date and ID within each class", () => {
  const { expenses, expenseTotal } = allocateStatementOffsets(n(50), n(10), [
    advance("old-repair", "repair", n(50), "01"),
    advance("b", "utility", n(80), "04", "run"),
    advance("a", "utility", n(60), "04", "run"),
    advance("first", "utility", n(30), "03"),
    advance("gap", "utility", n(-40), "05", "run"),
  ], n(60));
  assert.equal(expenseTotal, n(100));
  assert.deepEqual(expenses.map(e => [e.id, e.applied, e.open]), [
    ["first", n(30), zero], ["a", n(60), zero], ["b", n(50), n(30)],
    ["gap", n(-40), zero], ["old-repair", zero, n(50)],
  ]);
});

test("MGT-62-AC2: excess credit adds no capacity even above 2^53", () => {
  const u = n("9007199254740993");
  const { feeOffset, expenses, expenseTotal } = allocateStatementOffsets(n(1), n(2), [
    advance("credit", "utility", n(-100), "01", "A"),
    advance("bill", "utility", u + n(1), "02", "B"),
    advance("repair", "repair", n(10), "01"),
  ], u);
  assert.equal(feeOffset.open, n(1));
  assert.equal(expenseTotal, u - n(100));
  assert.deepEqual(expenses.map(e => e.open), [zero, n(1), n(10)]);
});

test("MGT-62-AC2: unused utility cash cannot settle the fee or an older non-utility expense", () => {
  const result = allocateStatementOffsets(n(10), n(15), [
    advance("a", "repair", n(20), "01"), advance("b", "utility", n(5), "02"),
  ], n(80));
  assert.deepEqual([result.fee, result.feeOffset.open, result.expenseTotal], [n(10), n(5), n(5)]);
  assert.deepEqual(result.expenses.map(e => [e.id, e.open]), [["b", zero], ["a", n(20)]]);
});
