import assert from "node:assert/strict";
import test from "node:test";
import type { Client } from "pg";
import { makeT } from "@/i18n";
import { calculateStatement } from "./statement-calculation";
import { buildSnapshot, reconcileSnapshot } from "./owner-net-ledger-rules";
import { buildStatementPdf } from "./pdf-docs";

// CALC-S1 / MGT-60-AC2, MGT-62-AC1…5. Exercise the existing calculator entry
// point on both sides of the regression, including real receipt attribution.
const n = BigInt;
const zero = n(0);
function expense(id: string, amount: string, day = "01", category = "repair", utility_run_id: string | null = null) {
  return { id, amount_minor: amount, incurred_on: "2095-01-" + day, category, status: "posted", property_id: "p", utility_run_id };
}
function utilityLine(run: string, id: string, amount: string, day = "01") {
  return expense(id, amount, day, "utility", run);
}
async function calculate({ rent = "0", direct = "0", utility = "0", other = "0", fee = "0", percent = false,
  expenses = [] as ReturnType<typeof expense>[], opening = "0", payouts = "0" } = {}) {
  const company = String(n(rent) + n(utility) + n(other));
  const payments = [
    {id:"company", property_id:"p", amount_minor:company, is_deposit:false},
    {id:"direct", property_id:"p", amount_minor:direct, is_deposit:false},
  ].filter(p => p.amount_minor !== "0");
  const client = {query: async (sql: string) => {
    if (sql.includes("FROM property_owners po")) return {rows:[{property_id:"p", currency:"USD", name:"Property"}]};
    if (sql.includes("FROM payments p JOIN leases")) return {rows:payments};
    if (sql.includes("current_user=session_user")) return {rows:[{authenticated:false,owner:true}]};
    if (sql.includes("FROM public.owner_statements")) return {rows:[{admitted:true,bypass:true,
      previous:{closing_balance_minor:opening},collectors:{company:"company",direct:"owner_direct"}}]};
    if (sql.includes("FROM payment_allocations a")) return {rows:payments.map(p => ({
      payment_id:p.id, amount_minor:p.amount_minor, prior_minor:"0",
      lines:p.id === "direct" ? [{charge_type:"rent",amount_minor:direct}] : [
        {charge_type:"rent",amount_minor:rent},{charge_type:"utility",amount_minor:utility},{charge_type:"add_on",amount_minor:other},
      ],
    }))};
    if (sql.includes("FROM expenses")) {
      // A missing projection must not get run IDs for free from the fixture.
      return {rows:sql.includes("utility_run_id") ? expenses : expenses.map(e => ({...e, utility_run_id:null}))};
    }
    if (sql.includes("FROM management_agreements")) return {rows:[percent
      ? {kind:"percent",percent_bp:1000} : {kind:"fixed",fixed_amount_minor:fee}]};
    if (sql.includes("FROM public.ledger_transactions")) return {rows:[{amount:payouts}]};
    throw new Error("Unexpected query");
  }} as unknown as Client;
  return calculateStatement(client,"org","owner","2095-01");
}

test("CALC-S1 / MGT-62-AC1: management fee has priority and direct rent is only a fee basis", async () => {
  const calc = await calculate({rent:"30",direct:"970",percent:true,expenses:[expense("a","90")]});
  assert.deepEqual([calc.fee,calc.expenseTotal,calc.closing],[n(30),zero,"0"],
    "deduction cap must stop at company rent even when the assessed fee alone exceeds it");
  assert.deepEqual(calc.feeOffset,{assessed:n(100),applied:n(30),open:n(70)});
  assert.equal(calc.expenses[0].open,n(90));
  const feeOnly = await calculate({rent:"25",fee:"100"});
  assert.deepEqual([feeOnly.fee,feeOnly.feeOffset.open,feeOnly.closing],[n(25),n(75),"0"]);
});

test("MGT-62-AC2: opening, owner receipts, other income and transfer reversals grant no capacity", async () => {
  const calc = await calculate({opening:"70",direct:"100",utility:"40",other:"5",fee:"20",payouts:"-55",expenses:[expense("a","10")]});
  assert.deepEqual([calc.fee,calc.expenseTotal,calc.closing],[zero,zero,"170"]);
  assert.deepEqual([calc.feeOffset.open,calc.expenses[0].open],[n(20),n(10)]);
  assert.equal((await calculate({rent:"50",fee:"70",payouts:"30"})).closing,"-30");
});

test("MGT-62-AC3 / MGT-27: oldest first, ID tie break, partial application, correction recomputed once", async () => {
  const facts = {fee:"20",expenses:[expense("a","80","02"),expense("c","60"),expense("b","40")]};
  const v1 = await calculate({...facts,rent:"100"});
  const v2 = await calculate({...facts,rent:"150"});
  const rows = (c: typeof v1) => c.expenses.map(e => [e.id,String(e.assessed),String(e.applied),String(e.open)]);
  assert.deepEqual(rows(v1),[["b","40","40","0"],["c","60","40","20"],["a","80","0","80"]]);
  assert.deepEqual(rows(v2),[["b","40","40","0"],["c","60","60","0"],["a","80","30","50"]]);
  assert.deepEqual([v1.closing,v2.closing,v2.expenseTotal,v2.grossExpenses],["0","0",n(130),n(180)]);
  const replay = await calculate({...facts,rent:"150"});
  assert.equal(replay.fingerprint,v2.fingerprint);
  const changed = await calculate({...facts,rent:"150",expenses:[expense("a","81","02"),...facts.expenses.slice(1)]});
  assert.equal(changed.closing,v2.closing);
  assert.notEqual(changed.fingerprint,v2.fingerprint);
});

test("MGT-62: exact assessed, applied and outstanding amounts beyond 2^53", async () => {
  const big = n("9007199254740993");
  const calc = await calculate({rent:String(big* n(2)),fee:String(big),expenses:[expense("a",String(big*n(2)+n(1)))]});
  assert.deepEqual([calc.fee,calc.expenseTotal,calc.expenses[0].open,calc.closing],[big,big,big+n(1),"0"]);
});

// Spec-Change: screens.md:217–226 / RD-02. Exercise S3 through the full S1 issue calculator.
for (const [r,u,o,f,x,y,applied,closing,open] of [
  ["0","500","0","0","500","0","500","0","0"],
  ["0","500","80","20","650","90","500","80","260"],
  ["300","100","70","60","250","120","340","70","30"],
]) {
  test(`MGT-60-AC2: R=${r}, U=${u}, O=${o} gives closing ${closing}, open ${open}`, async () => {
    const calc = await calculate({rent:r,utility:u,other:o,fee:f,expenses:[
      expense("x",x,"01","utility"),...(y === "0" ? [] : [expense("y",y,"02")]),
    ]});
    assert.deepEqual([calc.companyUtility,calc.companyOther,calc.other],[n(u),n(o),n(u)+n(o)]);
    assert.equal(calc.expenseTotal,n(applied));
    assert.equal(calc.closing,closing);
    assert.equal(calc.expenses.reduce((sum,e)=>sum+e.open,calc.feeOffset.open),n(open));
    const snapshot = buildSnapshot(calc.netInput,{currency:"USD",statementId:"s",periodStart:calc.start,
      periodEnd:calc.end,calculationFingerprint:calc.fingerprint,calculationPolicy:calc.calculationPolicy});
    assert.equal(reconcileSnapshot(snapshot),true);
    assert.equal(snapshot.calculation_policy,"calc-s3-v1");
    assert.deepEqual([snapshot.management_fee_minor,snapshot.expenses_minor,snapshot.closing_minor],
      [r === "0" ? "0" : f,applied,closing]);
  });
}

// CALC-S1 (d) / MGT-62-AC3. The two positives tie on date, so a precedes b
// even when the query returns b first and the credit last.
for (const [rent, applied, open] of [["0","30000","50000"], ["20000","50000","30000"]]) {
  test(`CALC-S1 (d): net one utility run before using R=${rent}`, async () => {
    const calc = await calculate({rent, expenses:[
      utilityLine("run","b","5000"), utilityLine("run","a","75000"), utilityLine("run","c","-30000"),
    ]});
    assert.deepEqual([calc.closing, calc.expenses.reduce((sum,e) => sum + e.open, zero)], ["0", n(open)]);
    assert.deepEqual([calc.grossExpenses, calc.expenseTotal], [n(50000), n(rent)]);
    assert.deepEqual(calc.expenses.map(e => [e.id, e.assessed, e.applied, e.open]), [
      ["a", n(75000), n(applied), n(open) - n(5000)],
      ["b", n(5000), zero, n(5000)],
      ["c", n(-30000), n(-30000), zero],
    ]);
  });
}

test("CALC-S1 (d): multiple credits in excess stay exact and cannot pay a repair", async () => {
  const big = n("9007199254740993");
  // Neither credit covers the bill alone. Together they exceed it by 50.
  const gap = -big + n(10);
  const calc = await calculate({rent:"20", expenses:[
    utilityLine("run","a",String(big)), utilityLine("run","b","-60"),
    utilityLine("run","c",String(gap)), expense("d","60"),
  ]});
  assert.deepEqual([calc.grossExpenses, calc.expenseTotal, calc.closing], [n(10), n(-30), "50"]);
  assert.deepEqual(calc.expenses.map(e => [e.applied, e.open]), [
    [big, zero], [n(-60), zero], [gap, zero], [n(20), n(40)],
  ]);
});

test("CALC-S1 (d): excess cannot cross runs even when the other bill is older", async () => {
  const calc = await calculate({expenses:[
    utilityLine("A","c","40","02"), utilityLine("A","d","-90","02"),
    utilityLine("B","a","100"), utilityLine("B","b","-10"),
  ]});
  assert.deepEqual([calc.expenseTotal, calc.closing], [n(-50), "50"]);
  assert.deepEqual(calc.expenses.map(e => [e.id, e.applied, e.open]), [
    ["a", n(10), n(90)], ["b", n(-10), zero], ["c", n(40), zero], ["d", n(-90), zero],
  ]);
});

test("RD-02 / MGT-62: credit spans dates, then rent pays the fee and remaining utility before the repair", async () => {
  const calc = await calculate({rent:"35", fee:"10", expenses:[
    utilityLine("run","a","50","03"), expense("repair","20","02"),
    utilityLine("run","z","5"), utilityLine("run","gap","-15","04"),
  ]});
  assert.deepEqual([calc.fee, calc.expenseTotal, calc.closing], [n(10), n(25), "0"]);
  assert.deepEqual(calc.expenses.map(e => [e.id, e.applied, e.open]), [
    ["z", n(5), zero], ["a", n(35), n(15)], ["gap", n(-15), zero], ["repair", zero, n(20)],
  ]);
});

test("CALC-S1 (d): relinking an expense changes the fingerprint even with identical offsets", async () => {
  const linked = (run: string) => calculate({expenses:[utilityLine(run,"a","40")]});
  const first = await linked("A"), second = await linked("B");
  assert.equal(first.closing, second.closing);
  assert.notEqual(first.fingerprint, second.fingerprint);
});

// Synthetic unlinked negatives exercise r1 behavior. The database requires
// a utility_run_id on every negative expense (expenses_amount_minor_chk).
test("CALC-S1 (d): a signed expense without a run stays signed and cannot pay another expense", async () => {
  const calc = await calculate({rent:"20",expenses:[expense("a","-90","01","utility"),expense("b","40","02")]});
  assert.deepEqual([calc.grossExpenses,calc.expenseTotal,calc.closing],[n(-50),n(-70),"90"]);
  assert.deepEqual(calc.expenses.map(e=>[e.applied,e.open]),[[n(-90),zero],[n(20),n(20)]]);
});

test("CALC-S1 (d): existing owner credit survives without rent and in excess of other expenses", async () => {
  const only = await calculate({expenses:[expense("a","-90","01","utility")]});
  assert.deepEqual([only.expenseTotal,only.closing],[n(-90),"90"]);
  const mixed = await calculate({rent:"40",expenses:[expense("a","40"),expense("b","-90","02","utility")]});
  assert.deepEqual([mixed.expenseTotal,mixed.closing],[n(-50),"90"]);
});

test("MGT-60-AC1: PDF hides zero links, preserves legacy rendering and signs S1 credits", async () => {
  const t = makeT("en");
  const calc = await calculate({expenses:[expense("a","-90","01","utility")]});
  assert.equal(calc.calculationPolicy,"calc-s3-v1");
  const render = (calculationPolicy:string|null) => buildStatementPdf({id:"s",orgId:"org",ownerName:"Owner",currency:"USD",periodStart:"2095-01-01",
    periodEnd:"2095-01-31",opening:0,rent:0,other:0,fee:0,expenses:-90,payouts:0,closing:90,
    lines:[{lineType:"expense",amount:0,description:"hidden"},{lineType:"expense",amount:-90,description:"credit"}],
    addresses:[],audience:"owner",calculationPolicy},"en","gregorian",t);
  for (const [policy,amount] of [[null,"$0.90"],["calc-s1-v1","−$0.90"],[calc.calculationPolicy,"$0.90"]] as const) { // Spec-Change: MGT-213-AC6 (2026-12-24) — in today's report a cost that comes back adds.
    const rows = render(policy).blocks.flatMap(b => b.kind === "rows" ? b.rows : []);
    assert.equal(rows.some(r=>r.label === "hidden"),false);
    const expenseLabel = policy === "calc-s3-v1" ? t("i_stmt_advances") : t("i_expenses");
    for (const label of [expenseLabel,"credit"]) assert.ok(rows.some(r=>r.label === label && r.value === amount));
  }
});

test("MGT-27 / RD-02: equal totals still bind category, date, ID and the U/O split", async () => {
  const facts = { rent:"50", utility:"40", other:"10", expenses:[expense("a","10")] };
  const first = await calculate(facts);
  for (const change of [
    { expenses:[expense("a","10","01","maintenance")] },
    { expenses:[expense("a","10","02")] },
    { expenses:[expense("b","10")] },
    { utility:"39", other:"11" },
  ]) {
    const current = await calculate({ ...facts, ...change });
    assert.equal(current.closing, first.closing);
    assert.notEqual(current.fingerprint, first.fingerprint);
  }
});

test("MGT-62-AC3: a correction with a recategorized expense can use U, without changing v1", async () => {
  const facts = { rent:"20", utility:"50", other:"10", expenses:[expense("a","60")] };
  const original = await calculate(facts);
  const correction = await calculate({ ...facts, expenses:[expense("a","60","01","utility")] });
  assert.notEqual(correction.fingerprint, original.fingerprint);
  assert.deepEqual([original.closing,original.expenses[0].open], ["60",n(40)]);
  assert.deepEqual([correction.closing,correction.expenses[0].open], ["20",zero]);
  assert.deepEqual([correction.expenses[0].fromUtility,correction.expenses[0].fromRent], [n(50),n(10)]);
});
