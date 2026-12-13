import assert from "node:assert/strict";
import test from "node:test";
import type { Client } from "pg";
import { calculateStatement } from "./statement-calculation";
import { FlowError } from "./errors";
import { buildSnapshot } from "./owner-net-ledger-rules";
import { buildStatementPdf } from "./pdf-docs";
import { makeT } from "@/i18n";
import { ownerSettlement, ownerSettlementBig, statementPeriodNet, statementPeriodNetBig, statementSignedMoney, moneyLabel, signedMoney } from "./statement-format";

const big = "9007199254740993";
function fixture({ directCollector = "owner_direct", missingCollector = false, fee = false, includeDirect = true, directCharges = [{charge_type:"rent",amount_minor:"1000"}] } = {}) {
  const payments = [
    { id:"company", amount_minor:big, is_deposit:false },
    ...(includeDirect ? [{ id:"direct", amount_minor:directCharges.reduce((sum,line)=>sum+BigInt(line.amount_minor),BigInt(0)).toString(), is_deposit:false }] : []),
    { id:"deposit", amount_minor:"2000", is_deposit:true },
  ];
  const client = { query: async (sql:string, args:unknown[] = []) => {
    if (sql.includes("FROM property_owners po")) return {rows:[{property_id:"p",ownership_id:"o",effective_from:"2095-01-01",effective_to:null,currency:"USD",name:"Fixture",owner_version:"1",property_version:"1"}]};
    if (sql.includes("FROM payments p JOIN leases")) {
      assert.match(sql,/p\.is_deposit/);
      return {rows:payments.map(p=>({...p,property_id:"p",property_name:"Fixture",version:"1",status:"confirmed",paid_on:"2095-12-01"}))};
    }
    if (sql.includes("FROM payment_allocations a")) return {rows:[{id:args[0],version:"1",amount_minor:payments.find(p=>p.id===args[0])!.amount_minor,invoice_id:args[0],invoice_version:"1",invoice_status:"paid"}]};
    if (sql.includes("FROM invoice_lines WHERE")) return {rows:
      (args[0]==="direct" ? directCharges : [{charge_type:"rent",amount_minor:payments.find(p=>p.id===args[0])!.amount_minor}])
        .map((line,index)=>({id:`${args[0]}:${index}`,version:"1",...line,description:line.charge_type,service_period:null,quantity:"1",unit_amount_minor:"1"}))};
    if (sql.includes("FROM expenses")) {
      assert.doesNotMatch(sql,/repair_cost_on_statement/);
      return {rows:[{id:"e",version:"1",amount_minor:"101",description:"Repair",category:"other",property_id:"p",status:"approved",incurred_on:"2095-12-10",ticket_id:"open"}]};
    }
    if (sql.includes("FROM management_agreements")) return {rows:fee ? [{
      id:"rule",agreement_id:"agreement",agreement_version:"1",version:"1",kind:"percent",hybrid_mode:null,
      percent_bp:1000,fixed_amount_minor:null,minimum_minor:null,name:"Fixture fee",
    }] : []};
    if (sql.includes("current_user=session_user")) return {rows:[{authenticated:false,owner:true,admitted:false}]};
    if (sql.includes("FROM public.owner_statements")) return {rows:[{admitted:true,bypass:true,previous:null,collectors:{company:"company",...(missingCollector ? {} : {direct:directCollector}),deposit:"company"}}]};
    if (sql.includes("FROM public.ledger_transactions")) return {rows:[{amount:"-300"}]};
    throw new Error("Unexpected statement query: "+sql);
  }} as unknown as Client;
  return client;
}
test("CALC-1 / CALC-RPR (MGT-25, MGT-60-AC3): same exact facts exclude direct and deposit rent, include open repair and signed reversal", async()=>{
  const calc = await calculateStatement(fixture(),"org","owner","2095-12");
  assert.equal(String(calc.rent),big);
  assert.equal(String(calc.expenseTotal),"101");
  assert.equal(String(calc.payouts),"-300");
  assert.equal(calc.closing,"9007199254741192");
  assert.equal(calc.directRent,BigInt(1000));
  assert.deepEqual(calc.payments[2].allocations[0].attributed,{rent:BigInt(0),utility:BigInt(0),deposit:BigInt(2000),other:BigInt(0)});
  assert.equal(calc.propertyAmounts[0].rent,BigInt(big));
  const snapshot=buildSnapshot({opening:BigInt(calc.opening),companyRent:calc.rent,directRent:calc.directRent,
    otherIncome:calc.other,managementFee:calc.fee,expenses:calc.expenseTotal,payouts:calc.payouts,prepayDraws:BigInt(0)},
    {currency:calc.currency,periodStart:calc.start,periodEnd:calc.end,statementId:"fixture",calculationFingerprint:calc.fingerprint});
  assert.equal(snapshot.closing_minor,calc.closing);
  assert.equal(snapshot.company_rent_minor,big);
  assert.equal(snapshot.direct_rent_minor,"1000");
});
test("CALC-1: negative payout remains visible and increases the period net",()=>{
  const figures = ownerSettlement({opening:0,rent:0,other:0,fee:0,expenses:0,payouts:-300,closing:300});
  assert.equal(figures.payouts,-300);
  assert.equal(statementPeriodNet(figures),300);
  assert.equal(statementSignedMoney(figures.payouts,"TWD","zh-TW"),"−NT$3");
});


test("CALC-1: exact statement formatting and PDF payout row retain original typography",()=>{
  const figures=ownerSettlementBig({opening:"0",rent:big,other:"0",fee:"0",expenses:"0",payouts:"-300",closing:"9007199254741293"});
  assert.equal(statementPeriodNetBig(figures),BigInt("9007199254741293"));
  assert.equal(statementSignedMoney(big,"USD","en"),"$90,071,992,547,409.93");
  assert.equal(statementSignedMoney(big,"TWD","zh-TW"),"NT$90,071,992,547,410");
  assert.equal(statementSignedMoney("-300","TWD","zh-TW"),"−NT$3");
  assert.equal(moneyLabel(big," USD ","en"),"$90,071,992,547,409.93");
  assert.equal(signedMoney("-300","TWD","zh-TW",false),"-NT$3");
  assert.equal(signedMoney("-300","TWD","zh-TW",true),"−NT$3");
  assert.equal(signedMoney("0","TWD","zh-TW",false),"NT$0");
  assert.equal(signedMoney("0","TWD","zh-TW",true),"NT$0");
  const t=makeT("en");
  const pdf=buildStatementPdf({id:"fixture",orgId:"org",ownerName:"Owner",currency:"USD",
    periodStart:"2095-12-01",periodEnd:"2095-12-31",...figures,
    lines:[{lineType:"rent",description:"Rent",amount:big}],addresses:[],audience:"owner"},"en","gregorian",t);
  const rows=pdf.blocks.flatMap(block=>block.kind==="rows" ? block.rows : []);
  assert.ok(rows.some(row=>row.label===t("i_payouts") && row.value==="−$3.00"));
  assert.ok(rows.some(row=>row.label===t("i_stmt_closing") && row.value==="$90,071,992,547,412.93"));
  assert.ok(rows.some(row=>row.label==="Rent" && row.value==="$90,071,992,547,409.93"));
  assert.throws(()=>ownerSettlementBig({...figures,rent:Number(big)}),/Unsafe statement amount/);
});

test("CALC-1: exact registered-rent fee basis, collector fingerprint, and no silent fallback",async()=>{
  const direct=await calculateStatement(fixture({fee:true}),"org","owner","2095-12");
  const company=await calculateStatement(fixture({fee:true,directCollector:"company"}),"org","owner","2095-12");
  // Both registered rent sources still form the unchanged B014 fee basis; deposit does not.
  assert.equal(direct.fee,BigInt("900719925474199"));
  assert.equal(company.fee,direct.fee);
  assert.equal(BigInt(company.closing)-BigInt(direct.closing),BigInt(1000));
  assert.notEqual(company.fingerprint,direct.fingerprint);
  await assert.rejects(()=>calculateStatement(fixture({missingCollector:true}),"org","owner","2095-12"),
    (e:unknown)=>e instanceof FlowError && e.key==="errors.statementPreviewChanged");
});

test("CALC-1b / MGT-60-AC2/AC3: mixed owner-direct allocations cannot increase payable",async()=>{
  const baseline=await calculateStatement(fixture({includeDirect:false}),"org","owner","2095-12");
  const directCharges=[{charge_type:"rent",amount_minor:"10000"},{charge_type:"utility",amount_minor:"500"}];
  const direct=await calculateStatement(fixture({directCharges}),"org","owner","2095-12");
  assert.equal(BigInt(direct.closing)-BigInt(baseline.closing),BigInt(0));
  assert.equal(direct.directRent,BigInt(10000));
  assert.equal(direct.rent,baseline.rent);
  assert.equal(direct.other,baseline.other);
  assert.equal(direct.propertyAmounts[0].utility,BigInt(0));
  const nonRent=[...directCharges,{charge_type:"add_on",amount_minor:"250"}];
  const withOther=await calculateStatement(fixture({directCharges:nonRent}),"org","owner","2095-12");
  assert.equal(withOther.closing,baseline.closing);
  assert.equal(withOther.other,BigInt(0));
  assert.equal(withOther.directRent,BigInt(10000));
  assert.equal(withOther.propertyAmounts[0].other,BigInt(0));
  assert.equal(withOther.payments.find(p=>p.id==="direct")?.allocations[0].attributed.other,BigInt(250));
  // S3 is unchanged: company receipts still contribute their existing utility/other income.
  const company=await calculateStatement(fixture({directCharges:nonRent,directCollector:"company"}),"org","owner","2095-12");
  assert.equal(company.other,BigInt(750));
  assert.equal(BigInt(company.closing)-BigInt(baseline.closing),BigInt(10750));
});
