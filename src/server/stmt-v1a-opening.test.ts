import assert from "node:assert/strict";
import test from "node:test";
import type { Client } from "pg";
import { calculateStatement } from "./statement-calculation";
import { FlowError } from "./errors";

const previous = { id: "prior", version: "42", version_id: "v2", closing_balance_minor: "9007199254740993" };
type Prior = Omit<typeof previous, "closing_balance_minor"> & { closing_balance_minor: string | null };
function fixture(prior: Prior | null, { admitted = true, stillAdmitted = true, bypass = true } = {}) {
  const sqls: string[] = [];
  const client = { query: async (sql: string, args: unknown[] = []) => {
    sqls.push(sql);
    if (sql.includes("FROM property_owners po")) return {rows:[{property_id:"p",ownership_id:"o",effective_from:"2095-01-01",effective_to:null,currency:"USD",name:"Synthetic",owner_version:"1",property_version:"1"}]};
    if (sql.includes("FROM payments p JOIN leases") || sql.includes("FROM management_agreements")) return {rows:[]};
    if (sql.includes("FROM expenses")) return {rows:[{id:"e",version:"1",amount_minor:"2",description:"Fixture",category:"other",property_id:"p",status:"approved",incurred_on:"2095-12-10",ticket_id:null}]};
    if (sql.includes("current_user=session_user")) return {rows:[{authenticated:true,owner:false,admitted}]};
    if (sql.includes("FROM public.owner_statements")) {
      assert.match(sql,/app\.b014_statement_versions/);
      // Spec-Change: CALC-1 (CoS 2026-12-10, Design reading CALC-1) — same opening scope, plus selected receipt IDs.
      assert.deepEqual(args,["org","owner","USD","2095-12-01",true,[]]);
      assert.match(sql,/rolbypassrls/);
      return {rows:[{admitted:stillAdmitted,bypass,previous:stillAdmitted && bypass ? prior : null,collectors:{}}]};
    }
    // Spec-Change: CALC-S1. Preserve signed subtraction with a payout. No rent funds the expense.
    if (sql.includes("FROM public.ledger_transactions")) return {rows:[{amount:"2"}]};
    if (/^(SAVEPOINT |RELEASE SAVEPOINT |SET LOCAL ROLE )/.test(sql)) return {rows:[]};
    throw new Error("Unexpected statement query: "+sql);
  }} as unknown as Client;
  return { client, sqls };
}

test("STMT-V1a: exact opening and closing, including prior version identity in fingerprint", async () => {
  const first = fixture(previous);
  const calc = await calculateStatement(first.client,"org","owner","2095-12");
  assert.equal(calc.opening,"9007199254740993");
  assert.deepEqual([calc.grossExpenses, calc.expenseTotal, calc.payouts], [BigInt(2),BigInt(0),BigInt(2)]);
  assert.equal(calc.closing,"9007199254740991");
  const changed = await calculateStatement(fixture({...previous,version_id:"v3"}).client,"org","owner","2095-12");
  assert.equal(changed.opening,calc.opening);
  assert.notEqual(changed.fingerprint,calc.fingerprint,"even an equal-amount correction invalidates the preview");
  assert.ok(first.sqls.indexOf("SET LOCAL ROLE NONE") < first.sqls.findIndex(s=>s.includes("FROM public.owner_statements")));
  assert.ok(first.sqls.indexOf("SET LOCAL ROLE authenticated") > first.sqls.findIndex(s=>s.includes("FROM public.owner_statements")));
});

test("STMT-V1a: base fallback and first period use exact integers", async () => {
  const base = await calculateStatement(fixture({...previous,version_id:"base",closing_balance_minor:"5"}).client,"org","owner","2095-12");
  assert.equal(base.opening,"5");
  assert.equal(base.closing,"3");
  const first = await calculateStatement(fixture(null).client,"org","owner","2095-12");
  assert.equal(first.previous,null);
  assert.equal(first.opening,"0");
  assert.equal(first.closing,"-2");
});

test("STMT-V1a: denied scope never reads history; changed admission restores role and refuses", async () => {
  const denied = (e: unknown) => e instanceof FlowError && e.key === "errors.forbidden";
  const notAdmitted = fixture(previous,{admitted:false});
  await assert.rejects(()=>calculateStatement(notAdmitted.client,"org","owner","2095-12"),denied);
  assert.ok(!notAdmitted.sqls.some(s=>s.includes("FROM public.owner_statements") || s === "SET LOCAL ROLE NONE"));
  const revoked = fixture(previous,{stillAdmitted:false});
  await assert.rejects(()=>calculateStatement(revoked.client,"org","owner","2095-12"),denied);
  assert.equal(revoked.sqls.at(-1),"SET LOCAL ROLE authenticated");
});

test("STMT-V1a: a login that RLS still filters refuses instead of a false zero opening", async () => {
  const filtered = fixture(previous,{bypass:false});
  await assert.rejects(()=>calculateStatement(filtered.client,"org","owner","2095-12"),(e: unknown) => e instanceof FlowError && e.key === "errors.generic");
  assert.equal(filtered.sqls.at(-1),"SET LOCAL ROLE authenticated");
});

test("V1B-R3 / MGT-25 D8: a selected correction without matching detail cannot supply an opening", async () => {
  // The accounting query retains the selected identity even on refusal.
  const missing = fixture({ ...previous, closing_balance_minor: null });
  await assert.rejects(calculateStatement(missing.client, "org", "owner", "2095-12"),
    { key: "errors.statementPreviewChanged" });
  const complete = fixture(previous);
  await calculateStatement(complete.client, "org", "owner", "2095-12");
  const read = complete.sqls.findIndex(sql => sql.includes("FROM public.owner_statements"));
  assert.deepEqual(missing.sqls, complete.sqls.slice(0, read + 2), "restore the role exactly as on success, then stop");
  assert.match(missing.sqls[read], /FROM app\.owner_statement_details d[\s\S]*d\.version_id=v\.id/);
});
