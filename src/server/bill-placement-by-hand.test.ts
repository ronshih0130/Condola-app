// MGT-236-AC4/AC6. Amounts calculated by hand from the rule before the code was read: open, paid and held per line, in the order of the bill.
import assert from "node:assert/strict";
import { test } from "node:test";
import { placeBill } from "./bill-placement";
const L = (...x: [string, number][]) => x.map(([charge_type, amount_minor]) => ({ charge_type, amount_minor, description: "" }));
const S = (o: Record<string, number>) => Object.entries(o).filter(([, v]) => v).map(([kind, v]) => ({ kind: kind as "rent", amount: String(v) }));
const n = (a: bigint[]) => a.map(Number);
test("a late fee stands before electricity, also when a deduction is lowered", () => {
  const b = L(["rent", 20000], ["late_fee", 500], ["utility", 1200]);
  const one = S({ rent: 20000, other: 500 }), two = S({ rent: 20000, other: 200 });
  assert.deepEqual(n(placeBill(b, { receipts: [], current: one }).open), [0, 0, 1200]);
  assert.deepEqual(n(placeBill(b, { receipts: [{ id: "a", amount: "700", share: one }], current: one }).open), [0, 0, 500]);
  assert.deepEqual(n(placeBill(b, { receipts: [{ id: "a", amount: "700", share: one }], current: two }).open), [0, 300, 500]);
  const end = placeBill(b, { receipts: [{ id: "a", amount: "700", share: one }, { id: "b", amount: "800", share: two }], current: two });
  assert.deepEqual([n(end.paid), n(end.open), n(end.byAllocation.get("b")!)], [[0, 300, 1200], [0, 0, 0], [0, 300, 500]]);
});
test("a deduction fills what an earlier payment left open", () => { const b = L(["rent", 20000], ["add_on", 500], ["utility", 1200]);
  const e = placeBill(b, { receipts: [{ id: "a", amount: "20500", share: [] }], current: S({ utility: 1200 }) }); assert.deepEqual([n(e.paid), n(e.held), n(e.open)], [[20000, 500, 0], [0, 0, 1200], [0, 0, 0]]); });
test("payments before the first deduction keep the order of their reports", () => { const b = L(["rent", 20000], ["utility", 1200], ["late_fee", 500]);
  const e = placeBill(b, { receipts: [{ id: "B", amount: "20000", share: [] }, { id: "A", amount: "1200", share: [] }], current: S({ utility: 500 }) });
  assert.deepEqual([n(e.byAllocation.get("B")!), n(e.byAllocation.get("A")!), n(e.open)], [[20000, 0, 0], [0, 700, 500], [0, 0, 0]]); });
test("a reversed payment opens its own part, the deduction stays", () => { const b = L(["rent", 20000], ["utility", 1200]), s = S({ rent: 15000, utility: 1200 });
  const r = [{ id: "a", amount: "5000", share: [] }, { id: "a", reverse: true as const }];
  assert.deepEqual(n(placeBill(b, { receipts: r, current: s }).open), [5000, 0]);
  const e = placeBill(b, { receipts: [...r, { id: "c", amount: "5000", share: s }], current: s }); assert.deepEqual([n(e.paid), n(e.open)], [[5000, 0], [0, 0]]); });
