import assert from "node:assert/strict";
import test from "node:test";
import { ALLOCATION_BILLS_SQL, planPaymentAllocation } from "./payment-allocation";
import { reportPreview, type PendingReportSnapshot } from "./b062-owner-payment-context";

const invoice = (id: string,balance_minor: string,period_start="2026-12-01") => ({id,balance_minor,period_start});
const invoices=[invoice("a","1500000"),invoice("b","1500000","2027-01-01")];

test("OWN-38 AC3: full, partial and multiple bills use exact oldest-first amounts",()=>{
  assert.deepEqual(planPaymentAllocation("1500000",invoices),[{invoiceId:"a",periodStart:"2026-12-01",amountMinor:"1500000",remainingMinor:"0",status:"paid"}]);
  assert.deepEqual(planPaymentAllocation("200000",invoices),[{invoiceId:"a",periodStart:"2026-12-01",amountMinor:"200000",remainingMinor:"1300000",status:"partially_paid"}]);
  assert.deepEqual(planPaymentAllocation("2000000",invoices),[
    {invoiceId:"a",periodStart:"2026-12-01",amountMinor:"1500000",remainingMinor:"0",status:"paid"},
    {invoiceId:"b",periodStart:"2027-01-01",amountMinor:"500000",remainingMinor:"1000000",status:"partially_paid"},
  ]);
  assert.throws(()=>planPaymentAllocation("3000001",invoices),/errors.amountTooHigh/);
  assert.throws(()=>planPaymentAllocation("1",[]),/errors.noInvoice/);
  assert.throws(()=>planPaymentAllocation("0",invoices),/errors.noInvoice/);
  assert.deepEqual(planPaymentAllocation("9007199254740993",[invoice("large","9007199254740994")]).map(p=>p.remainingMinor),["1"]);
});

test("OWN-38 AC3/4: preview equals write planner; any changed report, collector or invoice changes witness",()=>{
  const snapshot:PendingReportSnapshot={report:{id:"p",propertyId:"pr",leaseId:"l",property:"Synthetic",amountMinor:"2000000",currency:"TWD",paidOn:"2026-12-09",last5:"12345",updatedAt:"now",accountId:"account",collectorId:"a"},invoices};
  const preview=reportPreview(snapshot);
  assert.deepEqual(preview.plan,planPaymentAllocation(snapshot.report.amountMinor,invoices));
  assert.equal(preview.version,reportPreview(structuredClone(snapshot)).version);
  for(const changed of [
    {...snapshot,report:{...snapshot.report,collectorId:"b"}},
    {...snapshot,report:{...snapshot.report,amountMinor:"1999999"}},
    {...snapshot,report:{...snapshot.report,accountId:"new"}},
    {...snapshot,report:{...snapshot.report,updatedAt:"later"}},
    {...snapshot,invoices:[invoice("a","1499999"),invoices[1]]},
    {...snapshot,invoices:[...invoices].reverse()},
  ]) assert.notEqual(reportPreview(changed).version,preview.version);
});

test("OWN-38 AC3: allocateAndLedger writes the preview's exact ordered allocations",async()=>{
  const {allocateAndLedger}=await import("./domain");
  const snapshot:PendingReportSnapshot={report:{id:"p",propertyId:"pr",leaseId:"l",property:"Synthetic",amountMinor:"2000000",currency:"TWD",paidOn:"2026-12-09",last5:"12345",updatedAt:"now",accountId:"account",collectorId:"a"},invoices};
  const {plan}=reportPreview(snapshot);
  const writes:{sql:string;params:unknown[]}[]=[];
  const c={async query(sql:string,params:unknown[]=[]){
    writes.push({sql,params});
    return {rows:sql.includes("current_user")?[{role:"authenticated",owner:false}]:[{id:"ledger"}]};
  }} as unknown as import("pg").Client;
  await allocateAndLedger(c,{id:"p",org_id:"o",property_id:"pr",lease_id:"l",currency:"TWD",amount_minor:snapshot.report.amountMinor,payer_contact_id:"tenant"},"owner",invoices,"owner",plan);
  assert.deepEqual(writes.filter(w=>w.sql.includes("INSERT INTO payment_allocations")).map(w=>[w.params[2],String(w.params[3])]),plan.map(a=>[a.invoiceId,a.amountMinor]));
  const balanced=writes.find(w=>w.sql.includes("INSERT INTO ledger_entries"));
  assert.ok(balanced);
  assert.equal(BigInt(String(balanced.params[2]))+BigInt(String(balanced.params[7])),BigInt(0));
});

test("MGT-143-AC4 / OWN-38-AC3: only the owner preview path selects invoice periods",async()=>{
  const {lockAllocationInvoices}=await import("./domain");
  const calls:{sql:string;params:unknown[]}[]=[];
  const c={async query(sql:string,params:unknown[]){
    calls.push({sql,params});
    return {rows:sql.includes("FOR UPDATE")?[{id:"a"},{id:"b"}]:invoices};
  }} as unknown as import("pg").Client;
  const legacy=[
    {sql:"SELECT id::text FROM invoices WHERE org_id=$1 AND lease_id=$2 AND status IN ('open','partially_paid') ORDER BY id FOR UPDATE",params:["o","l"]},
    {sql:"SELECT id::text,balance_minor::text FROM invoices WHERE org_id=$1 AND lease_id=$2 AND id=ANY($3::uuid[]) AND status IN ('open','partially_paid') AND balance_minor>0 ORDER BY due_date,period_start,created_at,id",params:["o","l",["a","b"]]},
  ];
  await lockAllocationInvoices(c,"o","l");
  assert.deepEqual(calls,legacy);
  assert.ok(calls[1].sql.endsWith(` AND ${ALLOCATION_BILLS_SQL}`),"readers that plan a report use the confirmation's own bills and order");
  calls.length=0;
  await lockAllocationInvoices(c,"o","l",true);
  assert.deepEqual(calls,[legacy[0],{...legacy[1],sql:legacy[1].sql.replace("balance_minor::text","balance_minor::text,period_start::text")}]);
});
