import assert from "node:assert/strict";
import test from "node:test";
import type { Client } from "pg";
import type { Locale } from "../i18n";
import { settledNotes } from "../i18n/lanes/brand-v3-settled-report";
import { calculateStatement, type StatementCalculation } from "./statement-calculation";
import { s3StatementRows, statementSignedMoney } from "./statement-format";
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
  // Spec-Change: MGT-236-AC15: the report also says that it took some of it back.
  assert.deepEqual(one.settledOpen, [{ property: "Home", rent: cents(6000), net: cents(5400), fee: true, taken: true }]);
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
  // Spec-Change: MGT-236-AC15, as above.
  assert.deepEqual([sums(calc), calc.settledOpen], [[0, 0, 0, 0, 0], [{ property: "Home", rent: cents(6000), net: cents(6000), fee: false, taken: true }]]);
  // The fixed fee can't be more than the rent the company keeps in the month: none here.
  assert.equal(calc.feeOffset.assessed, n(100000));
  assert.equal((await report({ rent: 20000, rule: minimum, settled: { back: [back(15000, 15000, minimum)] } })).fee, n(200000 - 30000));
  assert.equal((await report({ rent: 20000, settled: { back: [back(15000, 15000, null)] } })).fee, n(200000));
  // AC9: counted before this existed, in no report. No fee was taken in one, so it lowers this month's.
  assert.equal((await report({ rent: 20000, settled: { back: [back(2000, 0, null, { before_release: true })] } })).fee, n(180000));
});

test("MGT-243 / MGT-236 rule 2: of a percentage and a fixed amount only the percentage comes back, also when the rent limited the fee", async () => {
  const both = { kind: "hybrid", hybrid_mode: "fixed_plus_percent", percent_bp: 1000, fixed_amount_minor: cents(500), name: "fee" };
  // 10% of 300 plus 500 is 530, and the rent of 300 is all that can be deducted.
  assert.deepEqual(sums(await report({ rent: 300, rule: both })), [300, 0, 300, 0, 0]);
  // That rent is taken back in a month with 1,000 of rent and no fee: 30 comes back, 270 stays charged.
  assert.deepEqual(sums(await report({ rent: 1000, rule: { kind: "fixed", fixed_amount_minor: "0", name: "fee" }, settled: { back: [back(300, 300, both)] } })), [700, 0, -30, 0, 730]);
  // In a month with the same fee: 10% of 10,000 plus 500, less 30.
  assert.deepEqual(sums(await report({ rent: 10000, rule: both, settled: { back: [back(300, 300, both)] } })), [9700, 0, 1470, 0, 8230]);
});

test("MGT-236 rule 1: rent of another home of the same owner pays nothing back", async () => {
  const calc = await report({ second: 30000, settled: { back: [back(15000, 15000, percent(1000))] } });
  assert.deepEqual(sums(calc), [30000, 0, 3000, 0, 27000]);
  assert.equal(calc.settledOpen![0].rent, cents(15000));
  // The home isn't the owner's any more: nothing to take it from, and it stands there open.
  assert.equal((await report({ second: 30000, settled: { back: [back(15000, 15000, percent(1000), { property_id: "sold", property_name: "Sold" })] } })).settledOpen![0].property, "Sold");
});

/** The fee as the owner reads it: its name in the sum and over its rows, the row, and what stands under that. */
const feeRows = (c: StatementCalculation, locale: Locale = "zh-TW") => {
  const total = s3StatementRows({ ...c, expenses: c.expenseTotal, prepayDraws: n(0) }, locale).find(row => row.key === "management_fee")!;
  const group = statementGroups(statementLines(c), calculatedTerms(c), locale).find(g => g.key === "management_fee")!;
  assert.equal(group.heading, total.label, "one name"); assert.equal(group.rows.length, 1);
  return [total.label, total.amount, group.rows[0].label, group.rows[0].under];
};
const fixedFee = (amount: number) => ({ kind: "fixed", fixed_amount_minor: cents(amount), name: "fee" }), limitedText = "管理費以這份報表中公司收到的租金為上限，因此扣除的金額較少。";
test("MGT-236-AC15: the fee's row says what came back at another rate, and its two parts add up to the row", async () => {
  for (const [rent, rate, charged, returned, total] of [[20000, 800, "1,600", "1,500", ["管理費", "−NT$100"]], [20000, 1200, "2,400", "1,500", ["管理費", "−NT$900"]], [9000, 500, "450", "900", ["管理費退回", "NT$450"]]] as const) {
    const calc = await report({ rent, rule: percent(rate), settled: { back: [back(15000, 15000, percent(1000))] } }), whole = (text: string) => Number(text.replace(",", "")), before = rent;
    assert.deepEqual(feeRows(calc), [...total, `已確認租金的 ${rate / 100}%，減去退租結算更正後退回的 NT$${returned}`, undefined]);
    assert.equal(before * rate / 10000, whole(charged)); assert.equal(calc.fee, n((whole(charged) - whole(returned)) * 100)); assert.equal(calc.feeReturned, cents(whole(returned)));
    assert.equal(calculatedTerms(calc).feeLimited, false, "the limit isn't the reason");
    assert.equal(buildStatementDetail("s", calc).feeReturned, calc.feeReturned, "stored with the report");
  }
  const en = await report({ rent: 9000, rule: percent(500), settled: { back: [back(15000, 15000, percent(1000))] } });
  assert.deepEqual(feeRows(en, "en"), ["Management fee returned", "NT$450", "5% of confirmed rent, less NT$900 returned after the move-out settlement was corrected", undefined]);
  // The same rate, also under another name: nothing changes.
  const same = await report({ rent: 20000, settled: { back: [back(15000, 15000, { ...percent(1000), name: "Renamed" })] } });
  assert.deepEqual([feeRows(same), "feeReturned" in same], [["管理費", "−NT$500", "已確認租金的 10%", undefined], false]);
});
test("MGT-236-AC15: a fixed fee has the returned part under it, no fee has none, and the limit keeps its own sentence", async () => {
  const of = async (rule: object, rent = 20000) => feeRows(await report({ rent, rule, settled: { back: [back(15000, 15000, percent(1000))] } })), less = "已減去退租結算更正後退回的 NT$1,500";
  assert.deepEqual(await of(fixedFee(2000)), ["管理費", "−NT$500", "固定金額", less]);
  assert.deepEqual(await of(fixedFee(1000)), ["管理費退回", "NT$500", "固定金額", less]);
  assert.deepEqual(await of(fixedFee(1500)), ["管理費", "NT$0", "固定金額", less], "as much comes back as is charged");
  assert.deepEqual(await of(fixedFee(0)), ["管理費退回", "NT$1,500", "管理費退回", undefined]);
  // 1,800 less 1,500, but the month's rent has all gone back: MGT-213-AC5.
  assert.deepEqual(await of(percent(1200), 15000), ["管理費", "NT$0", "已確認租金的 12%，減去退租結算更正後退回的 NT$1,500", limitedText]);
});
test("MGT-236-AC15: one sentence for each home: taken back, taken back in part, or still to be taken back", async () => {
  const says = (c: StatementCalculation, locale: Locale = "zh-TW") => settledNotes(c, minor => statementSignedMoney(minor, c.currency, locale), locale);
  const all = await report({ rent: 20000, settled: { back: [back(2000, 20000, percent(1000))] } });
  assert.deepEqual([says(all), says(all, "en")], [["Home的退租結算已更正，此份報表已扣回先前多計入的金額。"], ["The move-out settlement for Home was corrected. This report takes back the amount that was counted in excess."]]);
  const part = await report({ rent: 9000, settled: { back: [back(15000, 15000, percent(1000))] } });
  assert.deepEqual([says(part), says(part, "en")], [["Home的退租結算已更正，此份報表已扣回先前多計入的部分金額。租金尚有 NT$6,000 未扣回，將從之後的月報扣除，管理費也會一併調整。"],
    ["The move-out settlement for Home was corrected. This report takes back part of the amount that was counted in excess. NT$6,000 of rent is still to be taken back and will be deducted from later reports, with the management fee adjusted to match."]]);
  const noFee = await report({ rent: 9000, rule: fixedFee(1000), settled: { back: [back(15000, 15000, fixedFee(1000))] } });
  assert.deepEqual([says(noFee), says(noFee, "en")], [["Home的退租結算已更正，此份報表已扣回先前多計入的部分金額。租金尚有 NT$6,000 未扣回，將從之後的月報扣除。"],
    ["The move-out settlement for Home was corrected. This report takes back part of the amount that was counted in excess. NT$6,000 of rent is still to be taken back and will be deducted from later reports."]]);
  // No rent in the month: nothing was taken back yet, so AC12's sentence stands alone.
  const none = await report({ settled: { entries: [entry("utility", 1200)], back: [back(15000, 15000, percent(1000))] } });
  assert.deepEqual(says(none), ["Home的退租結算已更正。先前計入的租金尚有 NT$15,000 未扣回，將從之後的月報扣除，管理費也會一併調整。"]);
  // Electricity below 0 is taken back as well. Homes stand apart, and one that adds up to nothing says nothing.
  const homes = await report({ second: 5000, settled: { entries: [entry("utility", -1200), entry("utility", 300, { property_id: "q" }), entry("utility", -300, { property_id: "q" })], back: [back(15000, 15000, percent(1000))] } });
  assert.deepEqual([homes.settledTaken, homes.settledOpen!.map(row => row.taken)], [undefined, [true]]);
  const both = await report({ settled: { entries: [entry("utility", -1200), entry("other", -300), entry("other", -500, { property_id: "q" })] } });
  assert.deepEqual([both.settledTaken, buildStatementDetail("s", both).settledTaken], [["Home", "Second"], ["Home", "Second"]]);
});

test("MGT-236: an entry of a home that isn't in this report any more waits: nothing counts, nothing is held, and the report can be issued", async () => {
  const calc = await report({ second: 30000, settled: { entries: [entry("rent", 20000, { property_id: "sold" }), entry("utility", 1200, { property_id: "sold" })] } });
  assert.deepEqual([sums(calc), calc.settled, calc.settledOpen], [[30000, 0, 3000, 0, 27000], [], []]);
});

test("A report without a settlement keeps its amounts and its fingerprint", async () => {
  const plain = await report({ rent: 20000, utility: 500, costs: [{ id: "c", amount: 1000 }] });
  const none = await report({ rent: 20000, utility: 500, costs: [{ id: "c", amount: 1000 }], settled: {} });
  assert.equal(plain.fingerprint, none.fingerprint);
  assert.ok(!("settled" in plain) && !("settledOpen" in plain) && !("settledTaken" in plain) && !("feeReturned" in plain) && !("fromSettled" in plain.expenses[0]));
});
