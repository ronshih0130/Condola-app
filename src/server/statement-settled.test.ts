import assert from "node:assert/strict";
import test from "node:test";
import type { Client } from "pg";
import { calculateStatement, type StatementCalculation } from "./statement-calculation";
import { calculatedTerms, statementGroups, statementLines } from "./statement-groups";
import type { SettledBack, SettledEntry, SettledFacts } from "./statement-settled";
import { buildStatementDetail } from "./statement-version-detail";

// MGT-236: what a sent move-out settlement adds to an owner's report, through the calculation that issues it. Which entries a report gets is
// the database's part (deposit-in-owner-report.integration.test.ts). Amounts are in NT$, stored in cents.
const n = BigInt, cents = (amount: number) => String(amount * 100), percent = (bp: number) => ({ kind: "percent", percent_bp: bp, name: "fee" });
let ids = 0;
const entry = (kind: SettledEntry["kind"], amount: number, more: Partial<SettledEntry> = {}): SettledEntry =>
  ({ id: `e${++ids}`, property_id: "p", kind, amount_minor: cents(amount), collector: "company", month: "2095-01", ...more });
const back = (open: number, from: number, rule: object | null, more: Partial<SettledBack> = {}): SettledBack => ({ id: `b${++ids}`, property_id: "p", property_name: "Home", collector: "company",
  month: "2095-01", open_minor: cents(open), rule: rule as SettledBack["rule"], rent_from: cents(from), direct_minor: "0", before_release: false, ...more });
type Money = { rent?: number; utility?: number; direct?: number; rule?: object | null; settled?: Partial<SettledFacts>; costs?: { id: string; amount: number; category?: string }[]; second?: number };
async function report({ rent = 0, utility = 0, direct = 0, rule = percent(1000), settled, costs = [], second = 0 }: Money) {
  const payments = [{ id: "company", property_id: "p", amount: rent + utility }, { id: "direct", property_id: "p", amount: direct }, { id: "second", property_id: "q", amount: second }]
    .filter(p => p.amount).map(p => ({ ...p, amount_minor: cents(p.amount), is_deposit: false }));
  const client = { query: async (sql: string) => {
    if (sql.includes("FROM property_owners po")) return { rows: [{ property_id: "p", currency: "TWD", name: "Home" }, { property_id: "q", currency: "TWD", name: "Second" }] };
    if (sql.includes("FROM payments p JOIN leases")) return { rows: payments };
    if (sql.includes("current_user=session_user")) return { rows: [{ authenticated: false, owner: true }] };
    if (sql.includes("FROM public.owner_statements")) return { rows: [{ admitted: true, bypass: true, previous: null, collectors: { company: "company", direct: "owner_direct", second: "company" },
      settled: settled ? { entries: [], back: [], ...settled } : null }] };
    if (sql.includes("FROM payment_allocations a")) return { rows: payments.map(p => ({ id: p.id, payment_id: p.id, amount_minor: p.amount_minor, prior_minor: "0",
      lines: [{ charge_type: "rent", amount_minor: p.id === "company" ? cents(rent) : p.amount_minor, description: "" }, { charge_type: "utility", amount_minor: cents(utility), description: "" }] })) };
    if (sql.includes("FROM expenses")) return { rows: costs.map(c => ({ id: c.id, amount_minor: cents(c.amount), incurred_on: "2095-01-02", category: c.category ?? "repair", status: "posted", property_id: "p", utility_run_id: null })) };
    if (sql.includes("FROM management_agreements")) return { rows: rule ? [rule] : [] };
    if (sql.includes("FROM public.ledger_transactions")) return { rows: [{ amount: "0", transfers: [] }] };
    throw new Error("Unexpected query");
  } } as unknown as Client;
  const calc = await calculateStatement(client, "org", "owner", "2095-01");
  // Every report here must also be one that can be issued.
  buildStatementDetail("s", calc);
  return calc;
}
/** Rent, electricity and other charges, fee, costs, and what the owner gets, in NT$. */
const sums = (c: StatementCalculation) => [c.rent, c.other, c.fee, c.expenseTotal, n(c.closing)].map(amount => Number(amount) / 100);
const rows = (c: StatementCalculation) => statementGroups(statementLines(c), calculatedTerms(c), "zh-TW").flatMap(g => g.rows.map(r => [r.label, Number(r.amount) / 100]));

test("MGT-236 cases 1, 3, 3b, 6, 7: rent with its fee, electricity and other charges without one", async () => {
  const of = async (...entries: SettledEntry[]) => sums(await report({ settled: { entries } }));
  assert.deepEqual(await of(entry("rent", 20000), entry("utility", 1200)), [20000, 1200, 2000, 0, 19200]);
  assert.deepEqual(await of(entry("rent", 15000)), [15000, 0, 1500, 0, 13500]);
  assert.deepEqual(await of(entry("rent", 5000)), [5000, 0, 500, 0, 4500]);
  assert.deepEqual(await of(entry("rent", 20000), entry("utility", 1200), entry("cost", 3000)), [20000, 4200, 2000, 0, 22200]);
  assert.deepEqual(await of(entry("rent", 20000), entry("other", 500)), [20000, 500, 2000, 0, 18500]);
});

test("MGT-236-AC7: the rows have their own names, one for each month and kind, and never name the deposit", async () => {
  const calc = await report({ rent: 18000, utility: 300, settled: { entries: [entry("rent", 20000), entry("rent", -2000), entry("utility", 1200), entry("other", 500), entry("cost", 3000)] } });
  assert.deepEqual(rows(calc), [["1 月租金（退租結算）", 18000], ["Home", 18000], ["其他費用（退租結算）", 3500], ["電費", 300], ["電費（退租結算）", 1200], ["已確認租金的 10%", 3600]]);
  const en = statementGroups(statementLines(calc), calculatedTerms(calc), "en").flatMap(g => g.rows.map(r => r.label));
  assert.ok(["January rent (move-out settlement)", "Electricity (move-out settlement)", "Other charges (move-out settlement)"].every(label => en.includes(label)));
  assert.doesNotMatch(JSON.stringify([rows(calc), en]), /押金|deposit/i);
});

test("MGT-236-AC2a, cases 8 and 8b: the owner's own costs are paid by it first, never electricity, and only what is left goes to the owner", async () => {
  const cost = { id: "c", amount: 3000 }, paid = () => ({ settled: { entries: [entry("cost", 3000)] } });
  assert.deepEqual(sums(await report({ ...paid(), costs: [cost] })), [0, 3000, 0, 3000, 0]);
  assert.deepEqual(sums(await report(paid())), [0, 3000, 0, 0, 3000]);
  assert.deepEqual(sums(await report({ ...paid(), costs: [{ ...cost, category: "utility" }] })), [0, 3000, 0, 0, 3000]);
  // With rent in the report the rent stays the owner's as well.
  const both = await report({ rent: 10000, ...paid(), costs: [cost] });
  assert.deepEqual(sums(both), [10000, 3000, 1000, 3000, 9000]);
  assert.deepEqual([both.expenses[0].fromSettled, both.expenses[0].fromRent], [n(300000), n(0)]);
  // Collected by the owner (rule 11): the owner has it already, and the company still gets its cost back from the report.
  const direct = await report({ rent: 10000, settled: { entries: [entry("cost", 3000, { collector: "owner" })] }, costs: [cost] });
  assert.deepEqual(sums(direct), [10000, 0, 1000, 3000, 6000]);
  assert.deepEqual([direct.expenses[0].fromSettled, direct.expenses[0].fromRent, direct.settled![0].amount_minor], [undefined, n(300000), "0"]);
  assert.deepEqual((await report({ settled: { entries: [entry("cost", 3000, { collector: "owner" })] }, costs: [cost] })).expenses[0].open, n(300000));
});

test("MGT-236-AC1a (b), rule 11: rent the owner receives counts for the fee and for information, anything else nowhere", async () => {
  const ordinary = await report({ rent: 30000, direct: 20000 });
  const settled = await report({ rent: 30000, settled: { entries: [entry("rent", 20000, { collector: "owner" }), entry("utility", 1200, { collector: "owner" })] } });
  assert.deepEqual([settled.directRent, sums(settled)], [ordinary.directRent, sums(ordinary)]);
  assert.equal(settled.fee, n(500000));
  assert.deepEqual(rows(settled), rows(ordinary));
});

test("MGT-236 case 4: a correction takes rent back with its fee, as a row of its own", async () => {
  const calc = await report({ rent: 20000, settled: { back: [back(2000, 20000, percent(1000))] } });
  assert.deepEqual(sums(calc), [18000, 0, 1800, 0, 16200]);
  assert.deepEqual(rows(calc).slice(0, 2), [["1 月租金（退租結算）", -2000], ["Home", 20000]]);
  assert.deepEqual(calc.settledOpen, []);
});

test("MGT-236-AC12, cases 3c, 3d, 3e: rent goes back down to 0, the rest waits, and the fee comes back as it was taken", async () => {
  const first = await report({ settled: { entries: [entry("utility", 1200)], back: [back(15000, 15000, percent(1000))] } });
  assert.deepEqual(sums(first), [0, 1200, 0, 0, 1200]);
  assert.deepEqual(first.settledOpen, [{ property: "Home", rent: cents(15000), net: cents(13500), fee: true }]);
  // The report holds the entry although it could take nothing of it.
  assert.deepEqual(first.settled!.filter(row => row.from_earlier).map(row => [row.amount_minor, row.fee_back_minor]), [["0", "0"]]);
  for (const [rate, gets, fee] of [[1000, 4500, 500], [800, 4900, 100], [1200, 4100, 900]] as const) {
    const calc = await report({ rent: 20000, rule: percent(rate), settled: { back: [back(15000, 15000, percent(1000))] } });
    assert.deepEqual(sums(calc), [5000, 0, fee, 0, gets], `fee ${rate}`);
    assert.deepEqual(calc.settledOpen, []);
  }
});

test("MGT-236-AC12: in parts the fee comes back once and in full, also when it is more than the month's own fee", async () => {
  const one = await report({ rent: 9000, rule: percent(500), settled: { back: [back(15000, 15000, percent(1000))] } });
  assert.deepEqual(sums(one), [0, 0, 450 - 900, 0, 450]);
  assert.deepEqual(one.settledOpen, [{ property: "Home", rent: cents(6000), net: cents(5400), fee: true }]);
  const two = await report({ rent: 9000, rule: percent(500), settled: { back: [back(6000, 6000, percent(1000))] } });
  assert.deepEqual(sums(two), [3000, 0, 450 - 600, 0, 3150]);
  // 13,500 counted at first; without the mistake the two months would have brought 17,100 in all.
  assert.equal(13500 + 450 + 3150, 9000 * 2 * 0.95);
  // A fee that comes back pays the owner's costs like rent does.
  assert.deepEqual(sums(await report({ rent: 9000, rule: percent(500), settled: { back: [back(15000, 15000, percent(1000))] }, costs: [{ id: "c", amount: 1000 }] })), [0, 0, -450, 450, 0]);
});

test("MGT-236 rule 2: a fixed fee brings nothing back, a minimum only what is above it, and no fee at that time none", async () => {
  const fixed = { kind: "fixed", fixed_amount_minor: cents(1000), name: "fee" }, minimum = { kind: "hybrid", hybrid_mode: "percent_with_minimum", percent_bp: 1000, minimum_minor: cents(1200), name: "fee" };
  const calc = await report({ rent: 9000, rule: fixed, settled: { back: [back(15000, 15000, fixed)] } });
  assert.deepEqual([sums(calc), calc.settledOpen], [[0, 0, 0, 0, 0], [{ property: "Home", rent: cents(6000), net: cents(6000), fee: false }]]);
  // The fixed fee can't be more than the rent the company keeps in the month: none here.
  assert.equal(calc.feeOffset.assessed, n(100000));
  assert.equal((await report({ rent: 20000, rule: minimum, settled: { back: [back(15000, 15000, minimum)] } })).fee, n(200000 - 30000));
  assert.equal((await report({ rent: 20000, settled: { back: [back(15000, 15000, null)] } })).fee, n(200000));
  // AC9: counted before this existed, in no report. No fee was taken in one, so it lowers this month's.
  assert.equal((await report({ rent: 20000, settled: { back: [back(2000, 0, null, { before_release: true })] } })).fee, n(180000));
});

test("MGT-236 rule 1: rent of another home of the same owner pays nothing back", async () => {
  const calc = await report({ second: 30000, settled: { back: [back(15000, 15000, percent(1000))] } });
  assert.deepEqual(sums(calc), [30000, 0, 3000, 0, 27000]);
  assert.equal(calc.settledOpen![0].rent, cents(15000));
  // The home isn't the owner's any more: nothing to take it from, and it stands there open.
  assert.equal((await report({ second: 30000, settled: { back: [back(15000, 15000, percent(1000), { property_id: "sold", property_name: "Sold" })] } })).settledOpen![0].property, "Sold");
});

test("MGT-236: an entry of a home that isn't in this report any more waits: nothing counts, nothing is held, and the report can be issued", async () => {
  const calc = await report({ second: 30000, settled: { entries: [entry("rent", 20000, { property_id: "sold" }), entry("utility", 1200, { property_id: "sold" })] } });
  assert.deepEqual([sums(calc), calc.settled, calc.settledOpen], [[30000, 0, 3000, 0, 27000], [], []]);
});

test("A report without a settlement keeps its amounts and its fingerprint", async () => {
  const plain = await report({ rent: 20000, utility: 500, costs: [{ id: "c", amount: 1000 }] });
  const none = await report({ rent: 20000, utility: 500, costs: [{ id: "c", amount: 1000 }], settled: {} });
  assert.equal(plain.fingerprint, none.fingerprint);
  assert.ok(!("settled" in plain) && !("settledOpen" in plain) && !("fromSettled" in plain.expenses[0]));
});
