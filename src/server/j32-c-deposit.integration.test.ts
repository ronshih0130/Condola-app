import { enableFullBillForTest, setFullBillReadinessForTest, reconcileUnbilledElectricityForTest } from "./fixtures/j32-full-bill";
import { readReceipts } from "./b011-receipts";
import { receiptSourceLabel, type ReceiptRow } from "../components/v3/deposit/deposit";
import { loadAuditHistory } from "./audit-read";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { scheduleHarness, ORG_ID, USERS } from "./r34-handover-schedule-fixtures";
import { ORG2_ID } from "./ids";
import { buildStoredConsent } from "./consent";
import { approveMatch, confirmPayment, recordPayment, reversePayment } from "./domain";
import { decideBankMatch, importBankFile } from "./bank-matching";
import { errorText } from "../i18n/errors";
import { makeT } from "../i18n";
import { FlowError } from "./errors";
import { Client } from "pg";
import type { Session } from "./types";

// MGT-169-AC6 / MGT-110 / MGT-170-AC6. All flag and readiness edits below
// are fixtures in scheduleHarness's isolated disposable clone, never runtime.
const MONTH = "2030-12-01";
const DEPOSIT = 4800000;
const TOTAL = 6080000;
const writers = ["confirm", "record", "approve", "bank"] as const;
type Writer = typeof writers[number];
type Fixture = { property: string; lease: string; payer: string; invoice: string };
let h: Awaited<ReturnType<typeof scheduleHarness>>;
const code = (expected: string) => (e: unknown) => (e as {code?:string;cause?:{code?:string}})?.code === expected || (e as {cause?:{code?:string}})?.cause?.code === expected;
const staff = (role: "admin" | "accountant" | "manager" = "admin"): Session => ({userId:USERS[role],sessionId:h.sessions[role],email:"",name:"Synthetic",kind:"staff",role,
 orgId:ORG_ID,liveOrgId:ORG_ID,environment:"live",locale:"zh-TW",calendar:"gregorian",leaseId:null,consent:buildStoredConsent("signup")});
async function global(key:string,on:boolean,allowed=[ORG_ID]) {
 await h.db.query("UPDATE public.platform_settings SET value=jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',to_jsonb($3::text[])) WHERE key=$1",[key,on,allowed]);
}
async function org(key:string,on:boolean) {
 await h.db.query("UPDATE public.organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1",[ORG_ID,key,on]);
}
async function enable(key:string) {await global(key,true);await org(key,true);}
async function custodian(property:string) {
 await h.db.query("INSERT INTO app.b135_property_custodian_versions(org_id,property_id,custodian,recorded_by,request_id) VALUES($1,$2,'company',$3,$4)",[ORG_ID,property,USERS.admin,randomUUID()]);
}
async function allCustodians() {
 for (const {id} of (await h.db.query("SELECT DISTINCT p.id FROM properties p JOIN leases l ON l.org_id=p.org_id AND l.property_id=p.id WHERE l.org_id=$1 AND l.status='active'",[ORG_ID])).rows) await custodian(id);
}
async function fixture(resolved=true, issuer:"admin"|"accountant"="admin", deposit=DEPOSIT):Promise<Fixture> {
 await enableFullBillForTest(h.db, ORG_ID);
 const property=(await h.db.query("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'J32 C synthetic','TW','TWD','Asia/Taipei') RETURNING id",[ORG_ID])).rows[0].id as string;
 const unit=(await h.db.query("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method) VALUES($1,$2,'A','whole_unit','by_reading') RETURNING id",[ORG_ID,property])).rows[0].id as string;
 const lease=(await h.db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor,deposit_amount_minor,deposit_months)
 VALUES($1,$2,$3,$3,'active','imported','2030-12-16','TWD',2400000,$4,$5) RETURNING id`,[ORG_ID,property,unit,deposit,deposit===0?0:2])).rows[0].id as string;
 const payer=(await h.db.query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant LIMIT 1",[ORG_ID,USERS.tenant])).rows[0].id as string;
 await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')",[ORG_ID,lease,payer]);
 if (resolved) await custodian(property);
 const c=await h.begin(issuer);
 try {
  const preview=await h.call(c,"j32_full_bill_preview",[MONTH],issuer) as unknown as {status:string;rows:{leaseId:string;state:string;digest:string;totalMinor:string}[]};
  const row=preview.rows.find(r=>r.leaseId===lease);
  assert.equal(row?.state,"ready");assert.equal(row?.totalMinor,String(TOTAL-DEPOSIT+deposit));
  const out=await h.call(c,"j32_full_bill_issue",[randomUUID(),lease,MONTH,row?.digest],issuer) as unknown as {status:string;invoiceId:string};
  assert.equal(out.status,"created");
  await c.query("COMMIT");
  return {property,lease,payer,invoice:out.invoiceId};
 } finally {await h.close(c);}
}
async function receipt(f:Fixture,amount=DEPOSIT,over=false) {
 const c=await h.begin("admin");
 try {
  const r=await h.call(c,"b011_receipt_write",[randomUUID(),f.lease,null,null,"2026-12-05",String(amount),"bank_transfer",null,over,over?"1":null,over?String(DEPOSIT):null,null]) as unknown as {status:string;receiptId:string;revision:number};
  assert.equal(r.status,"saved");await c.query("COMMIT");return r;
 } finally {await h.close(c);}
}
async function voidReceipt(f:Fixture,receiptId:string,revision=1) {
 const c=await h.begin("admin");
 try {
  const r=await h.call(c,"b011_receipt_void",[randomUUID(),f.lease,receiptId,revision,"Synthetic correction"]);
  assert.equal(r.status,"saved");await c.query("COMMIT");
 } finally {await h.close(c);}
}
async function submitted(f:Fixture,amount:number,method="bank_transfer",paidOn="2026-12-06") {
 return (await h.db.query(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by,payer_account_last5)
 VALUES($1,$2,$3,$4,'TWD',$5,$8,$6,'submitted','tenant_portal',$7,$9) RETURNING id`,[ORG_ID,f.property,f.lease,f.payer,amount,method,USERS.tenant,paidOn,method==="cash"?null:"12345"])).rows[0].id as string;
}
async function prepare(w:Writer,f:Fixture,amount=TOTAL) {
 const s=staff();
 if(w==="record") {
  const requestId=randomUUID();
  return {run:()=>recordPayment(s,{leaseId:f.lease,amountMajor:amount/100,paidOn:"2026-12-06",last5:"12345",reference:"",requestId}),payment:null};
 }
 const payment=await submitted(f,amount);
 if(w==="confirm") return {run:()=>confirmPayment(s,payment),payment};
 const account=(await h.db.query("SELECT id FROM bank_accounts WHERE org_id=$1 AND currency='TWD' AND property_id IS NULL AND archived_at IS NULL LIMIT 1",[ORG_ID])).rows[0]?.id ??
  (await h.db.query("SELECT id FROM bank_accounts WHERE org_id=$1 AND currency='TWD' AND archived_at IS NULL LIMIT 1",[ORG_ID])).rows[0]?.id;
 assert.ok(account);
 const imp=await importBankFile(s,account,new TextEncoder().encode(`date,amount,last5,memo\n2026-12-06,${amount/100},12345,${randomUUID()}`),"utf-8","iso");
 assert.ok(imp);
 const bank=(await h.db.query("SELECT id FROM bank_transactions WHERE org_id=$1 AND import_id=$2",[ORG_ID,imp.importId])).rows[0].id as string;
 const suggestion=(await h.db.query("SELECT id FROM bank_match_suggestions WHERE org_id=$1 AND bank_transaction_id=$2 AND payment_id=$3",[ORG_ID,bank,payment])).rows[0]?.id as string;
 if(w==="approve"){
  assert.ok(suggestion);
  // B-009 guards direct legacy writes while bank_matching is effective.
  // Import via the audited path, then exercise legacy approval with B-009 OFF.
  return {run:async()=>{
   await global("bank_matching",false);
   try {return await approveMatch(s,suggestion);}
   finally {await global("bank_matching",true);}
  },payment,bank,suggestion};
 }
 const requestId=randomUUID();
 return {run:()=>decideBankMatch(s,{bankId:bank,paymentId:payment,decision:"match",reason:"other",requestId}),payment,bank,suggestion};
}
async function state(f:Fixture) {
 return (await h.db.query(`SELECT i.status::text,
 (SELECT count(*)::int FROM app.deposit_receipts r WHERE r.org_id=i.org_id AND r.lease_id=i.lease_id) receipts,
 (SELECT to_jsonb(d) FROM app.j32_first_bill_deposit_decisions d WHERE d.org_id=i.org_id AND d.invoice_id=i.id) decision,
 (SELECT count(*)::int FROM public.audit_log a WHERE a.org_id=i.org_id AND a.table_name='invoices' AND a.row_id=i.id::text AND a.event_type='j32_first_bill_deposit_ambiguous') audit,
 (SELECT count(*)::int FROM public.payment_allocations a WHERE a.org_id=i.org_id AND a.invoice_id=i.id) allocations,
 (SELECT count(*)::int FROM public.payments p WHERE p.org_id=i.org_id AND p.lease_id=i.lease_id) payments,
 (SELECT count(*)::int FROM public.ledger_transactions t WHERE t.org_id=i.org_id AND t.lease_id=i.lease_id AND t.kind='payment') payment_ledger
 FROM invoices i WHERE i.org_id=$1 AND i.id=$2`,[ORG_ID,f.invoice])).rows[0];
}

async function assertShippedOff() {
 assert.equal((await h.db.query("SELECT value->'enabled' AS enabled FROM platform_settings WHERE key='full_bill_v1'")).rows[0]?.enabled,false);
 assert.equal((await h.db.query("SELECT bool_or(app.j32_flag_on(id,'full_bill_v1')) enabled FROM organizations")).rows[0].enabled,false);
}
test.before(async()=>{
 h=await scheduleHarness();
 try {await assertShippedOff();} finally {await h.cleanup();}
});
test.beforeEach(async()=>{
 h=await scheduleHarness();
 await assertShippedOff();
 await enable("billing_previews");await enable("monthly_rent_posting");await enable("bank_matching");
 await org("full_bill_v1",false);
 await org("deposit_settlement",false);await global("deposit_settlement",false);
});
test.afterEach(async()=>{await h?.cleanup();});
test("MGT-170 activation: strict effective transitions, global allowlist, multi-row statement, readiness false",async()=>{
 // Spec-Change: MGT-170 ships readiness true; override it false here but keep bill 看紀錄 (hub #336) at its shipped state.
 await setFullBillReadinessForTest(h.db,false,{billAudit:true});
 assert.equal((await h.db.query("SELECT app.j32_mgt170_ready() ready")).rows[0].ready,false);
 await h.fixture(); // explicit active lease with no property override or primary owner
 await global("full_bill_v1",true);
 await assert.rejects(org("full_bill_v1",true),code("J3211"));
 await enable("deposit_settlement");
 await assert.rejects(org("full_bill_v1",true),code("J3212"));
 await allCustodians();
 await assert.rejects(org("full_bill_v1",true),code("J3213"));
 // CoS 12/06: the bill-level 看紀錄 (MGT-136-AC1 for invoices) must ship too.
 assert.equal((await h.db.query("SELECT app.j32_bill_audit_ready() ready")).rows[0].ready,true); // Spec-Change: MGT-136-AC1 bill 看紀錄 (hub #336)
 await setFullBillReadinessForTest(h.db, true, { billAudit: false });
 await assert.rejects(org("full_bill_v1",true),code("J3217"));
 // Test-only future state of both later PRs.
 await enableFullBillForTest(h.db, ORG_ID);
 assert.equal((await h.db.query("SELECT app.j32_mgt170_ready() ready")).rows[0].ready,true);
 assert.equal((await h.db.query("SELECT app.j32_flag_on($1,'full_bill_v1') enabled",[ORG_ID])).rows[0].enabled,true);
 await assert.rejects(org("deposit_settlement",false),code("J3215"));
 await assert.rejects(global("deposit_settlement",true,[]),code("J3215"));
 await global("full_bill_v1",true,[]);
 await global("deposit_settlement",true,[]);
 await assert.rejects(global("full_bill_v1",true),code("J3211"));
 await h.db.query(`UPDATE public.platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key IN ('full_bill_v1','deposit_settlement')`,[ORG_ID]);
 assert.equal((await h.db.query("SELECT app.j32_flag_on($1,'full_bill_v1') enabled",[ORG_ID])).rows[0].enabled,true);
 // Two organizations in one statement: the second lacks the deposit flag;
 // rejection must roll back the first org's otherwise valid transition.
 await org("full_bill_v1",false);
 await global("full_bill_v1",true,[ORG_ID,ORG2_ID]);
 await h.db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"full_bill_v1":false,"deposit_settlement":false}'::jsonb WHERE id=$1`,[ORG2_ID]);
 await assert.rejects(h.db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"full_bill_v1":true}'::jsonb WHERE id=ANY($1::uuid[])`,[[ORG_ID,ORG2_ID]]),code("J3211"));
 assert.deepEqual((await h.db.query("SELECT app.j32_flag_on(id,'full_bill_v1') enabled FROM organizations WHERE id=ANY($1::uuid[])",[[ORG_ID,ORG2_ID]])).rows,[{enabled:false},{enabled:false}]);
 await global("full_bill_v1",true);
 await org("full_bill_v1",true);
});
for(const w of writers) {
 test(`MGT-169-AC6 ${w}: partial then final, receipt data, replay`,async()=>{
  const f=await fixture();
  if(w==="record") await enable("payment_results_v2"); // command idempotency contract
  await (await prepare(w,f,10000)).run();
  const partial=await state(f);assert.equal(partial.status,"partially_paid");assert.equal(partial.receipts,0);assert.equal(partial.decision,null);
  const final=await prepare(w,f,TOTAL-10000);const result=await final.run();
  const paid=await state(f);assert.equal(paid.status,"paid");assert.equal(paid.receipts,1);assert.equal(paid.decision.decision,"created");
  const r=(await h.db.query("SELECT amount_minor::text,received_on::text,method,created_by,proof_file_id,deposit_custodian,source_invoice_id,revision_no FROM app.deposit_receipts WHERE org_id=$1 AND lease_id=$2",[ORG_ID,f.lease])).rows[0];
  assert.deepEqual(r,{amount_minor:String(DEPOSIT),received_on:"2026-12-06",method:"bank_transfer",created_by:USERS.admin,proof_file_id:null,deposit_custodian:"company",source_invoice_id:f.invoice,revision_no:1});
  if(w==="approve") await assert.rejects(final.run(), (e:unknown)=>e instanceof FlowError && e.key==="errors.matchState");
  else {const replay=await final.run();if(w==="record")assert.deepEqual(replay,result);}
  const completing=(await h.db.query("SELECT p.id FROM payments p JOIN payment_allocations a ON a.org_id=p.org_id AND a.payment_id=p.id WHERE a.invoice_id=$1 ORDER BY p.confirmed_at DESC,p.id DESC LIMIT 1",[f.invoice])).rows[0].id;
  // Direct replay of the private decision hook in an owner-only fixture transaction.
  await h.db.query("SELECT app.j32_decide_paid_deposits($1,$2,$3::uuid[],$4,'admin')",[ORG_ID,completing,[f.invoice],USERS.admin]);
  assert.deepEqual(await state(f),paid);
 });
 test(`MGT-169-AC6 ${w}: one manual match, ambiguous amount, strict missing rollback on all branches`,async()=>{
  for(const scenario of ["matched","ambiguous","empty"] as const) {
   const f=await fixture();
   const manual=scenario==="empty"?null:await receipt(f,scenario==="matched"?DEPOSIT:DEPOSIT-100);
   await (await prepare(w,f)).run();
   const paid=await state(f);assert.equal(paid.status,"paid");
   assert.equal(paid.decision.decision,scenario==="empty"?"created":scenario);
   assert.equal(paid.receipts,1);assert.equal(paid.audit,scenario==="ambiguous"?1:0);
   if(scenario==="matched")assert.equal(paid.decision.receipt_id,manual?.receiptId);
   const missing=await fixture(false);
   if(scenario!=="empty")await receipt(missing,scenario==="matched"?DEPOSIT:DEPOSIT-100);
   const action=await prepare(w,missing);const before=await state(missing);
   await assert.rejects(action.run,(e:unknown)=>{
    assert.ok(e instanceof FlowError);assert.equal(e.key,"errors.firstBillCustodianMissing");
    assert.equal(errorText(makeT("zh-TW"),e.key),"這份租約的押金尚未設定由誰保管，無法確認這筆繳款。請管理員先完成屋主帳務設定，再試一次。");
    return true;
   });
   assert.deepEqual(await state(missing),before);
   if(action.payment)assert.equal((await h.db.query("SELECT status FROM payments WHERE id=$1",[action.payment])).rows[0].status,"submitted");
   if("bank" in action && action.bank)assert.notEqual((await h.db.query("SELECT status FROM bank_transactions WHERE id=$1",[action.bank])).rows[0].status,"matched");
   if("suggestion" in action && action.suggestion)assert.equal((await h.db.query("SELECT status FROM bank_match_suggestions WHERE id=$1",[action.suggestion])).rows[0].status,"suggested");
  }
 });
}
test("MGT-169-AC6: concurrent final confirmations, reversal refused until void",async()=>{
 const distinct=await fixture();
 const first=await submitted(distinct,10000),second=await submitted(distinct,TOTAL-10000);
 await Promise.all([confirmPayment(staff(),first),confirmPayment(staff(),second)]);
 assert.equal((await state(distinct)).receipts,1);
 assert.equal((await state(distinct)).status,"paid");
 assert.equal((await state(distinct)).decision.decision,"created");
 const f=await fixture();const p=await submitted(f,TOTAL);
 const draft=await h.begin("admin");
 try {const opened=await h.call(draft,"b011_open",[randomUUID(),f.lease,null]);assert.equal(opened.status,"saved");await draft.query("COMMIT");}
 finally {await h.close(draft);}
 await Promise.all([confirmPayment(staff(),p),confirmPayment(staff(),p)]);
 const paid=await state(f);assert.equal(paid.receipts,1);assert.equal(paid.decision.decision,"created");
 const draftHeader=(await h.db.query("SELECT draft_deposit_minor::text,receipt_source_revision::text FROM app.deposit_settlement_records WHERE org_id=$1 AND lease_id=$2",[ORG_ID,f.lease])).rows[0];
 assert.deepEqual(draftHeader,{draft_deposit_minor:String(DEPOSIT),receipt_source_revision:"1"});
 await assert.rejects(reversePayment(staff(),p,"Synthetic reversal"),code("J3203"));
 assert.deepEqual(await state(f),paid);
 await voidReceipt(f,paid.decision.receipt_id);
 await reversePayment(staff(),p,"Synthetic reversal");
 assert.equal((await state(f)).status,"open");
 const revisions=(await h.db.query("SELECT source_invoice_id,event_type FROM app.deposit_receipts WHERE lease_id=$1 ORDER BY revision_no",[f.lease])).rows;
 assert.deepEqual(revisions,[{source_invoice_id:f.invoice,event_type:"receipt"},{source_invoice_id:f.invoice,event_type:"void"}]);
});
test("MGT-169-AC6: guard rejects direct paid transition without a decision",async()=>{
 const f=await fixture();
 await h.db.query("BEGIN");
 try {
  await h.db.query("UPDATE invoices SET status='paid' WHERE id=$1",[f.invoice]);
  await assert.rejects(h.db.query("COMMIT"),code("J3202"));
 } finally { await h.db.query("ROLLBACK"); }
 assert.equal((await state(f)).status,"open");
});

test("MGT-169-AC6: ambiguous split and void-only heads, manual decisions do not block reversal",async()=>{
 for(const scenario of ["split","voided","matched"] as const) {
  const f=await fixture();
  if(scenario==="split"){await receipt(f,DEPOSIT/2);await receipt(f,DEPOSIT/2);}
  else {const manual=await receipt(f);if(scenario==="voided")await voidReceipt(f,manual.receiptId);}
  const p=await submitted(f,TOTAL);await confirmPayment(staff(),p);
  const paid=await state(f);
  assert.equal(paid.decision.decision,scenario==="matched"?"matched":"ambiguous");
  assert.equal(paid.audit,scenario==="matched"?0:1);
  if(scenario!=="matched"){
   const row=(await h.db.query("SELECT table_name,row_id,new_row FROM audit_log WHERE org_id=$1 AND event_type='j32_first_bill_deposit_ambiguous' AND row_id=$2",[ORG_ID,f.invoice])).rows[0];
   assert.equal(row.table_name,"invoices");
   assert.equal(row.row_id,f.invoice);
   const audit=row.new_row;
   const history=await loadAuditHistory(staff(),"invoices",f.invoice);
   assert.ok(history.entries.some(entry => makeT("zh-TW")(entry.actionKey) === "此租約已有押金紀錄，未自動記錄收到押金，請到押金頁確認。"));
   assert.equal(audit.candidates.length,scenario==="split"?2:1);
   assert.ok(audit.candidates.every((r:{receiptId:string;amountMinor:string})=>r.receiptId && r.amountMinor));
  }
  await reversePayment(staff(),p,"Synthetic reversal");
  assert.equal((await state(f)).status,"open");
 }
});
test("MGT-169-AC6: mixed or unrepresentable payment method is NULL",async()=>{
 for(const methods of [["bank_transfer","cash"],["check","check"]] as const){
  const f=await fixture();
  for(const [index,method] of methods.entries())await confirmPayment(staff(),await submitted(f,index===0?10000:TOTAL-10000,method));
  assert.equal((await h.db.query("SELECT method FROM app.deposit_receipts WHERE lease_id=$1",[f.lease])).rows[0].method,null);
 }
});
test("MGT-169-AC6: move-in excluded although it carries a positive deposit",async()=>{
 const f=await fixture();
 // Separate move-in invoice on a separate lease, without an S2a occurrence.
 const property=(await h.db.query("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic move-in','TW','TWD','Asia/Taipei') RETURNING id",[ORG_ID])).rows[0].id;
 const unit=(await h.db.query("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'B') RETURNING id",[ORG_ID,property])).rows[0].id;
 const lease=(await h.db.query("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,start_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','2030-12-16','TWD',0) RETURNING id",[ORG_ID,property,unit])).rows[0].id;
 await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')",[ORG_ID,lease,f.payer]);
 const invoice=(await h.db.query("INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,status,source) VALUES($1,$2,$3,$4,$5,'TWD','2030-12-16','open','move_in') RETURNING id",[ORG_ID,property,lease,f.payer,randomUUID()])).rows[0].id;
 await h.db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'deposit','Synthetic deposit',$3::bigint::numeric,$3::bigint)",[ORG_ID,invoice,DEPOSIT]);
 const move={property,lease,invoice,payer:f.payer};
 await confirmPayment(staff(),await submitted(move,DEPOSIT));
 assert.deepEqual(await state(move),{status:"paid",receipts:0,decision:null,audit:0,allocations:1,payments:1,payment_ledger:1});
});
test("MGT-169-AC6: a live auto head from another bill is ambiguous; provenance survives correction",async()=>{
 const f=await fixture();
 await confirmPayment(staff(),await submitted(f,TOTAL));
 const first=await state(f);
 const c=await h.begin("admin");
 try {
  const corrected=await h.call(c,"b011_receipt_write",[randomUUID(),f.lease,first.decision.receipt_id,1,"2026-12-07",String(DEPOSIT),"bank_transfer",null,false,null,null,"1"]);
  assert.equal(corrected.status,"saved");await c.query("COMMIT");
 } finally {await h.close(c);}
 const history=(await h.db.query("SELECT source_invoice_id,source_occurrence_id FROM app.deposit_receipts WHERE lease_id=$1 ORDER BY revision_no",[f.lease])).rows;
 assert.equal(history.length,2);assert.deepEqual(history[0],history[1]);assert.equal(history[0].source_invoice_id,f.invoice);
 // S2a prevents a normal second first bill; materialize a synthetic occurrence
 // to exercise the defensive ambiguity branch, without modifying existing history.
 const invoice=(await h.db.query(`INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,status,source)
 VALUES($1,$2,$3,$4,$5,'TWD','2031-01-01','open','recurring') RETURNING id`,[ORG_ID,f.property,f.lease,f.payer,randomUUID()])).rows[0].id;
 await h.db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'deposit','Synthetic deposit',$3::bigint::numeric,$3::bigint)",[ORG_ID,invoice,DEPOSIT]);
 await h.db.query(`INSERT INTO app.j32_full_bill_occurrences(org_id,lease_id,month_start,invoice_id,ledger_transaction_id,plan_digest,total_minor,currency,issuer_user_id,snapshot)
 SELECT org_id,lease_id,'2031-01-01',$2,ledger_transaction_id,plan_digest,$3,currency,issuer_user_id,snapshot
 FROM app.j32_full_bill_occurrences WHERE org_id=$1 AND invoice_id=$4`,[ORG_ID,invoice,DEPOSIT,f.invoice]);
 const second={...f,invoice};
 await confirmPayment(staff(),await submitted(second,DEPOSIT));
 const paid=await state(second);assert.equal(paid.decision.decision,"ambiguous");assert.equal(paid.receipts,2);assert.equal(paid.audit,1);
});
test("MGT-169-AC6: private decisions RLS and private function grants",async()=>{
 const guards=(await h.db.query(`SELECT tgname,tgdeferrable,tginitdeferred FROM pg_trigger
 WHERE tgname IN ('j32_paid_deposit_guard','j32_paid_deposit_line_guard','j32_paid_deposit_occurrence_guard') ORDER BY tgname`)).rows;
 assert.deepEqual(guards,["j32_paid_deposit_guard","j32_paid_deposit_line_guard","j32_paid_deposit_occurrence_guard"].map(tgname=>({tgname,tgdeferrable:true,tginitdeferred:true})));
 assert.equal((await h.db.query("SELECT relrowsecurity FROM pg_class WHERE oid='app.j32_first_bill_deposit_decisions'::regclass")).rows[0].relrowsecurity,true);
 for(const role of ["anon","authenticated","service_role"]){
  for(const privilege of ["SELECT","INSERT","UPDATE","DELETE","TRUNCATE","REFERENCES","TRIGGER"])
   assert.equal((await h.db.query("SELECT has_table_privilege($1,'app.j32_first_bill_deposit_decisions',$2) ok",[role,privilege])).rows[0].ok,false);
  for(const fn of ["app.j32_decide_paid_deposits(uuid,uuid,uuid[],uuid,text)","app.j32_qualifying_deposit(uuid,uuid)","app.j32_assert_paid_deposit_decision(uuid,uuid)","app.j32_paid_deposit_invoice_key_guard()","app.j32_mgt170_ready()","app.j32_bill_audit_ready()","app.j32_effective_value(uuid,jsonb,text,jsonb)"])
   assert.equal((await h.db.query("SELECT has_function_privilege($1,$2,'EXECUTE') ok",[role,fn])).rows[0].ok,false);
 }
});
async function registrationFixture(f:Fixture) {
 const unit=(await h.db.query("SELECT unit_id FROM leases WHERE id=$1",[f.lease])).rows[0].unit_id;
 const meter=(await h.db.query(`INSERT INTO meters(org_id,property_id,unit_id,utility,payer,split_method,rate_source,rate_minor_per_unit)
 VALUES($1,$2,$3,'electricity','tenant','none','fixed_rate',10) RETURNING id`,[ORG_ID,f.property,unit])).rows[0].id;
 const bill=(await h.db.query(`INSERT INTO utility_bills(org_id,meter_id,period_start,period_end,currency,total_usage,total_amount_minor)
 VALUES($1,$2,'2031-01-01','2031-01-31','TWD',100,1000) RETURNING id`,[ORG_ID,meter])).rows[0].id;
 const run=(await h.db.query(`INSERT INTO utility_allocation_runs(org_id,meter_id,unit_id,utility_bill_id,period_start,period_end,split_method,rate_source,currency,total_usage,rate_minor_per_unit,total_amount_minor,status,approved_by,approved_at)
 VALUES($1,$2,$3,$4,'2031-01-01','2031-01-31','none','fixed_rate','TWD',100,10,1000,'approved',$5,now()) RETURNING id`,[ORG_ID,meter,unit,bill,USERS.admin])).rows[0].id;
 const line=(await h.db.query("INSERT INTO utility_allocation_lines(org_id,run_id,lease_id,share_ratio,allocated_usage,amount_minor,bearer) VALUES($1,$2,$3,1,100,1000,'tenant') RETURNING id",[ORG_ID,run,f.lease])).rows[0].id;
 const insert=async(c:Client=h.db)=>(await c.query(`INSERT INTO app.j32_electricity_registrations(org_id,lease_id,run_id,allocation_line_id,period_start,period_end,amount_minor,currency,calculation,registered_by)
 VALUES($1,$2,$3,$4,'2031-01-01','2031-01-31',1000,'TWD','{"kwh":"100","method":"by_reading"}',$5) RETURNING id`,[ORG_ID,f.lease,run,line,USERS.admin])).rows[0].id as string;
 return {line,insert};
}
test("MGT-170 preflight: unbilled registrations block org and global OFF; withdrawal allows OFF",async()=>{
 const f=await fixture();
 const {line,insert}=await registrationFixture(f);
 const reg=await insert();
 await assert.rejects(h.db.query("DELETE FROM platform_settings WHERE key='full_bill_v1'"),code("J3214"));
 await assert.rejects(h.db.query("UPDATE organizations SET feature_flags=feature_flags-'full_bill_v1' WHERE id=$1",[ORG_ID]),code("J3214"));
 await assert.rejects(org("full_bill_v1",false),code("J3214"));
 await assert.rejects(global("full_bill_v1",true,[]),code("J3214"));
 await assert.rejects(h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',false,'allowed_org_ids','[]'::jsonb) WHERE key IN ('full_bill_v1','deposit_settlement')"),code("J3214"));
 await h.db.query("SELECT app.j32_electricity_withdraw($1,'released',$2)",[reg,USERS.admin]);
 await global("full_bill_v1",false);
 await org("full_bill_v1",false);
 await assert.rejects(insert(),code("J3216"));
 // A billed live registration is also reconciled; it must not prevent OFF.
 await allCustodians();
 await global("full_bill_v1",true);await org("full_bill_v1",true);
 await insert();
 await h.db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor,allocation_line_id) VALUES($1,$2,3,'utility','Synthetic billed registration',1000,1000,$3)",[ORG_ID,f.invoice,line]);
 await org("full_bill_v1",false);
 await org("deposit_settlement",false);
 assert.equal((await h.db.query("SELECT app.j32_flag_on($1,'full_bill_v1') enabled",[ORG_ID])).rows[0].enabled,false);
 await setFullBillReadinessForTest(h.db, false);
});

// An earlier ordinary bill on the same lease, with an id that sorts before
// the S2a invoice and due date that makes it the first allocation.
async function sibling(f:Fixture, amount=10000):Promise<Fixture> {
 const invoice="00000000-0000-4000-8000-000000000001";
 assert.ok(invoice<f.invoice);
 await h.db.query(`INSERT INTO invoices(id,org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,status,source)
 VALUES($1,$2,$3,$4,$5,$6,'TWD','2030-01-01','open','recurring')`,[invoice,ORG_ID,f.property,f.lease,f.payer,randomUUID()]);
 await h.db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic earlier bill',$3::bigint::numeric,$3::bigint)",[ORG_ID,invoice,amount]);
 return {...f,invoice};
}

test("MGT-169-AC6 B1: earlier partial reversal refused, sibling reversal allowed, repay retains decision",async()=>{
 const f=await fixture();
 const p1=await submitted(f,10000),p2=await submitted(f,TOTAL-10000);
 await confirmPayment(staff(),p1);await confirmPayment(staff(),p2);
 const paid=await state(f);
 assert.equal(paid.decision.decision,"created");
 await assert.rejects(reversePayment(staff(),p1,"Synthetic reversal"),code("J3203"));
 assert.deepEqual(await state(f),paid);
 // Another amount than the first bill's payments, so that none is asked about as the same money (MGT-226).
 const other=await sibling(f,9000);
 const pOther=await submitted(other,9000);
 await confirmPayment(staff(),pOther);
 assert.equal((await state(other)).status,"paid");
 await reversePayment(staff(),pOther,"Synthetic sibling reversal");
 assert.equal((await state(other)).status,"open");
 assert.equal((await state(f)).status,"paid");
 // Pay the sibling again so it does not consume the first bill's repayment.
 await confirmPayment(staff(),await submitted(other,9000));
 await voidReceipt(f,paid.decision.receipt_id);
 await reversePayment(staff(),p1,"Synthetic reversal after void");
 assert.equal((await state(f)).status,"partially_paid");
 await confirmPayment(staff(),await submitted(f,10000));
 const repaid=await state(f);
 assert.equal(repaid.status,"paid");
 assert.equal(repaid.receipts,2,"original and void only; no second auto receipt");
 assert.deepEqual(repaid.decision,paid.decision);
});

async function correctReceipt(f:Fixture,rid:string,amount:number) {
 const c=await h.begin("admin");
 try {
  const r=await h.call(c,"b011_receipt_write",[randomUUID(),f.lease,rid,1,"2026-12-05",String(amount),"bank_transfer",null,amount>DEPOSIT,amount>DEPOSIT?"1":null,amount>DEPOSIT?String(DEPOSIT):null,null]);
  assert.equal(r.status,"saved");await c.query("COMMIT");
 } finally {await h.close(c);}
}
for(const scenario of ["correct-to-match","correct-away","currency","equal-heads","other-lease"] as const) {
 test(`MGT-169-AC6 B2: matching ${scenario}`,async()=>{
  const f=await fixture();
  let receiptId:string|undefined;
  if(scenario==="correct-to-match"||scenario==="correct-away"){
   const r=await receipt(f,scenario==="correct-to-match"?DEPOSIT-100:DEPOSIT);
   receiptId=r.receiptId;
   await correctReceipt(f,r.receiptId,scenario==="correct-to-match"?DEPOSIT:DEPOSIT-100);
  } else if(scenario==="equal-heads"){
   await receipt(f);await receipt(f,DEPOSIT,true);
  } else if(scenario==="other-lease"){
   await receipt(await fixture());
  } else {
   // Receipt currency is independently FK-constrained to currencies, not
   // to lease currency. Materialize a historical USD receipt in this clone.
   const rid=randomUUID();
   const r=(await h.db.query(`INSERT INTO app.deposit_receipts(org_id,lease_id,receipt_id,revision_no,received_on,amount_minor,currency,minor_unit,created_by,actor_role,request_id,deposit_custodian)
    SELECT $1,$2,$3,1,'2026-12-05',$4,code,minor_unit,$5,'admin',$6,'company' FROM currencies WHERE code='USD' RETURNING id`,
    [ORG_ID,f.lease,rid,DEPOSIT,USERS.admin,randomUUID()])).rows[0];
   await h.db.query("INSERT INTO app.deposit_receipt_heads VALUES($1,$2,$3,$4)",[ORG_ID,f.lease,rid,r.id]);
   await h.db.query("INSERT INTO app.deposit_receipt_state VALUES($1,$2,1)",[ORG_ID,f.lease]);
  }
  await confirmPayment(staff(),await submitted(f,TOTAL));
  const paid=await state(f);
  const expected=scenario==="correct-to-match"?"matched":scenario==="other-lease"?"created":"ambiguous";
  assert.equal(paid.decision.decision,expected);
  assert.equal(paid.receipts,["correct-to-match","correct-away","equal-heads"].includes(scenario)?2:1);
  assert.equal(paid.audit,expected==="ambiguous"?1:0);
  if(expected==="matched"){
   assert.equal(paid.decision.receipt_id,receiptId);
   assert.equal((await h.db.query("SELECT revision_no FROM app.deposit_receipts WHERE id=$1",[paid.decision.receipt_revision_id])).rows[0].revision_no,2);
  }
 });
}

test("MGT-170 B3: platform activation checks readiness and all allowlisted orgs atomically",async()=>{
 await setFullBillReadinessForTest(h.db,false);
 await h.fixture();
 await enable("deposit_settlement");
 await org("full_bill_v1",true); // platform remains OFF
 await assert.rejects(global("full_bill_v1",true),code("J3212"));
 await allCustodians();
 await assert.rejects(global("full_bill_v1",true),code("J3213"));
 await setFullBillReadinessForTest(h.db,true,{billAudit:false});
 await assert.rejects(global("full_bill_v1",true),code("J3217"));
 await setFullBillReadinessForTest(h.db,true);
 await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled','true'::text,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='full_bill_v1'",[ORG_ID]);
 assert.equal((await h.db.query("SELECT app.j32_flag_on($1,'full_bill_v1') enabled",[ORG_ID])).rows[0].enabled,false);
 assert.equal((await h.db.query("SELECT app.j32_effective_value(o.id,o.feature_flags,'full_bill_v1',p.value) enabled FROM organizations o CROSS JOIN platform_settings p WHERE o.id=$1 AND p.key='full_bill_v1'",[ORG_ID])).rows[0].enabled,false);
 await global("deposit_settlement",true,[ORG_ID,ORG2_ID]);
 await h.db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"deposit_settlement\":true,\"full_bill_v1\":true}'::jsonb WHERE id=$1",[ORG2_ID]);
 // Explicit unresolved active lease in org 2.
 const property=(await h.db.query("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic second org','TW','TWD','Asia/Taipei') RETURNING id",[ORG2_ID])).rows[0].id;
 const unit=(await h.db.query("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'A') RETURNING id",[ORG2_ID,property])).rows[0].id;
 await h.db.query("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported','2030-12-16','TWD',10000)",[ORG2_ID,property,unit]);
 await assert.rejects(global("full_bill_v1",true,[ORG_ID,ORG2_ID]),code("J3212"));
 assert.deepEqual((await h.db.query("SELECT app.j32_flag_on(id,'full_bill_v1') enabled FROM organizations WHERE id=ANY($1::uuid[]) ORDER BY id",[[ORG_ID,ORG2_ID]])).rows,[{enabled:false},{enabled:false}]);
 await global("full_bill_v1",true);
 assert.equal((await h.db.query("SELECT app.j32_flag_on($1,'full_bill_v1') enabled",[ORG_ID])).rows[0].enabled,true);
});

test("MGT-169-AC6 B4: line recalc cannot commit paid qualification without a decision",async()=>{
 const f=await fixture();
 await confirmPayment(staff(),await submitted(f,DEPOSIT));
 const partial=await state(f);
 assert.equal(partial.status,"partially_paid");
 await h.db.query("BEGIN");
 try {
  await h.db.query("DELETE FROM invoice_lines WHERE org_id=$1 AND invoice_id=$2 AND charge_type='rent'",[ORG_ID,f.invoice]);
  assert.equal((await state(f)).status,"paid");
  await assert.rejects(h.db.query("COMMIT"),code("J3202"));
 } finally {await h.db.query("ROLLBACK");}
 assert.deepEqual(await state(f),partial);
});
test("MGT-169-AC6 A4: a paid invoice may not acquire a qualifying occurrence without a decision",async()=>{
 const f=await fixture();
 await confirmPayment(staff(),await submitted(f,TOTAL));
 const other=await sibling(f,DEPOSIT);
 await h.db.query("UPDATE invoice_lines SET charge_type='deposit' WHERE org_id=$1 AND invoice_id=$2",[ORG_ID,other.invoice]);
 await confirmPayment(staff(),await submitted(other,DEPOSIT));
 const before=await state(other);
 assert.equal(before.status,"paid");assert.equal(before.decision,null);
 await h.db.query("BEGIN");
 try {
  await h.db.query(`INSERT INTO app.j32_full_bill_occurrences(org_id,lease_id,month_start,invoice_id,ledger_transaction_id,plan_digest,total_minor,currency,issuer_user_id,snapshot)
   SELECT org_id,lease_id,'2031-01-01',$2,ledger_transaction_id,plan_digest,$3,currency,issuer_user_id,snapshot
   FROM app.j32_full_bill_occurrences WHERE org_id=$1 AND invoice_id=$4`,[ORG_ID,other.invoice,DEPOSIT,f.invoice]);
  await assert.rejects(h.db.query("COMMIT"),code("J3202"));
 } finally {await h.db.query("ROLLBACK");}
 assert.deepEqual(await state(other),before);
 assert.equal((await h.db.query("SELECT count(*)::int n FROM app.j32_full_bill_occurrences WHERE invoice_id=$1",[other.invoice])).rows[0].n,0);
});
for(const resolved of [true,false]) {
 test(`MGT-169-AC6 B4: multi-invoice allocation ${resolved?"creates on later bill":"rolls back earlier bill"}`,async()=>{
  const f=await fixture(resolved),other=await sibling(f);
  const p=await submitted(f,TOTAL+10000);
  const before=await state(f),otherBefore=await state(other);
  if(resolved){
   await confirmPayment(staff(),p);
   assert.equal((await state(other)).status,"paid");
   assert.equal((await state(other)).decision,null);
   const paid=await state(f);
   assert.equal(paid.status,"paid");assert.equal(paid.decision.decision,"created");assert.equal(paid.receipts,1);
  } else {
   await assert.rejects(confirmPayment(staff(),p),code("J3201"));
   assert.deepEqual(await state(f),before);assert.deepEqual(await state(other),otherBefore);
   assert.equal((await h.db.query("SELECT status FROM payments WHERE id=$1",[p])).rows[0].status,"submitted");
  }
 });
}

async function primaryOwners(f:Fixture,count:number) {
 const owners=(await h.db.query("SELECT id FROM contacts WHERE org_id=$1 AND is_owner ORDER BY id LIMIT $2",[ORG_ID,count])).rows;
 assert.equal(owners.length,count);
 for(const {id} of owners){
  await h.db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary) VALUES($1,$2,$3,$4,true)",[ORG_ID,f.property,id,count===1?10000:5000]);
  await h.db.query("INSERT INTO app.b135_owner_custodian_versions(org_id,owner_contact_id,custodian,recorded_by,request_id) VALUES($1,$2,'owner',$3,$4)",[ORG_ID,id,USERS.admin,randomUUID()]);
 }
}
test("MGT-169-AC6 B5: actual confirming manager, completing date and homogeneous cash, after OFF",async()=>{
 const f=await fixture(true,"accountant");
 assert.equal((await h.db.query("SELECT issuer_user_id FROM app.j32_full_bill_occurrences WHERE invoice_id=$1",[f.invoice])).rows[0].issuer_user_id,USERS.accountant);
 assert.equal((await h.db.query("SELECT recorded_by FROM app.b135_property_custodian_versions WHERE property_id=$1",[f.property])).rows[0].recorded_by,USERS.admin);
 await confirmPayment(staff("manager"),await submitted(f,10000,"cash","2026-12-01"));
 await reconcileUnbilledElectricityForTest(h.db,ORG_ID);
 await global("full_bill_v1",false);
 await confirmPayment(staff("manager"),await submitted(f,TOTAL-10000,"cash","2026-12-06"));
 assert.deepEqual((await h.db.query("SELECT created_by,received_on::text,method FROM app.deposit_receipts WHERE lease_id=$1",[f.lease])).rows,[{created_by:USERS.manager,received_on:"2026-12-06",method:"cash"}]);
 assert.equal((await state(f)).decision.decision,"created");
});
for(const count of [1,2]){
 test(`MGT-169-AC6 B5: ${count} primary owner(s) without property override`,async()=>{
  const f=await fixture(false);
  await primaryOwners(f,count);
  const p=await submitted(f,TOTAL);
  if(count===1){
   await confirmPayment(staff(),p);
   assert.equal((await state(f)).decision.decision,"created");
   assert.equal((await h.db.query("SELECT deposit_custodian FROM app.deposit_receipts WHERE lease_id=$1",[f.lease])).rows[0].deposit_custodian,"owner");
  } else {
   const before=await state(f);
   await assert.rejects(confirmPayment(staff(),p),code("J3201"));
   assert.deepEqual(await state(f),before);
  }
 });
}
test("MGT-169-AC6 B5: subsequent complete bill carries no deposit and makes no decision",async()=>{
 const f=await fixture();
 await confirmPayment(staff(),await submitted(f,TOTAL));
 const c=await h.begin("admin");
 let invoice:string;
 try {
  const preview=await h.call(c,"j32_full_bill_preview",["2031-01-01"]) as unknown as {rows:{leaseId:string;state:string;digest:string}[]};
  const row=preview.rows.find(r=>r.leaseId===f.lease);
  assert.equal(row?.state,"ready");
  const out=await h.call(c,"j32_full_bill_issue",[randomUUID(),f.lease,"2031-01-01",row?.digest]) as unknown as {status:string;invoiceId:string};
  assert.equal(out.status,"created");invoice=out.invoiceId;
  await c.query("COMMIT");
 } finally {await h.close(c);}
 const row=(await h.db.query(`SELECT i.total_minor::text total,o.snapshot->'plan'->'firstBill' AS first,
 (SELECT count(*)::int FROM invoice_lines WHERE invoice_id=i.id AND charge_type='deposit') deposits
 FROM invoices i JOIN app.j32_full_bill_occurrences o ON o.invoice_id=i.id WHERE i.id=$1`,[invoice])).rows[0];
 assert.equal(row.first,false);assert.equal(row.deposits,0);
 await confirmPayment(staff(),await submitted({...f,invoice},Number(row.total)));
 const paid=await state({...f,invoice});
 assert.equal(paid.status,"paid");assert.equal(paid.decision,null);assert.equal(paid.receipts,1);
});

async function waitForBlockedConfirmation(pid:number) {
 const deadline=Date.now()+2000;
 while(Date.now()<deadline){
  const {rows}=await h.db.query(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
   WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))) waiting`,[pid]);
  if(rows[0].waiting)return;
  await new Promise(resolve=>setTimeout(resolve,20));
 }
 assert.fail("confirmation did not wait behind the held manual receipt transaction");
}
test("MGT-169-AC6 B6: manual receipt transaction serializes with final confirmation",async()=>{
 const f=await fixture(),p=await submitted(f,TOTAL);
 const c=await h.begin("admin");
 let confirmation:Promise<unknown>|undefined;
 try {
  const pid=(await c.query("SELECT pg_backend_pid() pid")).rows[0].pid;
  const r=await h.call(c,"b011_receipt_write",[randomUUID(),f.lease,null,null,"2026-12-05",String(DEPOSIT),"bank_transfer",null,false,null,null,null]);
  assert.equal(r.status,"saved");
  confirmation=confirmPayment(staff(),p);
  // Attach the rejection observer immediately while waiting for the barrier.
  void confirmation.catch(()=>undefined);
  await waitForBlockedConfirmation(pid);
  await c.query("COMMIT");
  await confirmation;
  const paid=await state(f);
  assert.equal(paid.status,"paid");assert.equal(paid.decision.decision,"matched");
  assert.equal(paid.decision.receipt_id,r.receiptId);assert.equal(paid.receipts,1);
 } finally {await h.close(c);await confirmation?.catch(()=>undefined);}
});
test("MGT-170 B6: held registration transaction prevents concurrent OFF",async()=>{
 const f=await fixture(),{insert}=await registrationFixture(f);
 // Both connections belong to the isolated harness clone. The registration
 // transaction is held open while another owner connection attempts OFF.
 const c=new Client({connectionString:process.env.DATABASE_URL});
 await c.connect();
 try {
  await h.db.query("BEGIN");
  const reg=await insert(h.db);
  await assert.rejects(c.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',false,'allowed_org_ids','[]'::jsonb) WHERE key='full_bill_v1'"),(e:unknown)=>code("55P03")(e)&&e instanceof Error&&e.message.includes("j32_preflight_busy"));
  await assert.rejects(c.query("UPDATE organizations SET feature_flags=feature_flags||'{\"full_bill_v1\":false}'::jsonb WHERE id=$1",[ORG_ID]),(e:unknown)=>code("55P03")(e)&&e instanceof Error&&e.message.includes("j32_preflight_busy"));
  await h.db.query("COMMIT");
  assert.equal((await h.db.query("SELECT app.j32_flag_on($1,'full_bill_v1') enabled",[ORG_ID])).rows[0].enabled,true);
  await assert.rejects(global("full_bill_v1",false),code("J3214"));
  await h.db.query("SELECT app.j32_electricity_withdraw($1,'released',$2)",[reg,USERS.admin]);
  await global("full_bill_v1",false);
 } finally {await h.db.query("ROLLBACK");await c.end();}
});

// Round 7: use the same real confirmation and receipt gateways as the app.
async function ownerCollector(f:Fixture) {
 await enable("payment_results_v2");
 const owner=(await h.db.query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_owner AND archived_at IS NULL",[ORG_ID,USERS.owner])).rows[0].id;
 await h.db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary) VALUES($1,$2,$3,10000,true)",[ORG_ID,f.property,owner]);
 await h.db.query("INSERT INTO app.b010_lease_collectors(org_id,lease_id,collector,owner_contact_id) VALUES($1,$2,'owner',$3)",[ORG_ID,f.lease,owner]);
 return owner;
}
for(const direct of [true,false]){
 test(`MGT-169-AC6 r7: ${direct?"owner direct":"staff owner proxy"} records actual confirmer`,async()=>{
  const f=await fixture(),owner=await ownerCollector(f),p=await submitted(f,TOTAL);
  const actor:Session=direct?{...staff(),kind:"owner",role:null,userId:USERS.owner,sessionId:h.sessions.owner,leaseId:f.lease}:staff("manager");
  if(!direct)await assert.rejects(confirmPayment(actor,p),(e:unknown)=>e instanceof FlowError&&e.key==="errors.proxyOwnerConfirmRequired");
  await confirmPayment(actor,p,direct?{}:{proxyOwnerConfirmed:true});
  const paid=await state(f);
  assert.equal(paid.status,"paid");assert.equal(paid.decision.decision,"created");assert.equal(paid.receipts,1);
  assert.deepEqual((await h.db.query("SELECT created_by,actor_role,source_invoice_id FROM app.deposit_receipts WHERE org_id=$1 AND lease_id=$2",[ORG_ID,f.lease])).rows,[{created_by:actor.userId,actor_role:direct?"owner":"manager",source_invoice_id:f.invoice}]);
  assert.deepEqual((await h.db.query("SELECT confirmed_via,actor_user_id,on_behalf_of_owner_contact_id FROM app.b010_payment_confirmations WHERE org_id=$1 AND payment_id=$2",[ORG_ID,p])).rows,[{confirmed_via:direct?"owner_direct":"staff_proxy",actor_user_id:actor.userId,on_behalf_of_owner_contact_id:direct?null:owner}]);
 });
}

test("MGT-110 r7: real deposit page reader distinguishes sourced and manual receipts",async()=>{
 const f=await fixture();
 await confirmPayment(staff("manager"),await submitted(f,TOTAL));
 const paid=await state(f);
 assert.equal(paid.decision.decision,"created");
 assert.deepEqual((await h.db.query("SELECT created_by,actor_role FROM app.deposit_receipts WHERE lease_id=$1",[f.lease])).rows,[{created_by:USERS.manager,actor_role:"manager"}]);
 const view=await readReceipts(staff(),async()=>f.lease);
 assert.equal(view.status,"ready");
 assert.ok(Array.isArray(view.receipts));
 const auto=(view.receipts as ReceiptRow[]).find(r=>r.receiptId===paid.decision.receipt_id);
 assert.ok(auto);assert.equal(auto.createdBy,USERS.manager);
 assert.equal(auto.sourceInvoiceId,f.invoice);
 assert.equal(receiptSourceLabel(auto),"來自第一期帳單");
 const other=await fixture(),manual=await receipt(other);
 const manualView=await readReceipts(staff(),async()=>other.lease);
 assert.equal(manualView.status,"ready");assert.ok(Array.isArray(manualView.receipts));
 const row=(manualView.receipts as ReceiptRow[]).find(r=>r.receiptId===manual.receiptId);
 assert.ok(row);assert.equal(row.sourceInvoiceId,undefined);assert.equal(receiptSourceLabel(row),null);
});

async function assertFirstBillLines(f:Fixture,count:number){
 const row=(await h.db.query(`SELECT o.snapshot->'plan'->'firstBill' AS first,i.total_minor::text AS total,
 (SELECT count(*)::int FROM invoice_lines il WHERE il.org_id=i.org_id AND il.invoice_id=i.id AND il.charge_type='deposit' AND il.amount_minor>0) deposits,
 (SELECT count(*)::int FROM invoice_lines il WHERE il.org_id=i.org_id AND il.invoice_id=i.id AND il.charge_type='deposit') all_deposits
 FROM app.j32_full_bill_occurrences o JOIN invoices i ON (i.org_id,i.id)=(o.org_id,o.invoice_id) WHERE o.org_id=$1 AND o.invoice_id=$2`,[ORG_ID,f.invoice])).rows[0];
 assert.equal(row.first,true);assert.equal(row.deposits,count);assert.equal(row.all_deposits,count);
 return Number(row.total);
}
for(const count of [0,2]){
 test(`MGT-169-AC6 r7: firstBill=true with ${count} positive deposit lines is not qualifying`,async()=>{
  const f=await fixture(true,"admin",count===0?0:DEPOSIT);
  if(count===2)await h.db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,99,'deposit','Synthetic second deposit',100,100)",[ORG_ID,f.invoice]);
  const total=await assertFirstBillLines(f,count);
  await confirmPayment(staff(),await submitted(f,total));
  const paid=await state(f);
  assert.equal(paid.status,"paid");assert.equal(paid.decision,null);assert.equal(paid.receipts,0);
 });
}
test("MGT-169-AC6 r7: receipt date is completing payment, not latest paid_on",async()=>{
 const f=await fixture();
 await confirmPayment(staff(),await submitted(f,10000,"cash","2026-12-10"));
 assert.equal((await state(f)).status,"partially_paid");
 await confirmPayment(staff(),await submitted(f,TOTAL-10000,"cash","2026-12-06"));
 assert.equal((await state(f)).decision.decision,"created");
 assert.deepEqual((await h.db.query("SELECT received_on::text FROM app.deposit_receipts WHERE lease_id=$1",[f.lease])).rows,[{received_on:"2026-12-06"}]);
});
test("MGT-169-AC6 r7: reversed partial cash does not contaminate completing transfer method",async()=>{
 const f=await fixture(),p1=await submitted(f,10000,"cash");
 await confirmPayment(staff(),p1);
 assert.equal((await state(f)).status,"partially_paid");
 await reversePayment(staff(),p1,"Synthetic partial reversal before completion");
 assert.equal((await state(f)).status,"open");
 assert.equal((await h.db.query("SELECT status FROM payments WHERE id=$1",[p1])).rows[0].status,"reversed");
 assert.equal((await h.db.query("SELECT count(*)::int n FROM payment_allocations WHERE org_id=$1 AND payment_id=$2 AND invoice_id=$3",[ORG_ID,p1,f.invoice])).rows[0].n,1);
 await confirmPayment(staff(),await submitted(f,TOTAL,"bank_transfer"));
 assert.equal((await state(f)).decision.decision,"created");
 assert.deepEqual((await h.db.query("SELECT method FROM app.deposit_receipts WHERE lease_id=$1",[f.lease])).rows,[{method:"bank_transfer"}]);
});
test("MGT-170 r7: deposit flag DELETE and org key removal refused while full bill ON",async()=>{
 await fixture();
 await assert.rejects(h.db.query("DELETE FROM platform_settings WHERE key='deposit_settlement'"),code("J3215"));
 await assert.rejects(h.db.query("UPDATE organizations SET feature_flags=feature_flags-'deposit_settlement' WHERE id=$1",[ORG_ID]),code("J3215"));
 for(const key of ["full_bill_v1","deposit_settlement"])assert.equal((await h.db.query("SELECT app.j32_flag_on($1,$2) enabled",[ORG_ID,key])).rows[0].enabled,true);
});
test("MGT-170 r7: INSERT activation cannot evade readiness",async()=>{
 await setFullBillReadinessForTest(h.db,false);
 await h.fixture();await enable("deposit_settlement");await allCustodians();
 await h.db.query("DELETE FROM platform_settings WHERE key='full_bill_v1'");
 await org("full_bill_v1",true);
 assert.equal((await h.db.query("SELECT app.j32_mgt170_ready() ready")).rows[0].ready,false);
 await assert.rejects(h.db.query("INSERT INTO platform_settings(key,value) VALUES('full_bill_v1',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))",[ORG_ID]),code("J3213"));
 assert.equal((await h.db.query("SELECT count(*)::int n FROM platform_settings WHERE key='full_bill_v1'")).rows[0].n,0);
});
test("MGT-170 r7: malformed controls evaluate OFF without JSON casts",async()=>{
 await fixture();
 for(const allowed of [{}, "x", ["not-a-uuid"]]){
  await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',$1::jsonb) WHERE key='full_bill_v1'",[JSON.stringify(allowed)]);
  const row=(await h.db.query("SELECT app.j32_effective_value(o.id,o.feature_flags,'full_bill_v1',p.value) effective,app.j32_flag_on(o.id,'full_bill_v1') enabled FROM organizations o CROSS JOIN platform_settings p WHERE o.id=$1 AND p.key='full_bill_v1'",[ORG_ID])).rows[0];
  assert.deepEqual(row,{effective:false,enabled:false});
 }
 await global("full_bill_v1",true);
 // Non-object org flag values also fail closed in the strict predicate.
 for(const malformed of [null, [], {}]){
  assert.equal((await h.db.query("SELECT app.j32_effective_value($1,$2::jsonb,'full_bill_v1',value) enabled FROM platform_settings WHERE key='full_bill_v1'",[ORG_ID,JSON.stringify(malformed)])).rows[0].enabled,false);
 }
 await h.db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"full_bill_v1\":\"true\"}'::jsonb WHERE id=$1",[ORG_ID]);
 assert.deepEqual((await h.db.query("SELECT app.j32_effective_value(o.id,o.feature_flags,'full_bill_v1',p.value) effective,app.j32_flag_on(o.id,'full_bill_v1') enabled FROM organizations o CROSS JOIN platform_settings p WHERE o.id=$1 AND p.key='full_bill_v1'",[ORG_ID])).rows[0],{effective:false,enabled:false});
});
test("MGT-170 r7: ended lease's unbilled registration still prevents OFF",async()=>{
 const f=await fixture(),{insert}=await registrationFixture(f);
 await insert();
 await h.db.query("UPDATE leases SET status='ended',end_date='2031-01-31' WHERE id=$1",[f.lease]);
 assert.equal((await h.db.query("SELECT status FROM leases WHERE id=$1",[f.lease])).rows[0].status,"ended");
 await assert.rejects(org("full_bill_v1",false),code("J3214"));
 await assert.rejects(global("full_bill_v1",false),code("J3214"));
});
test("MGT-170 r7: void invoice allocation pointer is consumed under S1/S2b rules",async()=>{
 const f=await fixture(),{line,insert}=await registrationFixture(f);
 await insert();
 // S1 explicitly consumes registrations regardless of invoice status; S2b
 // likewise treats the allocation pointer as billed (not a withdrawal).
 const invoice=(await h.db.query(`INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,status,source,void_reason)
 VALUES($1,$2,$3,$4,$5,'TWD','2031-02-01','void','recurring','Synthetic void') RETURNING id`,[ORG_ID,f.property,f.lease,f.payer,randomUUID()])).rows[0].id;
 await h.db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor,allocation_line_id) VALUES($1,$2,1,'utility','Synthetic consumed registration',1000,1000,$3)",[ORG_ID,invoice,line]);
 assert.deepEqual((await h.db.query("SELECT i.id,i.status FROM invoice_lines il JOIN invoices i ON i.id=il.invoice_id AND i.org_id=il.org_id WHERE il.org_id=$1 AND il.allocation_line_id=$2",[ORG_ID,line])).rows,[{id:invoice,status:"void"}]);
 await org("full_bill_v1",false);
 assert.equal((await h.db.query("SELECT app.j32_flag_on($1,'full_bill_v1') enabled",[ORG_ID])).rows[0].enabled,false);
 await org("full_bill_v1",true);
 await global("full_bill_v1",false);
 assert.equal((await h.db.query("SELECT app.j32_flag_on($1,'full_bill_v1') enabled",[ORG_ID])).rows[0].enabled,false);
});

test("MGT-169-AC6 r7: line charge type update cannot commit paid qualification without decision",async()=>{
 const f=await fixture(true,"admin",0);
 await confirmPayment(staff(),await submitted(f,await assertFirstBillLines(f,0)));
 const before=await state(f);
 assert.equal(before.status,"paid");assert.equal(before.decision,null);
 await h.db.query("BEGIN");
 try {
  const changed=await h.db.query("UPDATE invoice_lines SET charge_type='deposit' WHERE org_id=$1 AND invoice_id=$2 AND charge_type='rent'",[ORG_ID,f.invoice]);
  assert.equal(changed.rowCount,1);
  await assertFirstBillLines(f,1);
  assert.equal((await state(f)).status,"paid");
  await assert.rejects(h.db.query("COMMIT"),code("J3202"));
 } finally {await h.db.query("ROLLBACK");}
 await assertFirstBillLines(f,0);
 assert.deepEqual(await state(f),before);
});
test("MGT-169-AC6 r7: moving a deposit line onto a paid first bill cannot commit qualification without decision",async()=>{
 const f=await fixture(true,"admin",0),total=await assertFirstBillLines(f,0);
 await confirmPayment(staff(),await submitted(f,total));
 const other=await sibling(f,100);
 await h.db.query("UPDATE invoice_lines SET charge_type='deposit' WHERE org_id=$1 AND invoice_id=$2",[ORG_ID,other.invoice]);
 const before=await state(f),otherBefore=await state(other);
 assert.equal(before.status,"paid");assert.equal(before.decision,null);
 await h.db.query("BEGIN");
 try {
  // Preserve the paid total so the NEW invoice really qualifies at commit.
  await h.db.query("UPDATE invoice_lines SET amount_minor=amount_minor-100,unit_amount_minor=unit_amount_minor-100 WHERE org_id=$1 AND invoice_id=$2 AND charge_type='rent'",[ORG_ID,f.invoice]);
  const moved=await h.db.query("UPDATE invoice_lines SET invoice_id=$3,line_no=99 WHERE org_id=$1 AND invoice_id=$2 AND charge_type='deposit'",[ORG_ID,other.invoice,f.invoice]);
  assert.equal(moved.rowCount,1);
  assert.equal(await assertFirstBillLines(f,1),total);
  assert.equal((await state(f)).status,"paid");
  await assert.rejects(h.db.query("COMMIT"),code("J3202"));
 } finally {await h.db.query("ROLLBACK");}
 await assertFirstBillLines(f,0);
 assert.deepEqual(await state(f),before);assert.deepEqual(await state(other),otherBefore);
});
test("MGT-169-AC6 r7: occurrence invoice_id update is rejected by S2a append-only guard",async()=>{
 const f=await fixture(),other=await sibling(f,DEPOSIT);
 await h.db.query("UPDATE invoice_lines SET charge_type='deposit' WHERE org_id=$1 AND invoice_id=$2",[ORG_ID,other.invoice]);
 // Pay the earlier sibling only, leaving the actual occurrence unpaid.
 await confirmPayment(staff(),await submitted(other,DEPOSIT));
 const before=await state(other);
 assert.equal(before.status,"paid");assert.equal(before.decision,null);
 // S2a refuses UPDATE before C's deferred J3202 trigger can run.
 await assert.rejects(h.db.query("UPDATE app.j32_full_bill_occurrences SET invoice_id=$3 WHERE org_id=$1 AND invoice_id=$2",[ORG_ID,f.invoice,other.invoice]),(e:unknown)=>code("42501")(e)&&e instanceof Error&&e.message.includes("append-only"));
 assert.deepEqual(await state(other),before);
 await assertFirstBillLines(f,1);
});
test("MGT-169-AC6 r7: deposit line removal after paid decision is allowed",async()=>{
 const f=await fixture();
 await confirmPayment(staff(),await submitted(f,TOTAL));
 const before=await state(f);
 assert.equal(before.status,"paid");assert.equal(before.decision.decision,"created");
 const removed=await h.db.query("DELETE FROM invoice_lines WHERE org_id=$1 AND invoice_id=$2 AND charge_type='deposit'",[ORG_ID,f.invoice]);
 assert.equal(removed.rowCount,1);
 await assertFirstBillLines(f,0);
 assert.deepEqual(await state(f),before);
});
test("MGT-169-AC6 r7: payment_results_v2 rollback leaves request reusable",async()=>{
 const f=await fixture(false);
 await enable("payment_results_v2");
 const requestId=randomUUID(),s=staff("manager");
 const input={leaseId:f.lease,amountMajor:TOTAL/100,paidOn:"2026-12-06",last5:"12345",reference:"",requestId};
 const eventState=async()=>(await h.db.query(`SELECT
 (SELECT count(*)::int FROM app.b010_source_events WHERE org_id=$1 AND lease_id=$2 AND kind LIKE 'payment_%') events,
 (SELECT count(*)::int FROM app.b010_payment_commands WHERE org_id=$1 AND actor_id=$3 AND request_id=$4) commands`,[ORG_ID,f.lease,s.userId,requestId])).rows[0];
 const before=await state(f);
 assert.equal(before.status,"open");assert.equal(before.payments,0);assert.equal(before.allocations,0);assert.equal(before.payment_ledger,0);
 assert.deepEqual(await eventState(),{events:0,commands:0});
 await assert.rejects(recordPayment(s,input),(e:unknown)=>code("J3201")(e)&&e instanceof FlowError&&e.key==="errors.firstBillCustodianMissing");
 assert.deepEqual(await state(f),before);
 assert.deepEqual(await eventState(),{events:0,commands:0});
 await custodian(f.property);
 const result=await recordPayment(s,input);
 const paid=await state(f);
 assert.equal(paid.status,"paid");assert.equal(paid.decision.decision,"created");assert.equal(paid.receipts,1);
 assert.equal(paid.payments,1);assert.equal(paid.allocations,1);assert.equal(paid.payment_ledger,1);
 assert.deepEqual(await eventState(),{events:1,commands:1});
 assert.equal((await h.db.query("SELECT payment_id FROM app.b010_payment_commands WHERE org_id=$1 AND actor_id=$2 AND request_id=$3",[ORG_ID,s.userId,requestId])).rows[0].payment_id,result.paymentId);
 assert.deepEqual(await recordPayment(s,input),result);
 assert.deepEqual(await state(f),paid);
 assert.deepEqual(await eventState(),{events:1,commands:1});
});

test("MGT-169-AC6 r7: manual void serializes with confirmation and yields ambiguous history",async()=>{
 const f=await fixture(),manual=await receipt(f),p=await submitted(f,TOTAL);
 const c=await h.begin("admin");
 let confirmation:Promise<unknown>|undefined;
 try {
  const pid=(await c.query("SELECT pg_backend_pid() pid")).rows[0].pid;
  const r=await h.call(c,"b011_receipt_void",[randomUUID(),f.lease,manual.receiptId,manual.revision,"Synthetic void while confirming"]);
  assert.equal(r.status,"saved");
  confirmation=confirmPayment(staff(),p);
  void confirmation.catch(()=>undefined);
  await waitForBlockedConfirmation(pid);
  await c.query("COMMIT");
  await confirmation;
  const paid=await state(f);
  assert.equal(paid.status,"paid");assert.equal(paid.decision.decision,"ambiguous");
  assert.equal(paid.decision.receipt_id,null);assert.equal(paid.receipts,2);assert.equal(paid.audit,1);
  assert.deepEqual((await h.db.query("SELECT event_type,source_invoice_id FROM app.deposit_receipts WHERE lease_id=$1 ORDER BY revision_no",[f.lease])).rows,[{event_type:"receipt",source_invoice_id:null},{event_type:"void",source_invoice_id:null}]);
 } finally {await h.close(c);await confirmation?.catch(()=>undefined);}
});
test("MGT-169-AC6 r7: confirmation waits for B-135 custodian write and observes committed setting",async()=>{
 const f=await fixture(false),p=await submitted(f,TOTAL);
 await org("b135b_custodian_settings",true);
 const c=await h.begin("admin");
 let confirmation:Promise<unknown>|undefined;
 try {
  const pid=(await c.query("SELECT pg_backend_pid() pid")).rows[0].pid;
  const r=await h.call(c,"b135b_set_custodian",[randomUUID(),"property",f.property,"company"]);
  assert.equal(r.status,"ok");
  confirmation=confirmPayment(staff(),p);
  void confirmation.catch(()=>undefined);
  await waitForBlockedConfirmation(pid);
  await c.query("COMMIT");
  await confirmation;
  const paid=await state(f);
  assert.equal(paid.status,"paid");assert.equal(paid.decision.decision,"created");assert.equal(paid.receipts,1);
  assert.equal((await h.db.query("SELECT deposit_custodian FROM app.deposit_receipts WHERE lease_id=$1",[f.lease])).rows[0].deposit_custodian,"company");
 } finally {await h.close(c);await confirmation?.catch(()=>undefined);}
});
