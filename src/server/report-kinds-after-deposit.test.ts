import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import type { Client } from "pg";
import { INCOME_REPORT_POPULATION_SQL } from "./b3-income-report";
import { confirmPlanOn } from "./mgt195-confirm-plan";
import { calculateStatement } from "./statement-calculation";
import { reportChargeRows } from "./report-charge-rows";

// MGT-236-AC6 / MGT-195-AC1. A reduction can leave rent open behind cash
// already on electricity. The confirmation preview must show those holes.
test("the open charges in the payment preview follow the sent deduction at each receipt", async () => {
  const preview = async (balance: number, settled: number, receipts: [number, number][]) => {
    const cents = (amount: number) => String(amount * 100);
    const history = receipts.map(([amount, reserved]) => ({ amount: cents(amount), settled: cents(reserved) }));
    const rows = ["rent", "utility"].map((charge_type, i) => ({ invoice: "bill", charge_type,
      amount: cents(i ? 1200 : 20000), description: charge_type, settled: cents(settled), history }));
    const client = { query: async () => ({ rows }) } as unknown as Client;
    const plan = await confirmPlanOn(client, "org", { id: "payment", amount_minor: cents(balance) },
      [{ id: "bill", balance_minor: cents(balance) }]);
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
    if (sql.includes("FROM property_owners po")) return { rows: [{ property_id: "home", currency: "TWD", name: "Home" }] };
    if (sql.includes("FROM payments p JOIN leases")) return { rows: payments };
    if (sql.includes("current_user=session_user")) return { rows: [{ authenticated: false, owner: true }] };
    if (sql.includes("FROM public.owner_statements")) return { rows: [{ admitted: true, bypass: true, previous: null,
      collectors: { a: "company", z: "company" }, settled: { entries, back: [] }, bills: { bill: history } }] };
    if (sql.includes("FROM payment_allocations a")) return { rows: payments.map(p => ({
      id: p.id, payment_id: p.id, amount_minor: p.amount_minor, invoice_id: "bill", lines,
      prior_minor: p.id === "a" ? "2020000" : "2000000",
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

// Exercise the report's actual allocation arithmetic in memory, like
// b3-income-report-waterfall.test.ts. Only the settlement lookup is a stub.
test("MGT-236-AC6: only the cash reaches the income report, on the uncovered line", () => {
  const sql = INCOME_REPORT_POPULATION_SQL;
  const ranges = sql.slice(sql.indexOf("allocation_ranges AS ("), sql.indexOf(", classified_portions AS ("))
    .replaceAll("app.deposit_settled_before", "deposit_settled_before").replaceAll("::uuid", "");
  const run = spawnSync("python3", ["-c", `
import sqlite3, sys
db = sqlite3.connect(':memory:')
db.create_function('greatest', -1, max)
db.create_function('least', -1, min)
settled = {'down': [2000000, 1900000], 'up': [1800000, 1950000], 'steady': [2000000], 'none': [0]}
db.create_function('deposit_settled_before', 3, lambda org, bill, at: settled[bill][at-1] if at else max(settled[bill]))
db.executescript("""
CREATE TABLE allocation_inputs AS
 SELECT 'down' invoice_id, 'TWD' currency, 1 turn, 1 paid_on, 1 confirmed_at, 'z' source_id, 'z' allocation_id, 120000 allocated_amount
 UNION ALL SELECT 'down','TWD',1,1,2,'a','a',100000
 UNION ALL SELECT 'steady','TWD',1,1,1,'b','b',120000
 UNION ALL SELECT 'none','TWD',1,1,1,'c','c',120000
 UNION ALL SELECT 'up','TWD',1,1,1,'d','d',100000
 UNION ALL SELECT 'up','TWD',1,1,2,'e','e',70000;
CREATE TABLE line_inputs AS
 SELECT DISTINCT invoice_id, 'rent' line_id, 'rent' charge_type, 1 line_no, 'rent' item, 2000000 line_amount FROM allocation_inputs
 UNION ALL SELECT DISTINCT invoice_id,'utility','utility',2,'utility',120000 FROM allocation_inputs;
""")
for row in db.execute('WITH ' + sys.stdin.read() +
    ' SELECT source_id, charge_type, amount FROM portions WHERE amount > 0 ORDER BY source_id', {'1': 'org'}):
    print(*row)
`], { input: ranges, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.stdout.trim().split("\n"), [
    "a rent 100000", "b utility 120000", "c rent 120000", "d rent 100000", "e utility 70000", "z utility 120000",
  ]);
});

test("MGT-236-AC6: a backdated receipt follows the correction and electricity precedes an add-on", () => {
  const sql = INCOME_REPORT_POPULATION_SQL;
  const ranges = sql.slice(sql.indexOf("allocation_ranges AS ("), sql.indexOf(", classified_portions AS ("))
    .replaceAll("app.deposit_settled_before", "deposit_settled_before").replaceAll("::uuid", "");
  const run = spawnSync("python3", ["-c", `
import sqlite3, sys
db = sqlite3.connect(':memory:')
db.create_function('greatest', -1, max)
db.create_function('least', -1, min)
db.create_function('deposit_settled_before', 3, lambda org, bill, at: 20000 if at is None else 0 if bill == 'removed' else [20000,19000,19200][at-1])
db.executescript("""
CREATE TABLE allocation_inputs AS
 SELECT 'bill' invoice_id, 'TWD' currency, 3 turn, 3 paid_on, 1 confirmed_at, 'z' source_id, 'z' allocation_id, 800 allocated_amount
 UNION ALL SELECT 'bill','TWD',2,2,2,'a','a',1400
 UNION ALL SELECT 'bill','TWD',1,1,3,'b','b',300
 UNION ALL SELECT 'removed','TWD',2,2,1,'x','x',1000
 UNION ALL SELECT 'removed','TWD',1,1,2,'y','y',500;
CREATE TABLE line_inputs AS
 SELECT 'bill' invoice_id, 'rent' line_id, 'rent' charge_type, 1 line_no, 'rent' item, 20000 line_amount
 UNION ALL SELECT 'bill','addon','add_on',2,'parking',500
 UNION ALL SELECT 'bill','utility','utility',3,'power',1400
 UNION ALL SELECT 'bill','credit','credit',4,'沖銷電費',-200
 UNION ALL SELECT 'removed','extra','add_on',1,'parking',500
 UNION ALL SELECT 'removed','power','utility',2,'power',1000;
""")
for row in db.execute('WITH ' + sys.stdin.read() +
    ' SELECT source_id, charge_type, amount FROM portions WHERE amount > 0 ORDER BY source_id, charge_type', {'1':'org'}):
    print(*row)
`], { input: ranges, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.stdout.trim().split("\n"), [
    "a rent 1000", "a utility 400", "b add_on 300", "x utility 1000", "y add_on 500", "z utility 800",
  ]);
});
