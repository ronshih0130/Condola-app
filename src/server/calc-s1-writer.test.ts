import assert from "node:assert/strict";
import test from "node:test";
import type { Client } from "pg";
import { calculateStatement } from "./statement-calculation";
import { appendStatementOffsets } from "./statement-offset-history";

// CALC-S1 / MGT-27: the private offset-history writer. Kept apart from
// calc-s1.test.ts so the calculator regression there also loads on the pre-S1 tree.
const n = BigInt;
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

test("CALC-S1 / MGT-27: a zero fee is still written on issue and correction, even in a vacant month", async () => {
  const feeOnly = [{expense_id: null, assessed_minor: "0", applied_minor: "0"}];
  for (const rent of ["1000", "0"]) {
    const writes: unknown[] = [];
    const client = {query: async (sql: string, params: unknown[]) => {
      if (sql.includes("INSERT INTO app.owner_statement_offsets")) {
        writes.push([params[2], JSON.parse(String(params[3]))]);
      }
      return {rowCount: 1};
    }} as unknown as Client;
    const calc = await calculate({rent});
    await appendStatementOffsets(client, "statement", null, calc);
    await appendStatementOffsets(client, "statement", "v2", calc);
    assert.deepEqual(writes, [[null, feeOnly], ["v2", feeOnly]]);
  }
});

test("CALC-S1 / MGT-27: append exact sources together only after admission and restore the role on a short write", async () => {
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
