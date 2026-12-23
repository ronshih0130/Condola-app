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
  const allocations = payments.map(p=>({
    id:p.id,payment_id:p.id,version:"1",amount_minor:p.amount_minor,prior_minor:"0",
    invoice_id:p.id,invoice_version:"1",invoice_status:"paid",
    lines:(p.id==="direct" ? directCharges : [{charge_type:"rent",amount_minor:p.amount_minor}])
      .map((line,index)=>({id:`${p.id}:${index}`,version:"1",...line,description:line.charge_type,service_period:null,quantity:"1",unit_amount_minor:"1"})),
  }));
  const client = { query: async (sql:string, args:unknown[] = []) => {
    if (sql.includes("FROM property_owners po")) return {rows:[{property_id:"p",ownership_id:"o",effective_from:"2095-01-01",effective_to:null,currency:"USD",name:"Fixture",owner_version:"1",property_version:"1"}]};
    if (sql.includes("FROM payments p JOIN leases")) {
      assert.match(sql,/p\.is_deposit/);
      return {rows:payments.map(p=>({...p,property_id:"p",property_name:"Fixture",version:"1",status:"confirmed",paid_on:"2095-12-01"}))};
    }
    if (sql.includes("FROM payment_allocations a")) return {rows:allocations.filter(a=>args.flat().includes(a.payment_id))};
    if (sql.includes("FROM invoice_lines WHERE")) return {rows:allocations.find(a=>a.invoice_id===args[0])!.lines};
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

const splitLines = [
  {charge_type:"rent", amount_minor:"1000"},
  {charge_type:"utility", amount_minor:"200"},
];
const first = {id:"first", amount_minor:"800", paid_on:"2095-12-01", confirmed_at:"2095-12-01 12:00:00", is_deposit:false, prior_minor:"0"};
const second = {id:"second", amount_minor:"250", paid_on:"2095-12-02", confirmed_at:"2095-12-02 12:00:00", is_deposit:false, prior_minor:"800"};

// Offsets here are the SQL result, never derived from the order of JS rows.
// Exercise the actual window (including prior months) in the DB suite.
async function splitReceipt({
  lines = splitLines, receipts = [first,second], firstCollector = "company", historyHash = "", unallocated = "0",
} = {}) {
  const base = fixture({fee:true});
  let allocationReads = 0;
  const client = {query:async (sql:string, args:unknown[] = []) => {
    if (sql.includes("FROM payments p JOIN leases")) return {rows:receipts.map(p=>({
      id:p.id,property_id:"p",paid_on:p.paid_on,is_deposit:p.is_deposit,
      amount_minor:(BigInt(p.amount_minor)+BigInt(unallocated)).toString(),
    }))};
    if (sql.includes("FROM public.owner_statements")) return {rows:[{admitted:true,bypass:true,previous:null,collectors:{first:firstCollector,second:"company"}}]};
    if (sql.includes("FROM payment_allocations a")) {
      if (Array.isArray(args[1])) {
        assert.equal(++allocationReads,1,"one allocation query for all selected payments");
        assert.deepEqual(args,["org",receipts.map(p=>p.id),"USD","2095-12-01"]);
        assert.match(sql,/JOIN invoices i ON i\.org_id = \$1 AND i\.id = a\.invoice_id/);
        assert.match(sql,/JOIN payments p ON p\.org_id = \$1 AND p\.id = a\.payment_id AND p\.status = 'confirmed'/);
        assert.match(sql,/p\.lease_id = i\.lease_id AND p\.currency = i\.currency/);
        assert.match(sql,/sum\(amount_minor\) FILTER \(WHERE NOT is_deposit\) OVER/);
        assert.match(sql,/ORDER BY month_day, paid_on, confirmed_at ASC NULLS LAST, payment_id, allocation_id\s+ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING/);
      }
      return {rows:receipts.filter(p=>args.flat().includes(p.id)).map(p=>({
        id:"allocation-"+p.id,payment_id:p.id,invoice_id:"shared",amount_minor:p.amount_minor,
        paid_on:p.paid_on,confirmed_at:p.confirmed_at,prior_minor:p.prior_minor,history_hash:historyHash,lines,
      }))};
    }
    // The regression must also reach the money assertion on fae272bb.
    if (sql.includes("FROM invoice_lines WHERE")) return {rows:lines};
    return base.query(sql,args);
  }} as unknown as Client;
  return calculateStatement(client,"org","owner","2095-12");
}

test("B-014 / MGT-25: partial payments consume invoice charges once",async()=>{
  const calc = await splitReceipt();
  assert.deepEqual([calc.rent,calc.propertyAmounts[0].utility],[BigInt(1000),BigInt(50)],
    "split receipt must cap rent at 1,000 and put the remaining 50 into utility");
  assert.deepEqual(calc.payments[1].allocations[0].attributed,
    {rent:BigInt(200),utility:BigInt(50),deposit:BigInt(0),other:BigInt(0)});
  assert.equal(calc.fee,BigInt(100));
});

test("B-014: an add-on consumes 30 before the last 20 reach utility",async()=>{
  const calc = await splitReceipt({lines:[...splitLines,{charge_type:"add_on",amount_minor:"30"}]});
  assert.deepEqual(calc.payments[1].allocations[0].attributed,
    {rent:BigInt(200),utility:BigInt(20),deposit:BigInt(0),other:BigInt(30)});
  assert.equal(calc.other,BigInt(50));
  assert.deepEqual([calc.companyUtility,calc.companyOther],[BigInt(20),BigInt(30)]);
});

test("B-014: same-day confirmation order wins over payment ID and result order",async()=>{
  const calc = await splitReceipt({receipts:[
    {...first,confirmed_at:"2095-12-01 12:00:00.000002",prior_minor:"250"},
    {...second,paid_on:first.paid_on,confirmed_at:"2095-12-01 12:00:00.000001",prior_minor:"0"},
  ]});
  assert.deepEqual(calc.payments.map(p=>p.allocations[0].attributed.rent),[BigInt(750),BigInt(250)]);
  assert.equal(calc.payments[0].allocations[0].attributed.utility,BigInt(50));
});

test("B-014 / MGT-60-AC3: owner-direct consumes rent before company collection",async()=>{
  const calc = await splitReceipt({firstCollector:"owner_direct"});
  assert.deepEqual([calc.directRent,calc.rent,calc.other,calc.fee],[BigInt(800),BigInt(200),BigInt(50),BigInt(100)]);
});

test("B-014: a deposit-marked receipt is wholly deposit and consumes no rent",async()=>{
  const calc = await splitReceipt({receipts:[{...first,is_deposit:true},{...second,prior_minor:"0"}]});
  assert.equal(calc.payments[0].allocations[0].attributed.deposit,BigInt(800));
  assert.deepEqual([calc.rent,calc.other,calc.fee],[BigInt(250),BigInt(0),BigInt(25)]);
});

test("B-014: positive deposit_refund stops attribution, even under the deposit override",async()=>{
  const lines = [...splitLines,{charge_type:"deposit_refund",amount_minor:"10"}];
  for (const is_deposit of [false,true]) {
    await assert.rejects(splitReceipt({lines,receipts:[{...first,is_deposit}]}),/positive deposit_refund/);
  }
});

test("B-014: split attribution nets electricity credits and preserves both kinds of remainder",async()=>{
  const lines = [...splitLines,{charge_type:"credit",amount_minor:"-170",description:"沖銷電費 fixture"}];
  const calc = await splitReceipt({lines,receipts:[second],unallocated:"7"});
  const [payment] = calc.payments;
  assert.deepEqual([calc.rent,calc.other,payment.allocations[0].residual,payment.unallocated],
    [BigInt(200),BigInt(30),BigInt(20),BigInt(7)]);
});

test("B-014: prior allocations above 2^53 are exact and nonpositive refunds consume nothing",async()=>{
  const lines = [
    {charge_type:"rent",amount_minor:big}, {charge_type:"utility",amount_minor:"200"},
    {charge_type:"deposit_refund",amount_minor:"-10"},
  ];
  const calc = await splitReceipt({lines,receipts:[{...second,prior_minor:big}]});
  assert.deepEqual([calc.rent,calc.other,calc.payments[0].allocations[0].residual],
    [BigInt(0),BigInt(200),BigInt(50)]);
});

test("B-014: equal totals still bind the prior amount, chronology and historical inputs",async()=>{
  const baseline = await splitReceipt({receipts:[second]});
  for (const changed of [
    await splitReceipt({receipts:[{...second,confirmed_at:"2095-12-02 12:00:00.000001"}]}),
    await splitReceipt({receipts:[second],historyHash:"changed"}),
  ]) {
    assert.equal(changed.closing,baseline.closing);
    assert.notEqual(changed.fingerprint,baseline.fingerprint);
  }
  const partial = await splitReceipt({receipts:[first]});
  const offset = await splitReceipt({receipts:[{...first,prior_minor:"1"}]});
  assert.equal(partial.closing,offset.closing);
  assert.notEqual(partial.fingerprint,offset.fingerprint);
});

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
  assert.deepEqual([withOther.companyUtility,withOther.companyOther],[BigInt(0),BigInt(0)]);
  const directOnly = await calculateStatement(fixture({directCharges:nonRent.slice(1)}),"org","owner","2095-12");
  assert.deepEqual([directOnly.directRent,directOnly.companyUtility,directOnly.companyOther,directOnly.closing],
    [BigInt(0),BigInt(0),BigInt(0),baseline.closing]);
  // S3 pools only the company-received utility portion.
  const company=await calculateStatement(fixture({directCharges:nonRent,directCollector:"company"}),"org","owner","2095-12");
  assert.deepEqual([company.companyUtility,company.companyOther],[BigInt(500),BigInt(250)]);
  assert.equal(company.other,BigInt(750));
  assert.equal(BigInt(company.closing)-BigInt(baseline.closing),BigInt(10750));
});
