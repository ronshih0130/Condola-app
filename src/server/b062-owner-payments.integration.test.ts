import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TenantPayV3 } from "../components/v3/tenant/pay";
import { brandV3TenantHomeCopy } from "../i18n/lanes/brand-v3-tenant-home";
import { tenantPayView } from "./b090-tenant-pay";
import { changeTenantReport } from "./b117-report-change";
import * as paymentContext from "./b062-owner-payment-context";
import * as payments from "./b062-owner-payments";
import * as governance from "./b017-custom-role-governance";
import * as brand from "./brand-v3";
import { asApiRole } from "./esign/line-source-guard.test";
import { decideOwnerPayment, ownerPendingPayments, ownerPaymentRecords } from "./b062-owner-payments";
import { confirmPayment, dbCodeOf, rejectPayment } from "./domain";
import { isOwnerPaymentPersona, lockOwnerDecision, ownerPaymentsEnabled } from "./b062-owner-payment-context";
import { tx } from "./db";
import { requireOrgScope } from "./org-guard";
import { rejectedReportHistory } from "./b169-history";
import { centerSessionItems } from "./notification-center";
import { decisionSession, selectOwnerAccount, setOwnerPaymentFlags, syntheticOwner } from "./b062-owner-payments.test.fixture";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL,process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
let db: Client;
test.before(async()=>{
  clone=await cloneTestDatabase();
  db=new Client({connectionString:process.env.DATABASE_URL});
  await db.connect();
});
test.after(async()=>{try{await db?.end();}finally{await clone?.cleanup();}});

test("OWN-38 AC1–AC9 owner payment decisions use the selected account, preview and immutable rejection provenance", async t=>{
  await setOwnerPaymentFlags(db,true);
  await setOwnerPaymentFlags(db,true,["brand_v2","brand_v3","notification_events_v2","notification_delivery_v2","handoff_notifications_v3"]);
  const owner=await syntheticOwner(db,ORG_ID,"Synthetic collecting owner");
  const coOwner=await syntheticOwner(db,ORG_ID,"Synthetic co-owner");
  const other=await syntheticOwner(db);
  const foreign=await syntheticOwner(db,ORG2_ID);
  // The denials below are real owner personas with a current property
  // elsewhere, not simply a user lacking an owner relationship.
  for(const actor of [other,foreign]){
    const property=(await db.query<{id:string}>("INSERT INTO public.properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic unrelated','TW','TWD','Asia/Taipei') RETURNING id::text",[actor.session.orgId])).rows[0].id;
    await db.query("INSERT INTO public.property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary,effective_from) VALUES($1,$2,$3,10000,true,current_date-365)",[actor.session.orgId,property,actor.contact]);
  }
  const manager=await decisionSession(db,USERS.manager,"staff","manager");
  const payer=await decisionSession(db,USERS.tenant,"tenant");
  const coTenant=await decisionSession(db,USERS.tenant2,"tenant");
  const contact=async(user:string)=>(await db.query<{id:string}>("SELECT id::text FROM public.contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant AND archived_at IS NULL LIMIT 1",[ORG_ID,user])).rows[0].id;
  const payerId=await contact(payer.userId),coPayerId=await contact(coTenant.userId);
  const q=(sql:string,args:unknown[]=[])=>db.query(sql,args);
  const month=(await q("SELECT date_trunc('month',current_date)::date::text AS month")).rows[0].month as string;
  const fixture=async()=>{
    const property=(await q("INSERT INTO public.properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic OWN-38','TW','TWD','Asia/Taipei') RETURNING id::text",[ORG_ID])).rows[0].id as string;
    await q("INSERT INTO public.property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary,effective_from) VALUES($1,$2,$3,5000,true,current_date-365),($1,$2,$4,5000,false,current_date-365)",[ORG_ID,property,owner.contact,coOwner.contact]);
    const unit=(await q("INSERT INTO public.units(org_id,property_id,label) VALUES($1,$2,'Synthetic') RETURNING id::text",[ORG_ID,property])).rows[0].id;
    const lease=(await q("INSERT INTO public.leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported',current_date-60,current_date+365,'TWD',0) RETURNING id::text",[ORG_ID,property,unit])).rows[0].id as string;
    await q("INSERT INTO public.lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary'),($1,$2,$4,'co_tenant')",[ORG_ID,lease,payerId,coPayerId]);
    await selectOwnerAccount(db,ORG_ID,property,lease,owner.contact);
    const bill=async(offset:number)=>{
      const id=(await q("INSERT INTO public.invoices(org_id,property_id,lease_id,invoice_number,currency,issue_date,due_date,period_start,status) VALUES($1,$2,$3,$4,'TWD',($5::date+($6::int*interval '1 month'))::date,($5::date+($6::int*interval '1 month'))::date+4,($5::date+($6::int*interval '1 month'))::date,'open') RETURNING id::text",[ORG_ID,property,lease,randomUUID(),month,offset])).rows[0].id as string;
      await q("INSERT INTO public.invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic',1500000,1500000)",[ORG_ID,id]);
      return id;
    };
    const first=await bill(0),second=await bill(1);
    const report=async(amount=2000000)=>(await q("INSERT INTO public.payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by,payer_account_last5) VALUES($1,$2,$3,$4,'TWD',$5,current_date,'bank_transfer','submitted','tenant_portal',$6,'12345') RETURNING id::text",[ORG_ID,property,lease,payerId,amount,payer.userId])).rows[0].id as string;
    return {property,lease,first,second,report};
  };
  const preview=async(id:string)=>{
    const result=await ownerPendingPayments(owner.session,id);
    assert.equal(result.state,"ready");
    if(result.state!=="ready")throw Error("preview not ready");
    assert.equal(result.rows.length,1);
    assert.ok(result.rows[0].preview);
    return result.rows[0].preview;
  };
  const status=async(id:string)=>(await q("SELECT status::text FROM public.payments WHERE id=$1",[id])).rows[0].status;
  const allocations=async(id:string)=>(await q("SELECT a.invoice_id::text,a.amount_minor::text FROM public.payment_allocations a JOIN public.invoices i ON i.org_id=a.org_id AND i.id=a.invoice_id WHERE a.payment_id=$1 ORDER BY i.due_date,i.created_at,i.id",[id])).rows;
  const reject=(id:string)=>decideOwnerPayment(owner.session,"reject",{paymentId:id,reason:"  Synthetic correction  "});
  const source=async(id:string)=>(await q("SELECT kind,source,actor_id::text FROM app.b010_source_events WHERE payment_id=$1",[id])).rows;

  await t.test("OWN-38-AC1 OWN-38-AC2 OWN-38-AC3 OWN-38-AC5 OWN-38-AC6 OWN-38-AC7 link → report → confirm, duplicate has no financial writes",async()=>{
    const f=await fixture();
    assert.deepEqual(await ownerPendingPayments(owner.session),{state:"ready",rows:[]},"unpaid bills without reports create no rows");
    const id=await f.report();
    const listed=await ownerPendingPayments(owner.session);
    assert.equal(listed.state,"ready");
    if(listed.state==="ready") assert.deepEqual(listed.rows.map(r=>r.id),[id],"one row for the report, not one per bill");
    const link = new URL("/o?payment=" + id, "https://example.invalid");
    const p=await preview(link.searchParams.get("payment")!);
    assert.deepEqual(p.plan.map(a=>[a.invoiceId,a.amountMinor,a.remainingMinor]),[[f.first,"1500000","0"],[f.second,"500000","1000000"]]);
    assert.deepEqual(await decideOwnerPayment(owner.session,"confirm",{paymentId:id,version:p.version}),{ok:true});
    assert.equal(await status(id),"confirmed");
    assert.deepEqual(await allocations(id),p.plan.map(a=>({invoice_id:a.invoiceId,amount_minor:a.amountMinor})));
    assert.deepEqual((await q("SELECT status::text,balance_minor::text FROM public.invoices WHERE id=ANY($1::uuid[]) ORDER BY due_date",[[f.first,f.second]])).rows,p.plan.map(a=>({status:a.status,balance_minor:a.remainingMinor})));
    assert.deepEqual(await source(id),[{kind:"payment_confirmed",source:"payment_result_in_app_only",actor_id:owner.session.userId}]);
    // Spec-Change: OWN-38-AC6 (CoS 12/24): the payer's LINE message about the owner's decision; still no Email event below.
    assert.deepEqual((await q("SELECT kind FROM app.b120_handoff_events WHERE source_table='payments' AND source_id=$1",[id])).rows.map(r=>r.kind).sort(),["owner_payment_reported","payment_confirmed"]);
    assert.equal((await q("SELECT 1 FROM app.b028_notification_events WHERE source_table='payments' AND source_id=$1",[id])).rowCount,0);
    const recipients=(await q("SELECT r.id::text,r.principal_user_id::text FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.org_id=r.org_id AND e.id=r.event_id JOIN app.b017_occurrences n ON n.org_id=e.org_id AND n.id=e.neutral_source_id WHERE n.payment_id=$1 AND e.kind='payment_confirmed'",[id])).rows;
    assert.equal(recipients.length,1);assert.equal(recipients[0].principal_user_id,payer.userId);
    assert.ok((await centerSessionItems(payer)).items.some(i=>i.recipient_id===recipients[0].id));
    assert.ok(!(await centerSessionItems(coTenant)).items.some(i=>i.recipient_id===recipients[0].id));
    assert.deepEqual(await ownerPendingPayments(owner.session),{state:"ready",rows:[]});
    const records = await ownerPaymentRecords(owner.session);
    assert.ok(records?.some(row => row.id === id));
    assert.ok(!(await ownerPaymentRecords(other.session))?.some(row => row.id === id));
    assert.deepEqual(await decideOwnerPayment(owner.session,"confirm",{paymentId:id,version:p.version}),{ok:false,reason:"duplicate"});
    assert.deepEqual(await allocations(id),p.plan.map(a=>({invoice_id:a.invoiceId,amount_minor:a.amountMinor})));
  });

  await t.test("OWN-38: the page and the records know which payment paid more than rent",async()=>{
    const f=await fixture();
    const line=(bill:string,no:number,type:string,minor:number)=>q("INSERT INTO public.invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,$3,$4,'Synthetic',$5::bigint,$5::bigint)",[ORG_ID,bill,no,type,minor]);
    await line(f.first,2,"utility",0);await line(f.second,2,"utility",50000);
    const pending=async(id:string)=>{const listed=await ownerPendingPayments(owner.session,id);assert.ok(listed.state==="ready");return listed.rows[0];};
    const confirm=async(id:string)=>assert.deepEqual(await decideOwnerPayment(owner.session,"confirm",{paymentId:id,version:(await preview(id)).version}),{ok:true});
    const rent=await f.report(1500000);
    assert.equal((await pending(rent)).moreThanRent,undefined,"rent, and electricity of 0");
    await confirm(rent);
    const mixed=await f.report(1000000);
    assert.deepEqual((await pending(mixed)).moreThanRent,[f.second]);
    await confirm(mixed);
    const records=await ownerPaymentRecords(owner.session);
    assert.deepEqual([rent,mixed].map(id=>records?.find(row=>row.id===id)?.moreThanRent),[undefined,true]);
  });

  await t.test("OWN-38-AC6 tenant RT-PAY renders paid after owner confirms", async () => {
    await setOwnerPaymentFlags(db,true,["tenant_payment_history"]);
    const f = await fixture(), id = await f.report(3000000);
    const p = await preview(id);
    assert.deepEqual(await decideOwnerPayment(owner.session,"confirm",{paymentId:id,version:p.version}),{ok:true});
    const view = await tenantPayView({...payer,leaseId:f.lease},f.lease);
    assert.ok(view.state === "ready");
    assert.equal(view.pay.badge.kind,"paid");
    const html = renderToStaticMarkup(React.createElement(TenantPayV3,{
      view,locale:"zh-TW",place:"Synthetic OWN-38",company:"Synthetic",brand:"v3"
    }));
    // Spec-Change: OWN-38-AC6 — RT-PAY paid markup on main (644d7521)
    assert.ok(view.pay.headline.kind === "paid");
    const copy = brandV3TenantHomeCopy("zh-TW");
    const paidLead = copy.paid.replace("{month}", copy.month(view.pay.headline.month));
    assert.match(html, /<section[^>]*data-testid="tenant-pay-v3"[^>]*data-headline="paid"[^>]*>/);
    assert.ok(html.includes(`<h1 class="t-pay-lead">${paidLead}</h1>`), "RT-PAY displays the paid lead sentence");
    assert.doesNotMatch(html,/data-testid="tenant-pay-report"/);
  });

  let rejectedId:string,rejectedLease:string;
  await t.test("quiet owner rejection: submitted-only, fixed invoice, payer-only bell, recorded actor and staff history",async()=>{
    const f=await fixture();rejectedId=await f.report(500000);rejectedLease=f.lease;
    const p=await preview(rejectedId);
    assert.ok(p.plan.length);
    assert.deepEqual(await reject(rejectedId),{ok:true});
    const payment=(await q("SELECT status::text,rejected_reason,rejected_row_invoice_id::text FROM public.payments WHERE id=$1",[rejectedId])).rows[0];
    assert.deepEqual(payment,{status:"rejected",rejected_reason:"Synthetic correction",rejected_row_invoice_id:f.first});
    assert.deepEqual(await allocations(rejectedId),[]);
    assert.equal((await q("SELECT 1 FROM public.ledger_transactions WHERE source_table='payments' AND source_id=$1",[rejectedId])).rowCount,0);
    assert.deepEqual(await source(rejectedId),[{kind:"payment_rejected",source:"payment_result_in_app_only",actor_id:owner.session.userId}]);
    assert.deepEqual((await q("SELECT actor_id::text,actor_role FROM app.b062_rejection_actors WHERE org_id=$1 AND payment_id=$2",[ORG_ID,rejectedId])).rows,[{actor_id:owner.session.userId,actor_role:"owner"}]);
    const history=await rejectedReportHistory(manager,f.lease,month.slice(0,7));
    assert.equal(history.state,"ready");
    if(history.state==="ready")assert.deepEqual(history.lines.find(l=>l.id===rejectedId)?.actor,{role:"owner",name:owner.name});
    const recipient=(await q("SELECT r.id::text,r.principal_user_id::text FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.org_id=r.org_id AND e.id=r.event_id JOIN app.b017_occurrences n ON n.org_id=e.org_id AND n.id=e.neutral_source_id WHERE n.payment_id=$1",[rejectedId])).rows;
    assert.equal(recipient.length,1);assert.equal(recipient[0].principal_user_id,payer.userId);
    assert.ok((await centerSessionItems(payer)).items.some(i=>i.recipient_id===recipient[0].id));
    assert.ok(!(await centerSessionItems(coTenant)).items.some(i=>i.recipient_id===recipient[0].id));
    assert.deepEqual(await reject(rejectedId),{ok:false,reason:"changed"});
  });

  await t.test("OWN-38-AC9 stale rejection witness after tenant edits report", async () => {
    await setOwnerPaymentFlags(db,true,["tenant_report_edit"]);
    const f = await fixture(), id = await f.report(500000);
    const opened = await ownerPendingPayments(owner.session,id);
    assert.ok(opened.state === "ready" && opened.rows.length === 1);
    const witness = opened.rows[0].rejectionVersion;
    const edited = await changeTenantReport({...payer,leaseId:f.lease}, {
      kind:"edit",paymentId:id,requestId:randomUUID(),amountMajor:4000,
      paidOn:(await q("SELECT current_date::text AS day")).rows[0].day,last5:"54321"
    });
    assert.ok(edited.state === "changed" && edited.newPaymentId);
    const successor = edited.newPaymentId;
    // B-117 replaces the row. Exercise both the original stale ID and the
    // submitted successor paired with the old witness, which isolates the
    // witness check from the terminal-status check.
    const code = ts.transpileModule(readFileSync("src/server/b062-owner-payment-actions.ts","utf8"), {
      compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
    }).outputText;
    const actions: Record<string,unknown> = {};
    const mocks: Record<string,unknown> = {
      "./session": {getSession:async()=>owner.session},
      "./consent-gate": {requireCurrentConsent:async()=>{}},
      "./b017-custom-role-governance":governance, "./brand-v3":brand,
      "./b062-owner-payment-context":paymentContext, "./b062-owner-payments":payments,
    };
    const requireHere = createRequire(import.meta.url);
    new Function("require","exports",code)((name:string)=>mocks[name] ?? requireHere(name),actions);
    const rejectAction = actions.ownerRejectPaymentAction as (body:unknown)=>Promise<payments.OwnerPaymentResult>;
    for (const paymentId of [id,successor]) {
      assert.deepEqual(await rejectAction({paymentId,reason:"Synthetic correction",rejectionVersion:witness}),{ok:false,reason:"changed"});
    }
    assert.equal(await status(id),"replaced");
    assert.equal(await status(successor),"submitted");
    assert.equal((await q("SELECT 1 FROM app.b062_rejection_actors WHERE payment_id=ANY($1::uuid[])",[[id,successor]])).rowCount,0);
    // Leave the shared fixture with no submitted report for later cases.
    await changeTenantReport({...payer,leaseId:f.lease},{kind:"withdraw",paymentId:successor,requestId:randomUUID()});
  });

  await t.test("OWN-38 AC9 M1: duplicate report after all bills are paid can be quietly rejected without an invoice pin",async()=>{
    const f=await fixture(),a=await f.report(3000000),p=await preview(a);
    assert.deepEqual(await decideOwnerPayment(owner.session,"confirm",{paymentId:a,version:p.version}),{ok:true});
    const dup=await f.report(1500000);
    const listed=await ownerPendingPayments(owner.session,dup);
    assert.equal(listed.state,"ready");
    if(listed.state!=="ready")throw Error("pending report unavailable");
    assert.deepEqual(listed.rows.map(r=>[r.id,r.preview]),[[dup,null]]);
    assert.deepEqual(await decideOwnerPayment(owner.session,"confirm",{paymentId:dup,version:p.version}),{ok:false,reason:"changed"});
    assert.equal(await status(dup),"submitted");
    assert.deepEqual(await allocations(dup),[]);
    assert.deepEqual(await source(dup),[]);
    assert.deepEqual(await reject(dup),{ok:true});
    assert.deepEqual((await q("SELECT status::text,rejected_reason,rejected_row_invoice_id::text FROM public.payments WHERE id=$1",[dup])).rows,
      [{status:"rejected",rejected_reason:"Synthetic correction",rejected_row_invoice_id:null}]);
    assert.deepEqual(await allocations(dup),[]);
    assert.deepEqual(await source(dup),[{kind:"payment_rejected",source:"payment_result_in_app_only",actor_id:owner.session.userId}]);
    assert.deepEqual(await ownerPendingPayments(owner.session,dup),{state:"ready",rows:[]});
    assert.deepEqual(await reject(dup),{ok:false,reason:"changed"});
  });

  await t.test("OWN-38 AC9 M1: submitted report on an ended lease can be rejected",async()=>{
    const f=await fixture(),id=await f.report(500000);
    // Exercise the original management population (active/pending_signature only).
    await setOwnerPaymentFlags(db,false,["lease_end_invoices"]);
    await q("UPDATE public.leases SET status='ended' WHERE id=$1",[f.lease]);
    const listed=await ownerPendingPayments(owner.session,id);
    assert.equal(listed.state,"ready");
    if(listed.state!=="ready")throw Error("pending report unavailable");
    assert.deepEqual(listed.rows.map(r=>r.id),[id]);
    assert.deepEqual(await reject(id),{ok:true});
    assert.deepEqual((await q("SELECT status::text,rejected_row_invoice_id::text FROM public.payments WHERE id=$1",[id])).rows,
      [{status:"rejected",rejected_row_invoice_id:null}]);
    assert.deepEqual(await allocations(id),[]);
    assert.deepEqual(await source(id),[{kind:"payment_rejected",source:"payment_result_in_app_only",actor_id:owner.session.userId}]);
  });

  await t.test("OWN-38 AC3/4 M1: a previously valid preview cannot confirm once another report settles all bills",async()=>{
    const f=await fixture(),a=await f.report(3000000),dup=await f.report(1500000);
    const stale=await preview(dup),p=await preview(a);
    assert.deepEqual(await decideOwnerPayment(owner.session,"confirm",{paymentId:a,version:p.version}),{ok:true});
    assert.deepEqual(await decideOwnerPayment(owner.session,"confirm",{paymentId:dup,version:stale.version}),{ok:false,reason:"changed"});
    assert.equal(await status(dup),"submitted");
    assert.deepEqual(await allocations(dup),[]);
    assert.deepEqual(await source(dup),[]);
    assert.deepEqual(await reject(dup),{ok:true});
  });

  await t.test("OWN-38-AC8 other owner, non-collecting co-owner, tenant, staff, other org and OFF cannot confirm or reject",async()=>{
    const f=await fixture(),id=await f.report(500000),p=await preview(id);
    for(const actor of [other.session,coOwner.session,payer,manager,foreign.session,{...owner.session,liveOrgId:ORG2_ID}]) {
      const result=await ownerPendingPayments(actor,id);
      if(result.state==="ready")assert.deepEqual(result.rows,[]);
      assert.equal((await decideOwnerPayment(actor,"confirm",{paymentId:id,version:p.version})).ok,false);
      assert.equal((await decideOwnerPayment(actor,"reject",{paymentId:id,reason:"Synthetic"})).ok,false);
      assert.equal(await status(id),"submitted");
      assert.deepEqual(await allocations(id),[]);assert.deepEqual(await source(id),[]);
    }
    await setOwnerPaymentFlags(db,false,["owner_proxy_confirm"]);
    try {
      assert.equal((await ownerPendingPayments(owner.session,id)).state,"forbidden");
      assert.equal((await decideOwnerPayment(owner.session,"confirm",{paymentId:id,version:p.version})).ok,false);
      assert.equal((await reject(id)).ok,false);
      assert.equal(await status(id),"submitted");
      // The existing staff quiet path continues unchanged while the item is OFF.
      await rejectPayment(manager,id,"Synthetic staff",{quiet:true,bell:true});
      assert.equal(await status(id),"rejected");
      assert.equal((await q("SELECT 1 FROM app.b062_rejection_actors WHERE payment_id=$1",[id])).rowCount,0);
    } finally {await setOwnerPaymentFlags(db,true,["owner_proxy_confirm"]);}
  });

  await t.test("OWN-38-AC4 changed allocations, former collector and manager-won decisions cannot report false success",async()=>{
    const f=await fixture(),id=await f.report(500000),p=await preview(id);
    const prior=await f.report(200000);
    await confirmPayment(manager,prior,{proxyOwnerConfirmed:true,proxyOwnerContactId:owner.contact});
    assert.deepEqual(await decideOwnerPayment(owner.session,"confirm",{paymentId:id,version:p.version}),{ok:false,reason:"changed"});
    assert.equal(await status(id),"submitted");assert.deepEqual(await allocations(id),[]);
    const refreshed=await preview(id);
    await selectOwnerAccount(db,ORG_ID,f.property,f.lease,coOwner.contact);
    assert.deepEqual(await ownerPendingPayments(owner.session,id),{state:"ready",rows:[]});
    assert.deepEqual(await decideOwnerPayment(owner.session,"confirm",{paymentId:id,version:refreshed.version}),{ok:false,reason:"changed"});
    assert.deepEqual(await reject(id),{ok:false,reason:"changed"});
    const won=await fixture(),win=await won.report(500000),w=await preview(win);
    await confirmPayment(manager,win,{proxyOwnerConfirmed:true,proxyOwnerContactId:owner.contact});
    assert.deepEqual(await decideOwnerPayment(owner.session,"confirm",{paymentId:win,version:w.version}),{ok:false,reason:"changed"});
    assert.deepEqual(await reject(win),{ok:false,reason:"changed"});
    const denied=await fixture(),r=await denied.report(500000),rp=await preview(r);
    await rejectPayment(manager,r,"Synthetic",{quiet:true,bell:true});
    assert.deepEqual(await decideOwnerPayment(owner.session,"confirm",{paymentId:r,version:rp.version}),{ok:false,reason:"changed"});
    assert.deepEqual(await reject(r),{ok:false,reason:"changed"});
  });

  await t.test("OWN-38 flag m1: missing or malformed item controls are OFF in SQL and TS",async ft=>{
    const f=await fixture(),id=await f.report(500000),p=await preview(id);
    const valid={enabled:true,allowed_org_ids:[ORG_ID,ORG2_ID],expires_at:"2027-02-01T07:59:59Z"};
    const cases=[
      ["expired expiry",{...valid,expires_at:"2000-01-01T00:00:00Z"}],
      ["missing expiry",{enabled:true,allowed_org_ids:valid.allowed_org_ids}],
      ["non-UUID allowlist entry",{...valid,allowed_org_ids:[...valid.allowed_org_ids,"not-a-uuid"]}],
      ["string enabled",{...valid,enabled:"true"}],
      ["no settings row",null],
    ] as const;
    const sqlFlags=async()=>(await q("SELECT app.b062_enabled($1) AS enabled,app.b062_ready($1) AS ready",[ORG_ID])).rows[0];
    assert.deepEqual(await sqlFlags(),{enabled:true,ready:true});
    assert.equal(await ownerPaymentsEnabled(owner.session),true);
    for(const [label,value] of cases){
      await ft.test(label,async()=>{
        try {
          if(value===null)await q("DELETE FROM public.platform_settings WHERE key='owner_proxy_confirm'");
          else await q("UPDATE public.platform_settings SET value=$1::jsonb WHERE key='owner_proxy_confirm'",[JSON.stringify(value)]);
          // Keep the org opt-in true so only the invalid global control causes OFF.
          assert.equal((await q("SELECT feature_flags->'owner_proxy_confirm' AS flag FROM public.organizations WHERE id=$1",[ORG_ID])).rows[0].flag,true);
          assert.deepEqual(await sqlFlags(),{enabled:false,ready:false});
          assert.equal(await ownerPaymentsEnabled(owner.session),false);
          assert.equal((await ownerPendingPayments(owner.session,id)).state,"forbidden");
          assert.deepEqual(await decideOwnerPayment(owner.session,"confirm",{paymentId:id,version:p.version}),{ok:false,reason:"failed"});
          assert.deepEqual(await reject(id),{ok:false,reason:"failed"});
          assert.equal(await status(id),"submitted");
          assert.deepEqual(await allocations(id),[]);
          assert.deepEqual(await source(id),[]);
        } finally {
          await setOwnerPaymentFlags(db,true,["owner_proxy_confirm"]);
        }
      });
    }
    assert.deepEqual(await sqlFlags(),{enabled:true,ready:true});
    assert.equal(await ownerPaymentsEnabled(owner.session),true);
  });

  await t.test("OWN-38 AC8 m3: active org staff membership denies both decisions even in an owner persona session",async()=>{
    const f=await fixture(),id=await f.report(500000);
    await selectOwnerAccount(db,ORG_ID,f.property,f.lease,coOwner.contact);
    const listed=await ownerPendingPayments(coOwner.session,id);
    assert.equal(listed.state,"ready");
    if(listed.state!=="ready")throw Error("collecting owner not admitted");
    const p=listed.rows[0]?.preview;
    assert.ok(p);
    await q("INSERT INTO public.org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active')",[ORG_ID,coOwner.session.userId]);
    // Preserve the exact live owner session and collector; TS persona and
    // flag admission still pass. The SQL gateway rejects the active staff row.
    assert.equal(isOwnerPaymentPersona(coOwner.session),true);
    assert.equal(await ownerPaymentsEnabled(coOwner.session),true);
    await assert.rejects(tx(coOwner.session.userId,c=>lockOwnerDecision(c,coOwner.session,id),requireOrgScope(coOwner.session)),
      (error:unknown)=>dbCodeOf(error)==="42501");
    assert.deepEqual(await decideOwnerPayment(coOwner.session,"confirm",{paymentId:id,version:p.version}),{ok:false,reason:"changed"});
    assert.deepEqual(await decideOwnerPayment(coOwner.session,"reject",{paymentId:id,reason:"Synthetic"}),{ok:false,reason:"changed"});
    assert.equal(await status(id),"submitted");
    assert.deepEqual(await allocations(id),[]);
    assert.deepEqual(await source(id),[]);
  });

  await t.test("OWN-38-AC7 records gateway denies anon and service role", async()=>{
    for(const role of ["anon","service_role"] as const) {
      await db.query("BEGIN");
      try {
        await asApiRole(db,role);
        await assert.rejects(db.query("SELECT * FROM app.b062_payment_records($1,$2,$3,$4)",[ORG_ID,ORG_ID,"live",owner.session.sessionId]),{code:"42501"});
      } finally { await db.query("ROLLBACK"); }
    }
  });
  await t.test("capture is immutable and private, even for later role changes",async()=>{
    assert.ok(rejectedId);
    const grants=(await q("SELECT role,has_table_privilege(role,'app.b062_rejection_actors','SELECT,INSERT,UPDATE,DELETE,TRUNCATE') AS allowed FROM unnest(ARRAY['anon','authenticated','service_role']) AS role")).rows;
    assert.ok(grants.every(g=>g.allowed===false));
    const anon=(await q(`SELECT has_function_privilege('anon','app.b062_pending_reports(uuid,uuid,text,uuid,uuid)','EXECUTE') AS pending,
      has_function_privilege('anon','app.b062_lock_decision(uuid,uuid,text,uuid,uuid)','EXECUTE') AS decision,
      has_function_privilege('anon','app.b010_emit_quiet_rejection(uuid,uuid)','EXECUTE') AS reject`)).rows[0];
    assert.deepEqual(anon,{pending:false,decision:false,reject:false});
    await assert.rejects(q("UPDATE app.b062_rejection_actors SET actor_role='manager' WHERE payment_id=$1",[rejectedId]),{code:"42501"});
    await assert.rejects(q("DELETE FROM app.b062_rejection_actors WHERE payment_id=$1",[rejectedId]),{code:"42501"});
    await assert.rejects(q("TRUNCATE app.b062_rejection_actors"),{code:"42501"});
    assert.deepEqual((await q("SELECT actor_role FROM app.b062_rejection_actors WHERE payment_id=$1",[rejectedId])).rows,[{actor_role:"owner"}]);
    // The synthetic owner later joins the firm; history still uses the stored owner role.
    await q("INSERT INTO public.org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active')",[ORG_ID,owner.session.userId]);
    const history=await rejectedReportHistory(manager,rejectedLease,month.slice(0,7));
    assert.equal(history.state,"ready");
    if(history.state==="ready") assert.deepEqual(history.lines.find(l=>l.id===rejectedId)?.actor,{role:"owner",name:owner.name});
  });
});
