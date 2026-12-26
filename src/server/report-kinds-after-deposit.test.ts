import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import type { Client } from "pg";
import { INCOME_REPORT_POPULATION_SQL } from "./b3-income-report";
import { confirmPlanOn } from "./mgt195-confirm-plan";
import { calculateStatement, ownerShareOfPayments } from "./statement-calculation";
import { reportChargeRows } from "./report-charge-rows";
import { previewLeft } from "./report-left-over";
import { loadBillHistories, openBillLines, placeBill, type BillHistory } from "./bill-placement";
import { buildStoredConsent } from "./consent";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import ts from "typescript";
import type { Session } from "./types";

function historyQuery(sql: string, history: unknown) {
  if (sql.includes("SELECT current_user AS role")) return { rows: [{ role: "authenticated" }] };
  if (sql.startsWith("SET ")) return { rows: [] }; // transaction setup
  if (sql.includes("b011_bill_history")) return { rows: [{ id: "bill", history }] };
}

// MGT-236-AC6 / MGT-195-AC1. A reduction can leave rent open behind cash
// already on electricity. The confirmation preview must show those holes.
test("the open charges in the payment preview follow the sent deduction at each receipt", async () => {
  const preview = async (balance: number, settled: number, receipts: [number, number][]) => {
    const cents = (amount: number) => String(amount * 100);
    const rent = (n: number) => [{ kind: "rent", amount: cents(n) }];
    const history = { receipts: receipts.map(([amount, reserved], id) => ({ id, amount: cents(amount), share: rent(reserved) })),
      current: rent(settled) };
    const rows = ["rent", "utility"].map((charge_type, i) => ({ invoice: "bill", charge_type,
      amount: cents(i ? 1200 : 20000), description: charge_type }));
    const client = { query: async (sql: string) => historyQuery(sql, history) ?? { rows } } as unknown as Client;
    const plan = await confirmPlanOn(client, "org", { id: "payment", amount_minor: cents(balance) },
      [{ id: "bill", balance_minor: cents(balance), has_sent_deduction: true }]);
    return plan?.bills[0].items.map(item => [item.chargeType, item.amountMinor / 100]);
  };
  assert.deepEqual(await preview(1000, 19000, [[1200, 20000]]), [["rent", 1000]]);
  assert.deepEqual(await preview(3500, 15000, [[700, 20000], [2000, 15000]]), [["rent", 3000], ["utility", 500]]);
  assert.deepEqual(await preview(15000, 0, [[1200, 20000], [5000, 0]]), [["rent", 15000]]);
});

// MGT-236-AC4/AC6. As in calc1-statement.test.ts, supply the SQL offsets in
// minor units. The selected rows arrive in id order, opposite to bill order.
test("a correction reopens rent even though earlier cash reached electricity", async () => {
  const lines = [["rent", "2000000"], ["utility", "120000"]].map(([charge_type, amount_minor]) =>
    ({ id: charge_type, charge_type, amount_minor, description: charge_type }));
  const history = [{ id: "z", amount: "120000", share: [{ kind: "rent", amount: "2000000" }] },
    { id: "a", amount: "100000", share: [{ kind: "rent", amount: "1900000" }] }];
  const payments = history.toReversed().map(p => ({ id: p.id, amount_minor: p.amount, property_id: "home", is_deposit: false }));
  const entries = ["2000000", "-100000"].map((amount_minor, i) =>
    ({ id: String(i), property_id: "home", kind: "rent", collector: "company", amount_minor, month: "2030-05" }));
  const client = { query: async (sql: string) => {
    const lookup = historyQuery(sql, { receipts: history, current: history[1].share });
    if (lookup) return lookup;
    if (sql.includes("FROM property_owners po")) return { rows: [{ property_id: "home", currency: "TWD", name: "Home" }] };
    if (sql.includes("FROM payments p JOIN leases")) return { rows: payments };
    if (sql.includes("current_user=session_user")) return { rows: [{ authenticated: false, owner: true }] };
    if (sql.includes("FROM public.owner_statements")) return { rows: [{ admitted: true, bypass: true, previous: null,
      collectors: { a: "company", z: "company" }, settled: { entries, back: [] } }] };
    if (sql.includes("FROM payment_allocations a")) return { rows: payments.map(p => ({
      id: p.id, payment_id: p.id, amount_minor: p.amount_minor, invoice_id: "bill", lines,
      has_sent_deduction: true, prior_minor: p.id === "a" ? "120000" : "0",
    })) };
    if (sql.includes("FROM expenses")) return { rows: [] };
    if (sql.includes("FROM management_agreements")) return { rows: [{ kind: "percent", percent_bp: 1000 }] };
    if (sql.includes("FROM public.ledger_transactions")) return { rows: [{ amount: "0", transfers: [] }] };
    throw new Error("Unexpected query");
  } } as unknown as Client;
  const c = await calculateStatement(client, "org", "owner", "2030-05");
  assert.deepEqual([c.rent, c.companyUtility, c.fee], ["2000000", "120000", "200000"].map(BigInt));
  assert.deepEqual(reportChargeRows(c.payments, null, "en").map(r => [r.line.charge_type, String(r.received)]),
    [["rent", "100000"], ["utility", "120000"]]);
});

// MGT-236-AC4. The first 5000 was reversed after the share had been stored.
test("the confirmation panel reserves the stored 15000 rent and 1200 power, leaving 5000 rent", async () => {
  const current = [{ kind: "rent", amount: "1500000" }, { kind: "utility", amount: "120000" }];
  const rows = ["rent", "utility"].map((charge_type, i) => ({ invoice: "bill", charge_type,
    amount: i ? "120000" : "2000000", description: charge_type }));
  const client = { query: async (sql: string) => {
    if (sql.includes("current_user")) return { rows: [{ role: "authenticated" }] };
    if (sql.includes("b011_bill_history")) return { rows: [{ id: "bill", history: { receipts: [], current } }] };
    return { rows };
  } } as unknown as Client;
  const invoices = [{ id: "bill", balance_minor: "500000", has_sent_deduction: true }];
  const plan = await confirmPlanOn(client, "org", { id: "new", amount_minor: "500000" }, invoices);
  assert.deepEqual(plan?.bills[0].items.map(item => [item.chargeType, item.amountMinor / 100]), [["rent", 5000]]);
});

// Execute the real population CTEs through portions. SQLite's in-memory
// arithmetic sees the SQL helper's line x allocation map supplied by placeBill.
// The clone tests exercise the PostgreSQL function itself, including its order.
type Charges = [string, number][];
type Pay = { id: string; amount: number; turn: number; paid: number; confirmed: number };
type Sample = { lines: Charges; payments: Pay[]; history?: BillHistory; ordinaryStarts?: Record<string, number> };
const lineRows = (lines: Charges) => lines.map(([charge_type, amount], i) => ({
  id: "l" + i, line_no: i + 1, charge_type, amount_minor: String(amount), description: charge_type === "credit" ? "沖銷電費" : charge_type,
}));
function incomePortions(samples: Sample[]): string[][] {
  const sql = INCOME_REPORT_POPULATION_SQL;
  const ranges = sql.slice(sql.indexOf("bill_inputs AS "), sql.indexOf(", classified_portions AS ("))
    .replaceAll("app.b011_income_parts", "income_parts")
    .replace(/::(uuid|text|numeric)/g, "")
    // Older SQLite has no FULL JOIN. The pairs it keeps here are those of a JOIN.
    .replace("FULL JOIN line_ranges", "JOIN line_ranges").replace("WHERE num_nulls(a.allocation_id, il.line_id) = 0", "");
  assert.doesNotMatch(ranges, /FULL JOIN|num_nulls/);
  const bills = samples.map(({ lines, payments, history, ordinaryStarts = {} }) => {
    const charges = lineRows(lines);
    const paid = history && placeBill(charges, history).byAllocation;
    const parts = paid && Object.fromEntries(charges.map((l, i) => [l.id,
      Object.fromEntries([...paid].map(([id, amounts]) => [id, Number(amounts[i])]))]));
    return { charges, payments, parts: parts && { cash: parts, starts: ordinaryStarts } };
  });
  const run = spawnSync("python3", ["-I", "-c", `
import json, sqlite3, sys
data = json.load(sys.stdin)
db = sqlite3.connect(':memory:')
db.create_function('greatest', -1, max)
db.create_function('least', -1, min)
seen = []
def parts(org, bill):
    seen.append(bill)
    return json.dumps(data['bills'][bill]['parts'])
db.create_function('income_parts', 2, parts)
db.executescript("""
CREATE TABLE allocation_inputs(invoice_id, currency, turn, paid_on, confirmed_at, source_id, allocation_id, allocated_amount, has_sent_deduction);
CREATE TABLE invoice_lines(invoice_id, id, charge_type, line_no, description, amount_minor, org_id);
""")
out = [[] for b in data['bills']]
for i,b in enumerate(data['bills']):
    for l in b['charges']:
        db.execute("INSERT INTO invoice_lines VALUES (?,?,?,?,?,?,'org')", (i,l['id'],l['charge_type'],l['line_no'],l['description'],int(l['amount_minor'])))
    for p in b['payments']:
        db.execute("INSERT INTO allocation_inputs VALUES (?,'TWD',?,?,?,?,?,?,?)", (i,p['turn'],p['paid'],p['confirmed'],p['id'],p['id'],p['amount'],'parts' in b))
for i,p,k,a in db.execute("WITH "+data['ranges']+" SELECT invoice_id, source_id, charge_type, amount FROM portions WHERE amount>0 ORDER BY invoice_id, source_id, charge_type", {'1':'org'}):
    out[i].append(f"{p} {k} {a}")
assert sorted(seen) == [i for i,b in enumerate(data['bills']) if b['payments'] and 'parts' in b]
print(json.dumps(out))
`], { input: JSON.stringify({ bills, ranges }), encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

const pay = (id: string, amount: number, turn: number, confirmed = turn): Pay => ({ id, amount, turn, paid: turn, confirmed });
const rent = (amount: number): BillHistory["current"] => amount ? [{ kind: "rent", amount: String(amount) }] : [];
function withShares(lines: Charges, payments: Pay[], reserved: BillHistory["current"][]): Sample {
  return { lines, payments, history: { current: reserved.at(-1)!, receipts: payments.map((p, i) => ({
    id: p.id, amount: String(p.amount), share: reserved[i],
  })) } };
}

test("MGT-236-AC6: only the cash reaches the income report, on the uncovered line", () => {
  const lines: Charges = [["rent", 2000000], ["utility", 120000]];
  assert.deepEqual(incomePortions([
    withShares(lines, [pay("z", 120000, 1), pay("a", 100000, 2)], [rent(2000000), rent(1900000)]),
    withShares(lines, [pay("b", 120000, 1)], [rent(2000000)]),
    { lines, payments: [pay("c", 120000, 1)] },
    withShares(lines, [pay("d", 100000, 1), pay("e", 70000, 2)],
      [rent(1800000), [...rent(1900000), { kind: "utility", amount: "50000" }]]),
  ]).flat().sort(), [
    "a rent 100000", "b utility 120000", "c rent 120000", "d rent 100000", "e utility 70000", "z utility 120000",
  ]);
});

// Spec-Change: MGT-236-AC4. A backdated receipt follows the correction.
// The 800 takes 500 add-on, then 300 electricity. A withdrawal keeps the same order.
test("MGT-236-AC6: a backdated receipt follows the correction and an add-on precedes electricity", () => {
  const raised = withShares([["rent", 20000], ["add_on", 500], ["utility", 1400], ["credit", -200]],
    [pay("z", 800, 3, 1), pay("a", 1400, 2, 2), pay("b", 300, 1, 3)],
    [rent(20000), rent(19000), [...rent(19000), { kind: "utility", amount: "200" }]]);
  assert.deepEqual(incomePortions([
    raised,
    withShares([["add_on", 500], ["utility", 1000]], [pay("x", 1000, 2, 1), pay("y", 500, 1, 2)], [[], []]),
  ]).flat().sort(), [
    "a rent 1000", "a utility 400", "b utility 300", "x add_on 500", "x utility 500", "y utility 500", "z add_on 500", "z utility 300",
  ]);
});

test("MGT-157-AC13: unabsorbed power credits keep their own rows and the deduction keeps its offset", () => {
  const lines = [{ charge_type: "rent", amount_minor: 20000 }, { charge_type: "utility", amount_minor: 200 },
    { charge_type: "credit", amount_minor: -300, description: "沖銷電費" }];
  const history = { receipts: [{ id: "p", amount: "500", share: rent(1000) }], current: rent(1000) };
  const rows = (offset?: string) => openBillLines(lines, history, offset).map(l => [l.chargeType, l.amountMinor]);
  assert.deepEqual(rows(), [["rent", 18500], ["credit", -100]]);
  assert.deepEqual(rows("1000"), [["rent", 19500], ["credit", -100], ["other", -1000]]);
});

test("MGT-236: no history calls for unmarked invoices, one batch for just the marked IDs", async () => {
  const calls: unknown[] = [];
  const client = { query: async (sql: string, args: unknown[]) => {
    calls.push(args);
    return historyQuery(sql, { current: [], receipts: [] });
  } } as unknown as Client;
  const ordinary = Array.from({ length: 100 }, (_, n) => ({ id: String(n), has_sent_deduction: false }));
  await loadBillHistories(client, "org", ordinary);
  assert.deepEqual(calls, []);
  const marked = { id: "bill", has_sent_deduction: true };
  await loadBillHistories(client, "org", [marked, ...ordinary, marked]);
  assert.deepEqual(calls.filter(Boolean), [["org", ["bill"], {}]]);
});

// e99073df2 reference, independent of production helpers. These fixtures have
// one line per type and electricity credits no larger than the utility bill.
// paidPerLineBig nets those credits before applying the cumulative interval.
// The original income SQL uses raw positive line amounts instead.
const order = ["rent", "add_on", "late_fee", "one_off", "maintenance", "utility", "deposit", "adjustment", "credit"];
const sum = (a: number[]) => a.reduce((s, n) => s + n, 0);
const reportOrder = (a: Pay, b: Pay) => a.turn - b.turn || a.paid - b.paid || a.confirmed - b.confirmed || a.id.localeCompare(b.id);
function reference({ lines, payments }: Sample, income = false) {
  const amounts = lines.map(([, n]) => Math.max(0, n));
  let credit = income ? 0 : -sum(lines.filter(([t]) => t === "credit").map(([, n]) => n));
  const sorted = lines.map(([t], i) => {
    if (t === "utility" && credit > 0) {
      const take = Math.min(amounts[i], credit);
      amounts[i] -= take;
      credit -= take;
    }
    return { t, i };
  }).sort((a, b) => order.indexOf(a.t) - order.indexOf(b.t));
  function paidAt(left: number) {
    const result = amounts.map(() => 0);
    for (const { i } of sorted) {
      const take = Math.min(left, amounts[i]);
      left -= take;
      result[i] = take;
    }
    return result;
  }
  const cash = new Map<string, number[]>();
  let prior = 0;
  for (const p of payments.toSorted(reportOrder)) {
    const before = paidAt(prior), after = paidAt(prior + p.amount);
    cash.set(p.id, after.map((n, i) => n - before[i]));
    prior += p.amount;
  }
  const paid = paidAt(prior);
  return { cash, open: amounts.map((n, i) => n - paid[i]), held: amounts.map(() => 0) };
}

// Supply rows at the SQL boundary of the actual three page readers, including
// their normal post-query grouping, sorting and balance checks.
const requireHere = createRequire(import.meta.url);
const uuid = "00000000-0000-4000-8000-000000000001";
const session: Session = { userId: uuid, sessionId: uuid, orgId: uuid, liveOrgId: uuid, kind: "tenant", role: null,
  consent: buildStoredConsent("signup"), leaseId: uuid, locale: "en", calendar: "gregorian", environment: "live", name: "", email: "" };
function pages() {
  let db: Client;
  function compile<T>(file: string): T {
    const exports = {};
    const code = ts.transpileModule(readFileSync(`src/server/${file}.ts`, "utf8"),
      { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
    const read = (_client: unknown, _session: unknown, _permission: unknown, fn: () => unknown) => fn();
    new Function("require", "exports", code)((name: string) => {
      if (name === "./db") return { ...requireHere(name), tx: (_user: string, fn: (client: Client) => unknown) => fn(db) };
      if (name.endsWith("b017-custom-role-governance")) return {
        guardEffectiveSession: (s: Session) => s, withEffectiveAuthority: read, withEffectiveReadAuthority: read,
        customRolesAdmitted: () => false, effectiveReadOptions: () => ({}),
      };
      return requireHere(name);
    }, exports);
    return exports as T;
  }
  const queries = compile<typeof import("./queries")>("queries");
  const history = compile<typeof import("./tenant-payment-history")>("tenant-payment-history");
  return async (client: Client) => {
    db = client;
    const bill = await queries.tenantLeaseMoney(session, uuid);
    const lease = await queries.leaseDetail({ ...session, kind: "staff", role: "admin" }, uuid);
    const payments = await history.tenantPaymentHistory(session, uuid, { view: "ended" });
    assert.ok(bill && lease && payments.state === "ready");
    return { bill, lease, payments };
  };
}

function fixture({ lines, payments, history }: Sample) {
  const charges = lineRows(lines);
  const total = sum(lines.map(([, n]) => n)), paid = sum(payments.map(p => p.amount));
  const settled = sum(history?.current.map(part => Number(part.amount)) ?? []);
  const balance = total - paid - settled;
  const invoice = { id: "bill", total: String(total), paid: String(paid), settled: String(settled), balance: String(balance),
    has_sent_deduction: !!history, status: balance ? paid ? "partially_paid" : "open" : "paid", due_on: "2030-05-01", currency: "TWD" };
  const allocations = payments.map(p => ({
    id: p.id, payment_id: p.id, invoice_id: invoice.id, lines: charges, has_sent_deduction: !!history,
    prior_minor: String(sum(payments.filter(other => reportOrder(other, p) < 0).map(other => other.amount))), amount_minor: String(p.amount),
  }));
  const rows = (sql: string) => {
    if (sql.includes("current_user=session_user")) return [{ authenticated: false, owner: true }];
    if (history) {
      const lookup = historyQuery(sql, history);
      if (lookup) return lookup.rows;
    }
    if (sql.includes("FROM property_owners po")) return [{ property_id: "home", currency: "TWD", name: "Home" }];
    if (sql.includes("FROM payments p JOIN leases")) return payments.map(p => ({
      id: p.id, property_id: "home", amount_minor: String(p.amount), paid_on: String(p.paid), is_deposit: false,
    }));
    if (sql.includes("FROM public.owner_statements")) return [{ admitted: true, bypass: true, previous: null,
      collectors: Object.fromEntries(payments.map(p => [p.id, "company"])), settled: null }];
    if (sql.includes("FROM payment_allocations a")) return allocations;
    if (sql.includes("FROM public.ledger_transactions")) return [{ amount: "0", transfers: [] }];
    if (sql.includes("FROM app.owner_report_unpaid_bills")) return balance ? [{
      paid: String(paid + settled), lines: charges.map(l => ({ ...l, sent_bill_id: history ? invoice.id : undefined })),
    }] : [];
    if (sql.includes("FROM expenses") || sql.includes("FROM management_agreements") || sql.includes("FROM lease_signatures")) return [];
    if (sql.includes("FROM app.f20_lease_due")) return [{ balance: String(balance), pending: "0", can_re_report: false }];
    if (sql.startsWith("SELECT o.feature_flags")) return [{ global: { enabled: true, allowed_org_ids: [uuid] }, flags: { tenant_payment_history: true } }];
    if (sql.startsWith("SELECT EXISTS (SELECT 1 FROM invoices")) return [{ settled: settled > 0 }];
    if (/FROM (public\.)?leases l/.test(sql)) return [{ currency: "TWD", timezone: "UTC", status: "ended", consent: session.consent }];
    if (/FROM (public\.)?invoices WHERE/.test(sql)) return sql.includes("status IN") && !balance ? [] : [invoice];
    if (/FROM (public\.)?invoice_lines/.test(sql)) return charges.map(l => ({ ...l, invoice_id: invoice.id, invoice: invoice.id,
      invoice_number: "unit", period_start: "2030-05-01", amount: l.amount_minor }));
    if (sql.startsWith("SET ") || /FROM public\.(payments|audit_log)/.test(sql)) return [];
    throw new Error("Unexpected reader query " + sql.slice(0, 90));
  };
  const client = { query: async (sql: string) => { const found = rows(sql); return { rows: found, rowCount: found.length }; } } as unknown as Client;
  return { invoice, client, balance };
}

const portions = (lines: Charges, paid: Map<string, number[]>) => [...paid].flatMap(([id, values]) =>
  values.flatMap((n, i) => n ? [`${id} ${lines[i][0]} ${n}`] : [])).sort();

async function checkReaders(read: ReturnType<typeof pages>, sample: Sample, expected: ReturnType<typeof reference>) {
  const { lines, payments } = sample, { cash, open, held } = expected;
  const { invoice, client, balance } = fixture(sample);
  const calc = await calculateStatement(client, uuid, "owner", "2030-05");
  for (const p of calc.payments) {
    const paid = cash.get(p.id)!, a = p.allocations[0];
    const kind = (t: string) => sum(paid.filter((_, i) => lines[i][0] === t));
    assert.deepEqual([a.attributed.rent, a.attributed.utility, a.attributed.other].map(Number),
      [kind("rent"), kind("utility"), sum(paid) - kind("rent") - kind("utility")]);
    assert.equal(sum(paid), Number(a.amount_minor));
    assert.deepEqual(reportChargeRows([p], null, "en").map(r => [r.line.charge_type, Number(r.received)]),
      lines.flatMap(([t], i) => paid[i] ? [[t, paid[i]]] : []));
  }
  const shares = await ownerShareOfPayments(client, uuid, "TWD", payments.map(p => ({ id: p.id, turn: "2030-05-01" })));
  for (const p of payments) assert.equal(shares.get(p.id), BigInt(p.amount));
  const left = await previewLeft(client, { ...calc, feeOffset: { ...calc.feeOffset, open: BigInt(1) } });
  assert.equal(Number(left.rent), open[lines.findIndex(([t]) => t === "rent")]);
  const display = (amounts: number[]) => lines.flatMap(([t], i) => amounts[i] ? [{ chargeType: t, amountMinor: amounts[i] }] : [])
    .sort((a, b) => displayOrder.indexOf(a.chargeType) - displayOrder.indexOf(b.chargeType));
  const rows = (arr: { chargeType: string; amountMinor: number }[]) => arr.map(({ chargeType, amountMinor }) => ({ chargeType, amountMinor }));
  if (balance) {
    const plan = await confirmPlanOn(client, uuid, { id: "new", amount_minor: String(balance) }, [{ ...invoice, balance_minor: String(balance) }]);
    assert.deepEqual(rows(plan!.bills[0].items), display(open));
  }
  const { bill, lease, payments: history } = await read(client);
  assert.deepEqual([...bill.rentLines, ...bill.utilityLines, ...bill.otherLines].map(l => ({ chargeType: l.chargeType, amountMinor: Number(l.amount) })), display(open));
  assert.equal(lease.dueMinor, sum(open.filter((_, i) => ["rent", "utility"].includes(lines[i][0]))));
  const gross = balance ? display(open.map((n, i) => n + held[i])) : [];
  if (balance && sum(held)) gross.push({ chargeType: "other", amountMinor: -sum(held) });
  assert.deepEqual(rows(history.bill.lines), gross);
  assert.deepEqual([history.bill.balanceMinor, bill.dueMinor, sum(open)], [balance, balance, balance]);
}
const displayOrder = ["rent", "utility", "add_on", "late_fee", "one_off", "maintenance", "adjustment"];

function random(seed: number) {
  return (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % n;
  };
}

test("e99073df2: generated ordinary bills retain reader amounts and order with credits, fees and backdated payments", async () => {
  const read = pages(), pick = random(236);
  const samples: Sample[] = [], income: string[][] = [];
  for (let n = 0; n < 80; n++) {
    const lines: Charges = [["utility", 90 + pick(120)], ["late_fee", 20 + pick(50)], ["rent", 200 + pick(100)],
      ["credit", -pick(80)], ["add_on", 10 + pick(30)], ["adjustment", 30 + pick(45)]];
    const total = sum(lines.map(([, v]) => v));
    const payments = [pay("a", 90 + pick(120), 3, 1), pay("b", 60 + pick(80), 1, 2), pay("c", 10, 2, 3)];
    payments[2].amount = 1 + pick(total - payments[0].amount - payments[1].amount);
    if (n % 2) payments[1].turn = 3; // same report turn, earlier real date
    const sample = { lines, payments };
    samples.push(sample);
    await checkReaders(read, sample, reference(sample));
    income.push(portions(lines, reference(sample, true).cash));
  }
  assert.deepEqual(incomePortions(samples), income);
});

// MGT-236-AC4/AC6. Independent oracle for small bills: one slot per minor
// unit, marked with its receipt. A stack of kinds records each deduction in
// fill order. Keep the stack intact across a reversal and pop it for a cut.
test("generated histories keep every line in balance across all readers", async () => {
  const read = pages(), pick = random(195);
  const samples: Sample[] = [], expectedIncome: string[][] = [];
  for (let seed = 0; seed < 40; seed++) {
    const lines: Charges = [["utility", 10 + pick(10)], ["add_on", 2 + pick(5)], ["rent", 20 + pick(15)],
      ["late_fee", 2 + pick(4)], ["adjustment", 3]];
    const slots = lines.flatMap(([t, amount], line) => Array.from({ length: amount }, () => ({
      line, rank: order.indexOf(t), kind: t === "rent" ? "rent" as const : t === "utility" ? "utility" as const : "other" as const,
      payer: "",
    }))).sort((a, b) => a.rank - b.rank);
    const stack: BillHistory["current"] = [], receipts: BillHistory["receipts"] = [], payments: Pay[] = [];
    const vector = (selected: typeof slots) => lines.map((_, i) => selected.filter(s => s.line === i).length);
    function available() {
      const free = slots.filter(s => !s.payer);
      for (const { kind } of stack) {
        const i = free.findIndex(s => s.kind === kind);
        assert.ok(i >= 0);
        free.splice(i, 1);
      }
      return free;
    }
    for (let step = 0; step < 16; step++) {
      const free = available();
      const action = step < 6 ? ["raise", "pay", "cut", "raise", "reverse", "void"][step]
        : ["pay", "pay", "reverse", "raise", "cut", "void"][pick(6)];
      if (action === "reverse" && payments.length) {
        const [p] = payments.splice(pick(payments.length), 1);
        receipts.push({ id: p.id, reverse: true });
        for (const s of slots) if (s.payer === p.id) s.payer = "";
      } else if (action === "void") stack.length = 0;
      else if ((action === "cut" || !free.length) && stack.length) stack.length = pick(stack.length);
      else if (free.length) {
        const amount = 1 + pick(step ? free.length : free.length - 1);
        if (action === "raise") {
          for (const s of free.slice(0, amount)) stack.push({ kind: s.kind, amount: "1" });
        } else {
          const id = "p" + step;
          payments.push(pay(id, amount, 20 - step, step));
          receipts.push({ id, amount: String(amount), share: [...stack] });
          for (const s of free.slice(0, amount)) s.payer = id;
        }
      }
      const sample = { lines, payments: [...payments], history: { receipts: [...receipts], current: [...stack] } };
      const cash = new Map(payments.map(p => [p.id, vector(slots.filter(s => s.payer === p.id))]));
      const availableNow = available(), open = vector(availableNow), held = vector(slots.filter(s => !s.payer && !availableNow.includes(s)));
      const actual = placeBill(lineRows(lines), sample.history);
      assert.deepEqual(actual.open.map(Number), open);
      assert.deepEqual(actual.held.map(Number), held);
      assert.deepEqual([...actual.byAllocation].map(([id, v]) => [id, v.map(Number)]), [...cash]);
      for (const [i, [, total]] of lines.entries()) {
        assert.equal(open[i] + held[i] + sum([...cash.values()].map(a => a[i])), total);
      }
      await checkReaders(read, sample, { cash, open, held });
      samples.push(sample);
      expectedIncome.push(portions(lines, cash));
    }
  }
  assert.deepEqual(incomePortions(samples), expectedIncome);
});

// Exercise the migration's actual joins, first-send cutoff and event ordering.
// SQLite supplies numeric dates and JSON in place of PostgreSQL's casts and
// stored-share accessor. The database suite also exercises the accessor itself.
test("MGT-236-AC4: only receipts before the first send use report turn, even after withdrawal", () => {
  const sql = readFileSync("supabase/migrations/20261231235890_deposit_share_after_correction.sql", "utf8");
  const ctes = sql.slice(sql.indexOf("WITH versions AS MATERIALIZED"), sql.indexOf("SELECT jsonb_build_object('receipts'"));
  const order = sql.match(/jsonb_agg\(e.event (ORDER BY e.ordinary[^)]+)\)/)![1];
  const query = (ctes + "SELECT event FROM events e " + order)
    .replace(/(?:public|app)\./g, "").replaceAll("jsonb_build_object", "json_object")
    .replace("coalesce(b011_bill_share(x),'[]'::jsonb)", "json(coalesce(x.owner_share,'[]'))")
    .replace("c.amount_minor::text", "CAST(c.amount_minor AS TEXT)")
    .replace("(p_turns->>p.id::text)::date", "NULL")
    .replace(/\bp_org\b|\bp_invoice\b/g, "1").replace(/'infinity'|\bp_at\b/g, "999");
  const run = spawnSync("python3", ["-I", "-c", `
import json, sqlite3, sys
db = sqlite3.connect(':memory:')
db.executescript("""
CREATE TABLE invoices(org_id, id, lease_id, currency);
INSERT INTO invoices VALUES(1,1,1,'TWD');
CREATE TABLE deposit_settlement_records(org_id, lease_id, id, sent_version);
INSERT INTO deposit_settlement_records VALUES(1,1,1,3);
CREATE TABLE deposit_settlement_versions(org_id, settlement_id, version_no, sent_at);
INSERT INTO deposit_settlement_versions VALUES(1,1,1,1),(1,1,2,6),(1,1,3,9);
CREATE TABLE deposit_settlement_lines(org_id, settlement_id, version_no, source_invoice_id, id, removed_at, owner_share);
INSERT INTO deposit_settlement_lines VALUES(1,1,2,1,'x',NULL,'[{"kind":"utility","amount":"500"}]');
CREATE TABLE payments(org_id, id, lease_id, currency, status, is_deposit, confirmed_at, paid_on, bill_turn_on, report_month, ledger_transaction_id);
INSERT INTO payments VALUES
 (1,'A',1,'TWD','confirmed',0,2,1202,NULL,NULL,1),
 (1,'B',1,'TWD','confirmed',0,5,1128,NULL,NULL,2),
 (1,'C',1,'TWD','reversed',0,7,1110,NULL,NULL,3),
 (1,'D',1,'TWD','confirmed',0,10,1109,NULL,NULL,4),
 (1,'E',1,'TWD','reversed',0,3,1108,NULL,NULL,5);
CREATE TABLE payment_allocations(org_id, invoice_id, id, payment_id, amount_minor);
INSERT INTO payment_allocations SELECT 1,1,id,id,CASE id WHEN 'A' THEN 1200 WHEN 'B' THEN 20000 ELSE 100 END FROM payments;
CREATE TABLE ledger_transactions(org_id, reverses_transaction_id, created_at);
INSERT INTO ledger_transactions VALUES(1,3,8),(1,5,4);
""")
query = sys.stdin.read()
def read():
    return [json.loads(row[0]) for row in db.execute(query)]
first = read()
db.execute("UPDATE payments SET bill_turn_on=1203 WHERE id='B'")
print(json.dumps([first, read()]))
`], { input: query, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const [events, late]: [BillHistory["receipts"], BillHistory["receipts"]] = JSON.parse(run.stdout);
  assert.deepEqual(events.map(e => "reverse" in e ? "undo " + e.id : [e.id, e.share]), [
    ["B", []], ["A", []], ["C", [{ kind: "utility", amount: "500" }]], "undo C", ["D", []],
  ]);
  assert.deepEqual(late.map(e => e.id), ["A", "B", "C", "C", "D"]);
  const bill = placeBill(lineRows([["rent", 20000], ["utility", 1200], ["late_fee", 500]]),
    { receipts: events.slice(0, 2), current: [{ kind: "utility", amount: "500" }] });
  assert.deepEqual(bill.byAllocation.get("B")!.map(Number), [20000, 0, 0]);
  assert.deepEqual(bill.byAllocation.get("A")!.map(Number), [0, 700, 500]);
  assert.deepEqual(bill.open.map(Number), [0, 0, 0]);
});

test("MGT-236-AC4: the first send preserves income's original credit treatment and payment intervals", () => {
  const lines: Charges = [["rent", 20000], ["utility", 1200], ["credit", -200], ["adjustment", 500]];
  const payments = [pay("A", 1100, 2, 1), pay("B", 20000, 1, 2)];
  const history: BillHistory = { receipts: [
    { id: "B", amount: "20000", share: [] }, { id: "A", amount: "1100", share: [] },
  ], current: [{ kind: "other", amount: "400" }] };
  const rows = ["A utility 1100", "B rent 20000"];
  assert.deepEqual(incomePortions([{ lines, payments }, { lines, payments, history, ordinaryStarts: { B: 0, A: 20000 } }]), [rows, rows]);
  assert.deepEqual(placeBill(lineRows(lines), history).byAllocation.get("A")!.map(Number), [0, 1000, 0, 100]);
});
