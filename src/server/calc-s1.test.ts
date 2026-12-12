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
function expense(id: string, amount: string, day = "01", category = "repair") {
  return { id, amount_minor: amount, incurred_on: "2095-01-" + day, category, status: "posted", property_id: "p" };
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
    if (sql.includes("FROM expenses")) return {rows:expenses};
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

// The plan's three examples at S1. U + O still enters closing, neither funds deductions.
for (const [r,u,o,f,x,y,applied,closing,open] of [
  ["0","500","0","0","500","0","0","500","500"],
  ["0","500","80","20","650","90","0","580","760"],
  ["300","100","70","60","250","120","240","170","130"],
]) {
  test(`MGT-60-AC2: R=${r}, U=${u}, O=${o} gives closing ${closing}, open ${open}`, async () => {
    const calc = await calculate({rent:r,utility:u,other:o,fee:f,expenses:[
      expense("x",x,"01","utility"),...(y === "0" ? [] : [expense("y",y,"02")]),
    ]});
    assert.equal(calc.expenseTotal,n(applied));
    assert.equal(calc.closing,closing);
    assert.equal(calc.expenses.reduce((sum,e)=>sum+e.open,calc.feeOffset.open),n(open));
    const snapshot = buildSnapshot(calc.netInput,{currency:"USD",statementId:"s",periodStart:calc.start,
      periodEnd:calc.end,calculationFingerprint:calc.fingerprint});
    assert.equal(reconcileSnapshot(snapshot),true);
    assert.deepEqual([snapshot.management_fee_minor,snapshot.expenses_minor,snapshot.closing_minor],
      [r === "0" ? "0" : f,applied,closing]);
  });
}

test("CALC-S1 (d): a signed utility expense stays signed even in excess and cannot fund a deduction", async () => {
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

test("CALC-S1 / MGT-27: append exact sources together only after admission and restore the role on a short write", async () => {
  // Load here so the calculator regression also runs against the pre-S1 tree.
  const { appendStatementOffsets } = await import("./statement-offset-history");
  const calc = await calculate({rent:"20",fee:"10",expenses:[expense("a","9007199254740993"),expense("b","5")]});
  const trace: string[] = [];
  let admitted = false, count = 3;
  const client = {query: async (sql:string, params:unknown[]) => {
    trace.push(sql.trim());
    if (sql.includes("current_user = 'authenticated'")) return {rowCount:admitted ? 1 : 0};
    if (sql.includes("INSERT INTO app.owner_statement_offsets")) {
      assert.deepEqual(params.slice(0,3),["org","statement","version"]);
      assert.deepEqual(JSON.parse(String(params[3])),[
        {expense_id:null,assessed_minor:"10",applied_minor:"10"},
        {expense_id:"a",assessed_minor:"9007199254740993",applied_minor:"10"},
        {expense_id:"b",assessed_minor:"5",applied_minor:"0"},
      ]);
      return {rowCount:count};
    }
    return {rowCount:null};
  }} as unknown as Client;
  const write = () => appendStatementOffsets(client,"statement","version",calc);
  await assert.rejects(write,{key:"errors.forbidden"});
  assert.equal(trace.length,1);
  admitted = true;
  await write();
  assert.deepEqual(trace.slice(-5,-2),["SAVEPOINT statement_offset_role","RELEASE SAVEPOINT statement_offset_role","SET LOCAL ROLE NONE"]);
  assert.match(trace.at(-2)!,/^INSERT INTO app\.owner_statement_offsets/);
  assert.equal(trace.at(-1),"SET LOCAL ROLE authenticated");
  count = 2;
  await assert.rejects(write,{key:"errors.statementPreviewChanged"});
  assert.equal(trace.at(-1),"SET LOCAL ROLE authenticated");
});

test("MGT-60-AC1: PDF hides zero links, preserves legacy rendering and signs S1 credits", async () => {
  const t = makeT("en");
  const calc = await calculate({expenses:[expense("a","-90","01","utility")]});
  assert.equal(calc.calculationPolicy,"calc-s1-v1");
  const render = (calculationPolicy:string|null) => buildStatementPdf({id:"s",orgId:"org",ownerName:"Owner",currency:"USD",periodStart:"2095-01-01",
    periodEnd:"2095-01-31",opening:0,rent:0,other:0,fee:0,expenses:-90,payouts:0,closing:90,
    lines:[{lineType:"expense",amount:0,description:"hidden"},{lineType:"expense",amount:-90,description:"credit"}],
    addresses:[],audience:"owner",calculationPolicy},"en","gregorian",t);
  for (const [policy,amount] of [[null,"$0.90"],[calc.calculationPolicy,"−$0.90"]] as const) {
    const rows = render(policy).blocks.flatMap(b => b.kind === "rows" ? b.rows : []);
    assert.equal(rows.some(r=>r.label === "hidden"),false);
    for (const label of [t("i_expenses"),"credit"]) assert.ok(rows.some(r=>r.label === label && r.value === amount));
  }
});
