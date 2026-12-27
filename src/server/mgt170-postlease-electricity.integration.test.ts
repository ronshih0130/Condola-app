import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { readFileSync } from "node:fs";
import { scheduleHarness, ORG_ID, USERS, type Who } from "./r34-handover-schedule-fixtures";
import { ORG2_ID } from "./ids";
import { undoOwnerReport, redoOwnerReport } from "./fixtures/undo-owner-report";
import { issueMoveInInvoice } from "./move-in-invoice";
import { moveInPreview } from "./move-in-preview";
import { projectPostLeaseElectricity } from "./b011-r3mo-projection";
import { r3moAction } from "./b011-r3mo";
import { utilityRunDetail, confirmUtilityRun, registeredElectricityGoesTo } from "./utility-posting";
import { buildStoredConsent } from "./consent";
import type { Session } from "./types";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";

const MONTH="2030-12-01";
type Fixture={org:string;property:string;unit:string;lease:string;payer:string;room:string|null};
let h:Awaited<ReturnType<typeof scheduleHarness>>;
test.beforeEach(async()=>{h=await scheduleHarness();});
test.afterEach(async()=>{await h.cleanup();});
async function call(name:string,args:unknown[],who:Who="admin"){
 const c=await h.begin(who);
 try {const result=await h.call(c,name,args,who);await c.query("COMMIT");return result;}
 finally {await h.close(c);}
}
async function open(f:Fixture,additionalOrgIds:readonly string[]=[]){
 await enableFullBillForTest(h.db,ORG_ID,additionalOrgIds);
 for(const key of ["billing_previews","monthly_rent_posting"]) {
  await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)) WHERE key=$1",[key,ORG_ID]);
  await h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1",[ORG_ID,key]);
 }
 return await call("b011_open",[randomUUID(),f.lease,null]);
}
async function add(f:Fixture,sid:unknown,registrationId:string,rev:unknown,requestId=randomUUID(),who:Who="admin"){
 return call("b011_edit_draft",[requestId,f.lease,sid,rev,"add_electricity",registrationId,null,null,null,null,null],who);
}
async function view(f:Fixture,who:Who="admin"){
 return await call("b011_view",["staff",f.lease],who) as unknown as {postLeaseElectricity?:{registrationId:string;state:string;amountMinor:string;byHand:boolean;deductedMinor:string|null}[];draft:{snapshot:{lines:{lineId:string;sourceElectricityRegistrationId:string;amountMinor:string;note:string;category:string}[]}}};
}
async function fixture(opts: {
  name?: string; rent?: number; start?: string; end?: string | null; moved?: string | null; payerId?: string;
  status?: string; deposit?: number; months?: number | null; org?: string; method?: string; target?: Fixture; byRoom?: boolean; sameRoom?: boolean; currency?: string;
} = {}): Promise<Fixture> {
  const org = opts.org ?? ORG_ID;
  const property = opts.target?.property ?? (await h.db.query("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW',$3,'Asia/Taipei') RETURNING id", [org, opts.name ?? "J32 synthetic",opts.currency??"TWD"])).rows[0].id as string;
  // MGT-198-AC1: under 3.0 the first registration asks who pays 台電. Answered here; these cases are about the tenant's side.
  await h.db.query("INSERT INTO app.property_taipower_payers(org_id,property_id,payer,set_by) VALUES($1,$2,'owner',$3) ON CONFLICT DO NOTHING", [org, property, USERS.admin]);
  const unit = opts.target?.unit ?? (await h.db.query("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method) VALUES($1,$2,'A',$4,$3) RETURNING id", [org, property, opts.method ?? "by_reading",opts.byRoom?"by_room":"whole_unit"])).rows[0].id as string;
  const room=opts.sameRoom?opts.target!.room:opts.byRoom?(await h.db.query("INSERT INTO rooms(org_id,unit_id,label,electricity_method) VALUES($1,$2,$3,'by_reading') RETURNING id",[org,unit,randomUUID()])).rows[0].id as string:null;
  const lease = (await h.db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,target_room_id,status,esign_status,start_date,end_date,moved_out_on,currency,rent_amount_minor,deposit_amount_minor,deposit_months)
    VALUES($1,$2,$3,CASE WHEN $11::uuid IS NULL THEN $3::uuid ELSE NULL END,$11,$4,'imported',$5,$6,$7,$12,$8,$9,$10) RETURNING id`,
    [org, property, unit, opts.status ?? "active", opts.start ?? "2030-01-01", opts.end ?? null, opts.moved ?? null, opts.rent ?? 3000000, opts.deposit ?? 0, opts.months ?? null,room,opts.currency??"TWD"])).rows[0].id as string;
  const payer = opts.payerId ?? (await h.db.query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant LIMIT 1", [org, USERS.tenant])).rows[0]?.id as string;
  if(payer)await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [org, lease, payer]);
  return { org, property, unit, lease, payer,room };
}
async function allocationRun(f: Fixture, amount: number, start = "2030-11-01", end = "2030-11-30",currency="TWD",shared=false,bearer="tenant") {
  // 100 kWh at an exact fixed rate, including odd minor-unit totals. The source bill
  // gives the approved run a matching per-kWh cap without needing an override.
  const rate = amount / 100;
  const meter = (await h.db.query("SELECT id FROM meters WHERE org_id=$1 AND unit_id=$2 AND utility='electricity' AND archived_at IS NULL",[f.org,f.unit])).rows[0]?.id ?? (await h.db.query(`INSERT INTO meters(org_id,property_id,unit_id,utility,payer,split_method,rate_source,rate_minor_per_unit)
    VALUES($1,$2,$3,'electricity','tenant',$5,'fixed_rate',$4) RETURNING id`, [f.org, f.property, f.unit, rate,shared?"even":"none"])).rows[0].id as string;
  const bill = (await h.db.query(`INSERT INTO utility_bills(org_id,meter_id,period_start,period_end,currency,total_usage,total_amount_minor)
    VALUES($1,$2,$3,$4,$6,100,$5) RETURNING id`, [f.org, meter, start, end, amount,currency])).rows[0].id as string;
  const run = (await h.db.query(`INSERT INTO utility_allocation_runs(org_id,meter_id,unit_id,utility_bill_id,period_start,period_end,split_method,rate_source,currency,total_usage,rate_minor_per_unit,total_amount_minor,status,approved_by,approved_at)
    VALUES($1,$2,$3,$4,$5,$6,$11,'fixed_rate',$10,100,$7,$8,'approved',$9,now()) RETURNING id`,
    [f.org, meter, f.unit, bill, start, end, rate, amount, USERS.admin,currency,shared?"even":"none"])).rows[0].id as string;
  const line = (await h.db.query("INSERT INTO utility_allocation_lines(org_id,run_id,lease_id,room_id,share_ratio,allocated_usage,amount_minor,bearer) VALUES($1,$2,$3,$5,1,100,$4,$6) RETURNING id", [f.org, run, f.lease, amount,f.room,bearer])).rows[0].id as string;
  return {run,line};
}
async function registration(f: Fixture, amount: number, start = "2030-11-01", end = "2030-11-30",currency="TWD",shared=false) {
  const {run,line}=await allocationRun(f,amount,start,end,currency,shared);
  const id = (await h.db.query(`INSERT INTO app.j32_electricity_registrations(org_id,lease_id,run_id,allocation_line_id,period_start,period_end,amount_minor,currency,calculation,registered_by)
    VALUES($1,$2,$3,$4,$5,$6,$7,$9,jsonb_build_object('kwh','100','method',CASE WHEN $10::boolean THEN 'even' ELSE 'by_reading' END,'shared',$10::boolean),$8) RETURNING id`,
    [f.org, f.lease, run, line, start, end, amount, USERS.admin,currency,shared])).rows[0].id as string;
  return { id, run, line };
}
async function registrationOnRun(f:Fixture,g:Awaited<ReturnType<typeof registration>>,amount:number,room?:string){
 const line=(await h.db.query("INSERT INTO utility_allocation_lines(org_id,run_id,lease_id,room_id,share_ratio,allocated_usage,amount_minor,bearer) VALUES($1,$2,$3,$4,0.5,100,$5,'tenant') RETURNING id",[f.org,g.run,f.lease,room??f.room,amount])).rows[0].id as string;
 const id=(await h.db.query(`INSERT INTO app.j32_electricity_registrations(org_id,lease_id,run_id,allocation_line_id,period_start,period_end,amount_minor,currency,calculation,registered_by)
 SELECT $1,$2,id,$3,period_start,period_end,$4,currency,'{"kwh":"100","method":"by_reading"}'::jsonb,$5 FROM utility_allocation_runs WHERE id=$6 RETURNING id`,[f.org,f.lease,line,amount,USERS.admin,g.run])).rows[0].id as string;
 return {id,run:g.run,line};
}
async function invoice(f: Fixture, opts: { amount?: number; source?: string; status?: string; start?: string | null; end?: string | null; kind?: string; allocation?: string } = {}) {
  const id = (await h.db.query(`INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,period_start,period_end,status,source,void_reason)
    VALUES($1,$2,$3,$4,$5,'TWD',$6,$7,$8,$9,$10,$11) RETURNING id`,
    [f.org, f.property, f.lease, f.payer, "J32-" + randomUUID(), MONTH, opts.start === undefined ? MONTH : opts.start,
      opts.end === undefined ? "2030-12-31" : opts.end, opts.status ?? "open", opts.source ?? "recurring", opts.status === "void" ? "synthetic void" : null])).rows[0].id as string;
  await h.db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor,service_period,allocation_line_id)
    VALUES($1,$2,1,$3,'Synthetic',$4::bigint,$4::bigint,CASE WHEN $5::date IS NULL THEN NULL ELSE daterange($5::date,$6::date,'[]') END,$7)`,
    [f.org, id, opts.kind ?? "rent", opts.amount ?? 3000000, opts.start === undefined ? MONTH : opts.start,
      opts.end === undefined ? "2030-12-31" : opts.end, opts.allocation ?? null]);
  return id;
}

test("MGT-170 AC1/2: qualification, atomic add, concurrent adds and unlink",async()=>{
 const f=await fixture({status:"ended",end:"2030-11-30"}), other=await fixture({status:"ended",end:"2030-11-30"}), active=await fixture();
 const across=await fixture({org:ORG2_ID,status:"ended",end:"2030-11-30"});
 // Preflight requires deposit, readiness and custodians before full_bill_v1; registrations require
 // the effective flag. Enable both orgs before inserting any registrations (no OFF cleanup needed).
 const o=await open(f,[ORG2_ID]), a=await open(active,[ORG2_ID]);
 const g=await registration(f,861), foreign=await registration(other,345), inLease=await registration(active,555);
 const consumed=await registration(f,200,"2030-10-01","2030-10-31");await invoice(f,{source:"utility",kind:"utility",allocation:consumed.line,amount:200});
 const withdrawn=await registration(f,300,"2030-09-01","2030-09-30");await h.db.query("SELECT app.j32_electricity_withdraw($1,'released',$2)",[withdrawn.id,USERS.admin]);
 const crossOrg=await registration(across,861);
 const after=await registration(f,111,"2030-12-01","2030-12-31");
 assert.equal(o.status,"saved");const sid=o.settlementId;
 assert.deepEqual((await view(f)).postLeaseElectricity?.map(x=>x.registrationId),[g.id]);
 for(const id of [foreign.id,consumed.id,withdrawn.id,inLease.id,crossOrg.id,after.id])assert.equal((await add(f,sid,id,o.revision)).status,"invalid");
 assert.equal((await add(active,a.settlementId,inLease.id,a.revision)).status,"invalid");
 const request=randomUUID();
 const request2=randomUUID();
 const results=await Promise.all([add(f,sid,g.id,o.revision,request),add(f,sid,g.id,o.revision,request2)]);
 const saved=results.find(x=>x.status==="saved");assert.ok(saved);
 assert.equal(results.filter(x=>x.status==="saved").length,1);
 assert.ok(["invalid","stale"].includes(results.find(x=>x.status!=="saved")!.status));
 const replayId=results[0].status==="saved"?request:request2;
 assert.equal((await add(f,sid,g.id,o.revision,replayId)).replayed,true);
 assert.equal((await add(f,sid,g.id,saved.revision)).status,"invalid");
 const v=await view(f);assert.equal(v.postLeaseElectricity?.[0].state,"added");
 assert.equal(v.draft.snapshot.lines[0].category,"電費");
 assert.equal(v.draft.snapshot.lines[0].note,"11/1–11/30，100 度");
 assert.equal(v.draft.snapshot.lines[0].amountMinor,"861");assert.equal(v.draft.snapshot.lines[0].sourceElectricityRegistrationId,g.id);
 // The database link constraint independently rejects nonexistent sources on a local fixture.
 await assert.rejects(h.db.query("UPDATE app.deposit_settlement_lines SET source_electricity_registration_id=$1 WHERE id=$2",[randomUUID(),saved.lineId]),{code:"23503"});

 assert.equal((await call("b011_edit_draft",[randomUUID(),f.lease,sid,saved.revision,"remove_line",randomUUID(),null,null,null,null,null])).status,"invalid");
 assert.equal((await call("b011_edit_draft",[randomUUID(),f.lease,sid,o.revision,"remove_line",saved.lineId,null,null,null,null,null])).status,"stale");
 const removed=await call("b011_edit_draft",[randomUUID(),f.lease,sid,saved.revision,"remove_line",saved.lineId,null,null,null,null,null]);
 assert.equal(removed.status,"saved");assert.equal((await view(f)).postLeaseElectricity?.[0].state,"unbilled");
});
test("MGT-170 AC3/4: send recheck, sent state, correction link and OFF preflight",async()=>{
 const f=await fixture({status:"ended",end:"2030-11-30"});
 const o=await open(f), g=await registration(f,861);
 const added=await add(f,o.settlementId,g.id,o.revision);
 assert.equal(added.status,"saved");
 const sent=await call("b011_send",[randomUUID(),f.lease,o.settlementId,added.revision,"0","861",1,"0"]);
 assert.equal(sent.status,"saved");
 assert.equal((await view(f)).postLeaseElectricity?.[0].state,"deducted");
 const plan=(await h.db.query("SELECT app.j32_full_bill_plan($1,$2,$3,$3) plan",[ORG_ID,f.lease,MONTH])).rows[0].plan;
 assert.equal(plan.reason,"deducted_from_deposit");assert.equal(plan.totalMinor,null);
 assert.equal(plan.parts[0].state,"deducted_from_deposit");
 const rejected=await call("j32_full_bill_issue",[randomUUID(),f.lease,MONTH,"a".repeat(64)]);
 assert.equal(rejected.status,"unsupported");assert.equal(rejected.reason,"deducted_from_deposit");
 assert.deepEqual(await call("j32_deducted_allocations",[g.run]),[g.line]);
 await assert.rejects(invoice(f,{source:"utility",kind:"utility",allocation:g.line,amount:861}),{code:"23514"});
 await h.db.query("SELECT app.j32_preflight_org($1,true,false,true,true)",[ORG_ID]);
 const late=await registration(f,333,"2030-10-01","2030-10-31");
 assert.equal((await view(f)).postLeaseElectricity?.find(x=>x.registrationId===late.id)?.state,"sent_locked");
 assert.equal((await add(f,o.settlementId,late.id,sent.revision)).status,"invalid");
 assert.equal((await call("b011_edit_draft",[randomUUID(),f.lease,o.settlementId,sent.revision,"remove_line",added.lineId,null,null,null,null,null])).status,"state");
 const corrected=await call("b011_edit_draft",[randomUUID(),f.lease,o.settlementId,sent.revision,"begin_correction",null,null,null,null,null,null]);
 assert.equal(corrected.status,"saved");assert.equal((await view(f)).draft.snapshot.lines[0].sourceElectricityRegistrationId,g.id);
 assert.equal((await add(f,o.settlementId,g.id,corrected.revision)).status,"invalid");
 assert.equal((await view(f)).postLeaseElectricity?.find(x=>x.registrationId===g.id)?.state,"added");
 assert.equal((await view(f)).postLeaseElectricity?.find(x=>x.registrationId===late.id)?.state,"unbilled");
});
test("MGT-170 AC4: invoice after adding makes send stale",async()=>{
 const f=await fixture({status:"ended",end:"2030-11-30"});
 const o=await open(f), g=await registration(f,861);
 const added=await add(f,o.settlementId,g.id,o.revision);
 assert.equal(added.status,"saved");await invoice(f,{source:"utility",kind:"utility",allocation:g.line,amount:861});
 assert.equal((await call("b011_send",[randomUUID(),f.lease,o.settlementId,added.revision,"0","861",1,"0"])).status,"stale");
});
test("MGT-170 AC5/6: read admission, terms admission, readiness and OFF",async()=>{
 assert.equal((await h.db.query("SELECT app.j32_mgt170_ready() ready")).rows[0].ready,true);
 for(const role of ["anon","authenticated","service_role"])for(const signature of [
  "app.j32_mgt170_ready()","app.j32_electricity_deducted(uuid,uuid)","app.j32_postlease_offerable(app.j32_electricity_registrations,date)",
  "app.b011_electricity_link_guard()","app.j32_registration_current(app.j32_electricity_registrations)","app.j32_registration_unbilled(app.j32_electricity_registrations)",
  "app.j32_same_electricity_period(app.j32_electricity_registrations,uuid)","app.j32_allocation_deducted(uuid,uuid)",
  "app.j32_postlease_rows(uuid,uuid,uuid,integer,integer)","app.j32_deducted_invoice_guard()"
 ])assert.equal((await h.db.query("SELECT has_function_privilege($1,$2,'EXECUTE') allowed",[role,signature])).rows[0].allowed,false);
 const f=await fixture({status:"ended",end:"2030-11-30"}),o=await open(f);
 const g=await registration(f,861);
 await assert.rejects(add(f,o.settlementId,g.id,o.revision,randomUUID(),"accountant"),{code:"42501"});
 await assert.rejects(view(f,"maintenance"),{code:"42501"});
 const removeArgs=[randomUUID(),f.lease,o.settlementId,o.revision,"remove_line",randomUUID(),null,null,null,null,null];
 await assert.rejects(add(f,o.settlementId,g.id,o.revision,randomUUID(),"maintenance"),{code:"42501"});
 for(const role of ["accountant","maintenance"] as const)await assert.rejects(call("b011_edit_draft",removeArgs,role),{code:"42501"});
 for(const role of ["anon","authenticated","service_role"])for(const fn of ["app.j32_deducted_allocations(uuid,uuid,text,uuid,uuid)","app.j32_move_in_allocation(uuid,uuid,uuid[],boolean)"])assert.equal((await h.db.query("SELECT has_function_privilege($1,$2,'EXECUTE') allowed",[role,fn])).rows[0].allowed,role==="service_role");
 assert.equal((await view(f,"manager")).postLeaseElectricity?.[0].state,"unbilled");
 const managerAdd=await add(f,o.settlementId,g.id,o.revision,randomUUID(),"manager");assert.equal(managerAdd.status,"saved");
 assert.equal((await call("b011_edit_draft",[randomUUID(),f.lease,o.settlementId,managerAdd.revision,"remove_line",managerAdd.lineId,null,null,null,null,null],"manager")).status,"saved");
 assert.equal((await view(f,"accountant")).postLeaseElectricity?.[0].state,"unbilled");
 await h.db.query("SELECT app.j32_electricity_withdraw($1,'released',$2)",[g.id,USERS.admin]);
 await h.db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"full_bill_v1":false}'::jsonb WHERE id=$1`,[ORG_ID]);
 assert.equal((await view(f)).postLeaseElectricity,undefined);
 assert.equal((await add(f,o.settlementId,g.id,o.revision)).status,"disabled");
});

for(const [leaseCurrency,registrationCurrency] of [["TWD","USD"],["USD","TWD"]] as const)test("MGT-170 C2 consistent currency mismatch "+leaseCurrency+"/"+registrationCurrency,async()=>{
 const f=await fixture({status:"ended",end:"2030-11-30",currency:leaseCurrency}),o=await open(f);
 const g=await registration(f,861,"2030-11-01","2030-11-30",registrationCurrency);
 const consistency=(await h.db.query(`SELECT app.j32_registration_current(g) AS current,btrim(g.currency) AS registration,
  btrim(r.currency) AS run,btrim(b.currency) AS bill FROM app.j32_electricity_registrations g
  JOIN utility_allocation_runs r ON r.org_id=g.org_id AND r.id=g.run_id
  JOIN utility_bills b ON b.org_id=r.org_id AND b.id=r.utility_bill_id WHERE g.id=$1`,[g.id])).rows[0];
 assert.deepEqual(consistency,{current:true,registration:registrationCurrency,run:registrationCurrency,bill:registrationCurrency});
 assert.deepEqual((await view(f)).postLeaseElectricity,[]);
 assert.equal((await add(f,o.settlementId,g.id,o.revision)).status,"invalid");
 assert.equal((await view(f)).draft.snapshot.lines.length,0);
 // Model an already-linked historical draft with a consistent foreign-currency registration.
 const ordinary=await call("b011_edit_draft",[randomUUID(),f.lease,o.settlementId,o.revision,"save_line",null,"電費","861","",null,null]);
 assert.equal(ordinary.status,"saved");
 await h.db.query("UPDATE app.deposit_settlement_lines SET source_electricity_registration_id=$1 WHERE id=$2",[g.id,ordinary.lineId]);
 assert.equal((await call("b011_send",[randomUUID(),f.lease,o.settlementId,ordinary.revision,"0","861",1,"0"])).status,"stale");
});
test("MGT-170 AC4: a recorded withdrawal after draft add makes send stale",async()=>{
 const f=await fixture({status:"ended",end:"2030-11-30"}),o=await open(f);
 const g=await registration(f,861),added=await add(f,o.settlementId,g.id,o.revision);
 assert.equal(added.status,"saved");
 assert.equal((await call("j32_electricity_sync",[g.run,"release"])).withdrawn,1);
 assert.deepEqual((await view(f)).postLeaseElectricity,[]);
 assert.equal((await h.db.query("SELECT source_electricity_registration_id AS id FROM app.deposit_settlement_lines WHERE id=$1",[added.lineId])).rows[0].id,g.id);
 assert.equal((await call("b011_send",[randomUUID(),f.lease,o.settlementId,added.revision,"0","861",1,"0"])).status,"stale");
});

test("MGT-170 A1 a withdrawal audit row also makes a still-present draft registration stale",async()=>{
 const f=await fixture({status:"ended",end:"2030-11-30"}),o=await open(f),g=await registration(f,861);
 const a=await add(f,o.settlementId,g.id,o.revision);assert.equal(a.status,"saved");
 // Model a recorded withdrawal before its row is removed; the send guard must fail closed in either state.
 await h.db.query(`INSERT INTO app.j32_electricity_withdrawals(org_id,registration_id,lease_id,run_id,allocation_line_id,registration,reason,withdrawn_by)
 SELECT org_id,id,lease_id,run_id,allocation_line_id,to_jsonb(g),'released',$2 FROM app.j32_electricity_registrations g WHERE id=$1`,[g.id,USERS.admin]);
 assert.deepEqual((await view(f)).postLeaseElectricity,[]);
 assert.equal((await call("b011_send",[randomUUID(),f.lease,o.settlementId,a.revision,"0","861",1,"0"])).status,"stale");
});

// Design Session 2026-12-07 / review F1: only a live line in the latest sent version consumes a registration.
test("MGT-170 F1: sending a correction without electricity releases the period to card, planner and OFF preflight",async()=>{
 const f=await fixture({status:"ended",end:"2030-11-30"}),o=await open(f);
 const g=await registration(f,861),added=await add(f,o.settlementId,g.id,o.revision);
 assert.equal(added.status,"saved");
 const sent=await call("b011_send",[randomUUID(),f.lease,o.settlementId,added.revision,"0","861",1,"0"]);
 assert.equal(sent.status,"saved");
 assert.equal((await view(f)).postLeaseElectricity?.[0].state,"deducted");
 const correction=await call("b011_edit_draft",[randomUUID(),f.lease,o.settlementId,sent.revision,"begin_correction",null,null,null,null,null,null]);
 assert.equal(correction.status,"saved");
 const copied=(await view(f)).draft.snapshot.lines[0];
 const removed=await call("b011_edit_draft",[randomUUID(),f.lease,o.settlementId,correction.revision,"remove_line",copied.lineId,null,null,null,null,null]);
 assert.equal(removed.status,"saved");
 const v2=await call("b011_send",[randomUUID(),f.lease,o.settlementId,removed.revision,"0","0",0,"0"]);
 assert.equal(v2.status,"saved");
 // Without a draft the card is locked, but the period is unbilled to the planner and OFF preflight.
 assert.equal((await view(f)).postLeaseElectricity?.[0].state,"sent_locked");
 assert.deepEqual(await call("j32_deducted_allocations",[g.run]),[]);
 const plan=(await h.db.query("SELECT app.j32_full_bill_plan($1,$2,$3,$3) plan",[ORG_ID,f.lease,MONTH])).rows[0].plan;
 assert.equal(plan.reason,"electricity_after_lease_end");
 assert.equal(plan.parts[0].reasonCode,"electricity_after_lease_end");
 await assert.rejects(h.db.query("SELECT app.j32_preflight_org($1,true,false,true,true)",[ORG_ID]),{code:"J3214"});
 const v3=await call("b011_edit_draft",[randomUUID(),f.lease,o.settlementId,v2.revision,"begin_correction",null,null,null,null,null,null]);
 assert.equal(v3.status,"saved");
 assert.equal((await view(f)).postLeaseElectricity?.[0].state,"unbilled");
 assert.equal((await add(f,o.settlementId,g.id,v3.revision)).status,"saved");
});

// Review F2: the active correction draft replaces the sent version, so a removed copy can be re-added exactly once.
test("MGT-170 F2: correction draft removes and re-adds an electricity deduction exactly once",async()=>{
 const f=await fixture({status:"ended",end:"2030-11-30"}),o=await open(f);
 const g=await registration(f,861),added=await add(f,o.settlementId,g.id,o.revision);
 assert.equal(added.status,"saved");
 const sent=await call("b011_send",[randomUUID(),f.lease,o.settlementId,added.revision,"0","861",1,"0"]);
 assert.equal(sent.status,"saved");
 const correction=await call("b011_edit_draft",[randomUUID(),f.lease,o.settlementId,sent.revision,"begin_correction",null,null,null,null,null,null]);
 assert.equal(correction.status,"saved");
 const copied=(await view(f)).draft.snapshot.lines[0];
 assert.equal(copied.sourceElectricityRegistrationId,g.id);
 assert.equal((await view(f)).postLeaseElectricity?.[0].state,"added");
 const removed=await call("b011_edit_draft",[randomUUID(),f.lease,o.settlementId,correction.revision,"remove_line",copied.lineId,null,null,null,null,null]);
 assert.equal(removed.status,"saved");
 assert.equal((await view(f)).postLeaseElectricity?.[0].state,"unbilled");
 assert.deepEqual(await call("j32_deducted_allocations",[g.run]),[g.line]);
 assert.equal((await plan(f)).reason,"deducted_from_deposit");
 await h.db.query("SELECT app.j32_preflight_org($1,true,false,true,true)",[ORG_ID]);
 const readded=await add(f,o.settlementId,g.id,removed.revision);
 assert.equal(readded.status,"saved");
 assert.equal((await add(f,o.settlementId,g.id,readded.revision)).status,"invalid");
 const draft=await view(f);
 assert.equal(draft.postLeaseElectricity?.[0].state,"added");
 assert.equal(draft.draft.snapshot.lines.filter(x=>x.sourceElectricityRegistrationId===g.id).length,1);
 const v2=await call("b011_send",[randomUUID(),f.lease,o.settlementId,readded.revision,"0","861",1,"0"]);
 assert.equal(v2.status,"saved");
 assert.equal((await view(f)).postLeaseElectricity?.[0].state,"deducted");
 const row=(await h.db.query("SELECT total_deduction_minor::text total,line_count FROM app.deposit_settlement_versions WHERE settlement_id=$1 AND version_no=2",[o.settlementId])).rows[0];
 assert.deepEqual(row,{total:"861",line_count:1});
 await h.db.query("SELECT app.j32_preflight_org($1,true,false,true,true)",[ORG_ID]);
});

const staff=():Session=>({userId:USERS.admin,sessionId:h.sessions.admin,orgId:ORG_ID,liveOrgId:ORG_ID,environment:"live",kind:"staff",role:"admin",locale:"zh-TW",calendar:"gregorian",leaseId:null,name:"Synthetic",email:"",consent:buildStoredConsent("signup")});
async function plan(f:Fixture,month=MONTH){
 return (await h.db.query("SELECT app.j32_full_bill_plan($1,$2,$3,$3) plan",[f.org,f.lease,month])).rows[0].plan;
}
async function deduct(f:Fixture,o:Awaited<ReturnType<typeof open>>,g:Awaited<ReturnType<typeof registration>>){
 const added=await add(f,o.settlementId,g.id,o.revision);assert.equal(added.status,"saved");
 const total=(await view(f)).draft.snapshot.lines[0].amountMinor;
 const sent=await call("b011_send",[randomUUID(),f.lease,o.settlementId,added.revision,"0",total,1,"0"]);assert.equal(sent.status,"saved");
 return {added,sent};
}
async function correctRemove(f:Fixture,sid:unknown,revision:unknown){
 const c=await call("b011_edit_draft",[randomUUID(),f.lease,sid,revision,"begin_correction",null,null,null,null,null,null]);assert.equal(c.status,"saved");
 const l=(await view(f)).draft.snapshot.lines[0];
 const r=await call("b011_edit_draft",[randomUUID(),f.lease,sid,c.revision,"remove_line",l.lineId,null,null,null,null,null]);assert.equal(r.status,"saved");
 const sent=await call("b011_send",[randomUUID(),f.lease,sid,r.revision,"0","0",0,"0"]);assert.equal(sent.status,"saved");return sent;
}
for(const mode of ["release","void","confirm"] as const)test("MGT-170 A1 historical link survives "+mode+" withdrawal",async()=>{
 const f=await fixture({status:"ended",end:"2030-11-30"}),o=await open(f),g=await registration(f,861);
 const {sent}=await deduct(f,o,g);
 await assert.rejects(h.db.query("SELECT app.j32_electricity_withdraw($1,'released',$2)",[g.id,USERS.admin]),{code:"P0001",message:"errors.utilityState"});
 // Preflight permits OFF while the current sent version settles the charge.
 if(mode==="confirm")await h.db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"full_bill_v1":false}'::jsonb WHERE id=$1`,[ORG_ID]);
 await correctRemove(f,o.settlementId,sent.revision);
 const sync=await call("j32_electricity_sync",[g.run,mode]);
 assert.equal(sync.withdrawn,1);
 assert.equal((await h.db.query("SELECT count(*)::int n FROM app.j32_electricity_registrations WHERE id=$1",[g.id])).rows[0].n,0);
 assert.equal((await h.db.query("SELECT source_electricity_registration_id id FROM app.deposit_settlement_lines WHERE settlement_id=$1 AND version_no=1",[o.settlementId])).rows[0].id,g.id);
});
test("MGT-170 A2 release, remove, rewrite, re-add refuses stale registration",async()=>{
 const f=await fixture({status:"ended",end:"2030-11-30"}),o=await open(f),g=await registration(f,861),{sent}=await deduct(f,o,g);
 assert.equal((await call("j32_electricity_sync",[g.run,"release"])).kept,1);
 await h.db.query("UPDATE utility_allocation_runs SET status='pending_repost' WHERE id=$1",[g.run]);
 const v2=await correctRemove(f,o.settlementId,sent.revision);
 await h.db.query("UPDATE utility_allocation_lines SET amount_minor=999 WHERE id=$1",[g.line]);
 await call("j32_electricity_sync",[g.run,"check"]);
 const v3=await call("b011_edit_draft",[randomUUID(),f.lease,o.settlementId,v2.revision,"begin_correction",null,null,null,null,null,null]);
 assert.deepEqual((await view(f)).postLeaseElectricity,[]);
 assert.equal((await add(f,o.settlementId,g.id,v3.revision)).status,"invalid");
 // Even an approved run with mismatched allocation contents is not offerable.
 await h.db.query("UPDATE utility_allocation_runs SET status='approved' WHERE id=$1",[g.run]);
 assert.deepEqual((await view(f)).postLeaseElectricity,[]);
 assert.equal((await add(f,o.settlementId,g.id,v3.revision)).status,"invalid");
});
test("MGT-170 A2 send rechecks source consistency under lock",async()=>{
 const f=await fixture({status:"ended",end:"2030-11-30"}),o=await open(f),g=await registration(f,861);
 const a=await add(f,o.settlementId,g.id,o.revision);assert.equal(a.status,"saved");
 await h.db.query("UPDATE utility_allocation_runs SET status='pending_repost' WHERE id=$1",[g.run]);
 assert.deepEqual((await view(f)).postLeaseElectricity,[]);
 assert.equal((await call("b011_send",[randomUUID(),f.lease,o.settlementId,a.revision,"0","861",1,"0"])).status,"stale");
 await h.db.query("UPDATE utility_allocation_runs SET status='approved' WHERE id=$1",[g.run]);
 await h.db.query("UPDATE utility_allocation_lines SET amount_minor=999 WHERE id=$1",[g.line]);
 assert.equal((await call("b011_send",[randomUUID(),f.lease,o.settlementId,a.revision,"0","861",1,"0"])).status,"stale");
});
test("MGT-170 C1 and C6 linked saveDraft, sent and removed snapshots in the normal portal views",async()=>{
 const f=await fixture({status:"ended",end:"2030-11-30"}),o=await open(f),g=await registration(f,861);
 await h.db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) SELECT $1,$2,id,current_date-1 FROM contacts WHERE org_id=$1 AND user_id=$3 AND is_owner",[ORG_ID,f.property,USERS.owner]);
 const a=await add(f,o.settlementId,g.id,o.revision);assert.equal(a.status,"saved");
 assert.equal((await view(f)).draft.snapshot.lines[0].category,"電費");
 for(const who of ["tenant","owner"] as const)assert.equal(await call("b011_view",[who,f.lease],who),null);
 const edit=await r3moAction(staff(),async()=>({action:"saveDraft",lines:[
  {clientId:"linked",form:{op:"save_line",requestId:randomUUID(),leaseId:f.lease,settlementId:String(o.settlementId),lineId:String(a.lineId),expectedRevision:String(a.revision),category:"電費",amountMinor:"700",note:"11/1–11/30，100 度"}},
  {clientId:"ordinary",form:{op:"save_line",requestId:randomUUID(),leaseId:f.lease,settlementId:String(o.settlementId),expectedRevision:String(a.revision),category:"清潔",amountMinor:"100",note:""}}
 ]}));assert.equal(edit.ok,true);assert.ok("revision" in edit);
 const v=await view(f);assert.equal(v.draft.snapshot.lines[0].sourceElectricityRegistrationId,g.id);assert.equal(v.draft.snapshot.lines[0].amountMinor,"700");assert.equal(v.postLeaseElectricity?.[0].state,"added");
 const sent=await call("b011_send",[randomUUID(),f.lease,o.settlementId,edit.revision,"0","800",2,"0"]);assert.equal(sent.status,"saved");
 const assertPortals=async(removed:boolean)=>{
  for(const who of ["tenant","owner"] as const){
   const portal=await call("b011_view",[who,f.lease],who);
   const json=JSON.stringify(portal);assert.ok(portal);assert.doesNotMatch(json,/sourceElectricityRegistrationId|postLeaseElectricity/);
   const versions=portal.versions as Array<{lines:unknown[];removed:unknown[]}>;assert.equal(versions[0].lines.length,2);
   if(removed)assert.equal(versions[1].removed.length,1);
  }
 };
 await assertPortals(false);
 await assert.rejects(call("b011_view",["staff",f.lease],"tenant"),{code:"42501"});
 const c=await call("b011_edit_draft",[randomUUID(),f.lease,o.settlementId,sent.revision,"begin_correction",null,null,null,null,null,null]);
 const line=(await view(f)).draft.snapshot.lines[0];
 const r=await call("b011_edit_draft",[randomUUID(),f.lease,o.settlementId,c.revision,"remove_line",line.lineId,null,null,null,null,null]);
 assert.equal((await call("b011_send",[randomUUID(),f.lease,o.settlementId,r.revision,"0","100",1,"0"])).status,"saved");
 await assertPortals(true);
 assert.equal((await h.db.query("SELECT removed->0->>'sourceElectricityRegistrationId' AS id FROM app.deposit_settlement_versions WHERE settlement_id=$1 AND version_no=2",[o.settlementId])).rows[0].id,g.id);
});
test("MGT-170 C2 void releases deduction to planner, preflight, invoice and replacement settlement",async()=>{
 const f=await fixture({status:"ended",end:"2030-11-30"}),o=await open(f),g=await registration(f,861);
 await deduct(f,o,g);
 // The current B-011 writer does not expose a void transition. Seed the historical
 // terminal-state fixture within this disposable clone; restore the normal trigger before assertions.
 await h.db.query("BEGIN");
 try {
  await h.db.query("ALTER TABLE app.deposit_settlement_records DISABLE TRIGGER b011_write_guard");
  await h.db.query("UPDATE app.deposit_settlement_records SET status='void' WHERE id=$1",[o.settlementId]);
  await h.db.query("ALTER TABLE app.deposit_settlement_records ENABLE TRIGGER b011_write_guard");
  await h.db.query("COMMIT");
 }catch(e){await h.db.query("ROLLBACK");throw e;}
 assert.deepEqual(await call("j32_deducted_allocations",[g.run]),[]);
 assert.equal((await plan(f)).reason,"electricity_after_lease_end");
 await assert.rejects(h.db.query("SELECT app.j32_preflight_org($1,true,false,true,true)",[ORG_ID]),{code:"J3214"});
 const replacement=await call("b011_open",[randomUUID(),f.lease,null]);assert.equal(replacement.status,"saved");
 assert.equal((await view(f)).postLeaseElectricity?.[0].state,"unbilled");
 const a=await add(f,replacement.settlementId,g.id,replacement.revision);assert.equal(a.status,"saved");
 await invoice(f,{source:"utility",kind:"utility",allocation:g.line,amount:861});
});
test("MGT-170 A3/C8 early move-out offers straddling period, keeps planner visibility and true note",async()=>{
 for(const end of ["2030-11-30",null]){
  const f=await fixture({status:"ended",end,moved:"2030-11-15"}),o=await open(f),g=await registration(f,861,"2030-11-01","2030-11-20");
  const after=await registration(f,200,"2030-11-21","2030-11-30");
  assert.deepEqual((await view(f)).postLeaseElectricity?.map(p=>p.registrationId),[g.id]);
  const p=await plan(f);assert.equal(p.reason,"electricity_after_lease_end");
  assert.equal(p.parts.find((p:{sourceId:string})=>p.sourceId===after.id).reasonCode,"electricity_after_lease_end");
  const a=await add(f,o.settlementId,g.id,o.revision);assert.equal(a.status,"saved");
  assert.equal((await view(f)).draft.snapshot.lines[0].note,"11/1–11/20，100 度");
 }
});
test("MGT-170 AC8 next lease inside period: listed for staff to add by hand, no automatic takeover, unresolved planner row stays",async()=>{
 const f=await fixture({status:"ended",end:"2030-11-15"}),o=await open(f),g=await registration(f,861);
 await fixture({target:f,start:"2030-11-16"});
 // Spec-Change: MGT-170-AC8 the period stays listed; the automatic takeover is refused as before.
 assert.deepEqual((await view(f)).postLeaseElectricity?.map(p=>[p.registrationId,p.state,p.byHand]),[[g.id,"unbilled",true]]);
 assert.equal((await add(f,o.settlementId,g.id,o.revision)).status,"invalid");
 // Spec-Change: MGT-170-AC8 the row on the billing page has the same reason as its part. Before: "electricity_changed", and nothing had changed.
 const p=await plan(f);assert.equal(p.reason,"electricity_after_lease_end");assert.equal(p.parts[0].reasonCode,"electricity_after_lease_end");
});
test("MGT-170 A3b period invoiced on next lease keeps the former tenant's own share in 退租結算",async()=>{
 const f=await fixture({status:"ended",end:"2030-11-15"}),next=await fixture({target:f,start:"2030-12-01"}),o=await open(f),g=await registration(f,861);
 const n=await registrationOnRun(next,g,861);
 await invoice(next,{source:"utility",kind:"utility",allocation:n.line,amount:861});
 // Spec-Change: MGT-170-AC8 a deduction settles only the share of its own lease. Before: once the next tenant was billed for the period, the former tenant's electricity disappeared.
 assert.deepEqual((await view(f)).postLeaseElectricity?.map(p=>[p.registrationId,p.state,p.byHand]),[[g.id,"unbilled",false]]);
 assert.equal((await plan(f)).reason,"electricity_after_lease_end");
 assert.equal((await add(f,o.settlementId,g.id,o.revision)).status,"saved");
});
test("MGT-170 A3b/C4 next tenant's own share of a deducted period is billed once, whatever happens to the deduction",async()=>{
 const f=await fixture({status:"ended",end:"2030-11-15"}),o=await open(f),g=await registration(f,861),{sent}=await deduct(f,o,g);
 const next=await fixture({target:f,start:"2030-11-16"}),n=await registrationOnRun(next,g,861);
 // Spec-Change: MGT-170-AC8 a deduction settles only the share of its own lease. Before: the next tenant's share counted as deducted too and couldn't be billed until a correction released it.
 assert.deepEqual(await call("j32_deducted_allocations",[n.run]),[g.line]);
 await assert.rejects(invoice(f,{source:"utility",kind:"utility",allocation:g.line,amount:861,start:"2030-11-01",end:"2030-11-30"}),{code:"23514"});
 const i=await invoice(f,{source:"utility",kind:"utility",amount:861,start:"2030-11-01",end:"2030-11-30"});
 await assert.rejects(h.db.query("UPDATE invoice_lines SET allocation_line_id=$1 WHERE invoice_id=$2",[g.line,i]),{code:"23514"});
 const p=await plan(next);assert.equal(p.state,"ready");
 const part=p.parts.find((p:{sourceId:string})=>p.sourceId===n.id);assert.deepEqual([part.state,part.amountMinor],["ready","861"]);
 const issued=await call("j32_full_bill_issue",[randomUUID(),next.lease,MONTH,p.digest]);assert.equal(issued.status,"created");
 const bills=async()=>(await h.db.query("SELECT amount_minor::text AS amount FROM invoice_lines WHERE allocation_line_id=$1",[n.line])).rows;
 assert.deepEqual(await bills(),[{amount:"861"}]);
 await correctRemove(f,o.settlementId,sent.revision);
 assert.deepEqual(await bills(),[{amount:"861"}]);
 await h.db.query("UPDATE invoice_lines SET allocation_line_id=$1 WHERE invoice_id=$2",[g.line,i]);
});
test("MGT-170 C3/C7 mid-month rent-only monthly issue and real utility registration projection",async()=>{
 const f=await fixture({status:"ended",end:"2030-12-15"}),o=await open(f),g=await registration(f,861),{sent}=await deduct(f,o,g);
 assert.equal((await utilityRunDetail(staff(),g.run))?.lines.find(l=>l.id===g.line)?.deductedFromDeposit,true);
 const p=await plan(f);assert.equal(p.state,"ready");assert.equal(p.totalMinor,"1500000");
 assert.equal(p.parts.find((p:{kind:string})=>p.kind==="electricity").state,"deducted_from_deposit");
 const issue=await call("j32_full_bill_issue",[randomUUID(),f.lease,MONTH,p.digest]);assert.equal(issue.status,"created");
 assert.deepEqual((await h.db.query("SELECT charge_type,amount_minor::text FROM invoice_lines WHERE invoice_id=$1",[issue.invoiceId])).rows,[{charge_type:"rent",amount_minor:"1500000"}]);
 await correctRemove(f,o.settlementId,sent.revision);
 assert.equal((await utilityRunDetail(staff(),g.run))?.lines.find(l=>l.id===g.line)?.deductedFromDeposit,false);
 await invoice(f,{source:"utility",kind:"utility",allocation:g.line,amount:861});
});

test("MGT-170 C4 real legacy utility invoice writer skips deducted line and bills other lease in shared run",async()=>{
 const f=await fixture({status:"ended",end:"2030-11-30",byRoom:true}),other=await fixture({target:f,start:"2030-01-01",byRoom:true}),o=await open(f),g=await registration(f,861);
 await deduct(f,o,g);
 // Disable through ordinary preflight while the only registration is settled.
 await h.db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"full_bill_v1":false}'::jsonb WHERE id=$1`,[ORG_ID]);
 const line=(await h.db.query("INSERT INTO utility_allocation_lines(org_id,run_id,lease_id,room_id,share_ratio,allocated_usage,amount_minor,bearer) VALUES($1,$2,$3,$4,0.5,100,861,'tenant') RETURNING id",[ORG_ID,g.run,other.lease,other.room])).rows[0].id;
 await h.db.query("UPDATE utility_allocation_lines SET share_ratio=0.5 WHERE id=$1",[g.line]);
 await h.db.query("UPDATE utility_bills SET total_usage=200,total_amount_minor=1722 WHERE id=(SELECT utility_bill_id FROM utility_allocation_runs WHERE id=$1)",[g.run]);
 await h.db.query("UPDATE utility_allocation_runs SET total_usage=200,total_amount_minor=1722,inputs=jsonb_build_object('readings',jsonb_build_array(jsonb_build_object('spaceId',$2::text),jsonb_build_object('spaceId',$3::text))) WHERE id=$1",[g.run,f.room,other.room]);
 await confirmUtilityRun(staff(),g.run);
 assert.equal((await h.db.query("SELECT count(*)::int n FROM invoice_lines WHERE allocation_line_id=$1",[g.line])).rows[0].n,0);
 assert.equal((await h.db.query("SELECT count(*)::int n FROM invoice_lines WHERE allocation_line_id=$1",[line])).rows[0].n,1);
});

for(const shared of [false,true])test("MGT-170 C4 live card projection and server note shared="+shared,async()=>{
 const f=await fixture({status:"ended",end:"2030-11-30",method:shared?"even":"by_reading"}),o=await open(f),g=await registration(f,861,"2030-11-01","2030-11-30","TWD",shared);
 const expected={registrationId:g.id,periodStart:"2030-11-01",periodEnd:"2030-11-30",amountMinor:"861",currency:"TWD",kwh:"100",rateMinor:"8.61",shared,state:"unbilled"};
 assert.deepEqual(projectPostLeaseElectricity((await view(f)).postLeaseElectricity),[expected]);
 const a=await add(f,o.settlementId,g.id,o.revision);assert.equal(a.status,"saved");
 assert.deepEqual(projectPostLeaseElectricity((await view(f)).postLeaseElectricity),[{...expected,state:"added"}]);
 assert.equal((await view(f)).draft.snapshot.lines[0].note,shared?"11/1–11/30，分攤":"11/1–11/30，100 度");
});

for(const suppression of ["new lease","invoice"] as const)test("MGT-170 C5 what happens to the next lease before sending: "+suppression,async()=>{
 const f=await fixture({status:"ended",end:"2030-11-15"}),o=await open(f),g=await registration(f,861);
 const a=await add(f,o.settlementId,g.id,o.revision);assert.equal(a.status,"saved");
 const next=await fixture({target:f,start:suppression==="new lease"?"2030-11-16":"2030-12-01"});
 if(suppression==="invoice"){
  const n=await registrationOnRun(next,g,861);
  await invoice(next,{source:"utility",kind:"utility",allocation:n.line,amount:861});
 }
 // Spec-Change: MGT-170-AC8 a deduction settles only the share of its own lease. Before: billing the next tenant also stopped the former tenant's settlement.
 assert.equal((await call("b011_send",[randomUUID(),f.lease,o.settlementId,a.revision,"0","861",1,"0"])).status,suppression==="new lease"?"stale":"saved");
});

for(const end of ["2030-11-10","2030-11-30"])test("MGT-170 C5 inclusive actual departure wins "+end,async()=>{
 const f=await fixture({status:"ended",end,moved:"2030-11-15"}),o=await open(f),g=await registration(f,861,"2030-11-15","2030-11-20");
 assert.deepEqual((await view(f)).postLeaseElectricity?.map(p=>p.registrationId),[g.id]);
 assert.equal((await add(f,o.settlementId,g.id,o.revision)).status,"saved");
});

test("MGT-170 AC8 same room successor inside period: listed by hand, no automatic takeover",async()=>{
 const f=await fixture({status:"ended",end:"2030-11-15",byRoom:true}),o=await open(f),g=await registration(f,861);
 await fixture({target:f,sameRoom:true,start:"2030-11-16"});
 // Spec-Change: MGT-170-AC8 the period stays listed; the automatic takeover is refused as before.
 assert.deepEqual((await view(f)).postLeaseElectricity?.map(p=>[p.registrationId,p.state,p.byHand]),[[g.id,"unbilled",true]]);
 assert.equal((await add(f,o.settlementId,g.id,o.revision)).status,"invalid");
});

test("MGT-170 C3 different room successor inside period neither suppresses offer nor shares deduction",async()=>{
 const f=await fixture({status:"ended",end:"2030-11-15",byRoom:true}),other=await fixture({target:f,byRoom:true,start:"2030-11-16"}),o=await open(f),g=await registration(f,861);
 const n=await registrationOnRun(other,g,861);
 assert.deepEqual((await view(f)).postLeaseElectricity?.map(p=>p.registrationId),[g.id]);
 await deduct(f,o,g);
 assert.deepEqual(await call("j32_deducted_allocations",[g.run]),[g.line]);
 await invoice(other,{source:"utility",kind:"utility",allocation:n.line,amount:861});
});

for(const separate of [false,true])test("MGT-170 C1 cross-lease settled projection, writers and correction, separate="+separate,async()=>{
 const f=await fixture({status:"ended",end:"2030-11-15",byRoom:true}),o=await open(f),g=await registration(f,861),{sent}=await deduct(f,o,g);
 const next=await fixture({target:f,sameRoom:true,start:"2030-11-16",status:"ended",end:"2030-11-30"});
 const other=await fixture({target:f,byRoom:true,start:"2030-11-16"});
 if(separate){
  // The schema excludes two non-void periods on a unit and duplicate bill periods on a meter.
  // Seed a historical void run and retired meter AFTER the valid deduction; preserve the sent link.
  await h.db.query("UPDATE utility_allocation_runs SET status='void',void_reason='Synthetic historical run',voided_by=$2,voided_at=now() WHERE id=$1",[g.run,USERS.admin]);
  await h.db.query("UPDATE meters SET archived_at=now() WHERE id=(SELECT meter_id FROM utility_allocation_runs WHERE id=$1)",[g.run]);
 }
 const n=separate?await registration(next,861):await registrationOnRun(next,g,861);
 assert.equal(n.run!==g.run,separate);
 const no=await open(next);
 // Spec-Change: MGT-170-AC8 a deduction settles only the share of its own lease. Before: the next tenant's share of the period counted as deducted: not listed for them, never billed, and frozen in the registration.
 assert.deepEqual((await view(next)).postLeaseElectricity?.map(p=>[p.registrationId,p.state,p.byHand]),[[n.id,"unbilled",false]]);
 const taken=await add(next,no.settlementId,n.id,no.revision);assert.equal(taken.status,"saved");
 assert.equal((await removeLine(next,no.settlementId,taken.revision,taken.lineId)).status,"saved");
 assert.deepEqual(await call("j32_deducted_allocations",[n.run]),separate?[]:[g.line]);
 assert.equal((await utilityRunDetail(staff(),n.run))?.lines.find(l=>l.id===n.line)?.deductedFromDeposit,false);
 assert.equal((await plan(next)).parts.find((p:{sourceId:string})=>p.sourceId===n.id).state,"pending_confirmation");
 const sync=await call("j32_electricity_sync",[n.run,"confirm"]);
 assert.equal(sync.registered,0);assert.equal(sync.kept,separate?1:2);
 if(!separate)await assert.rejects(call("j32_electricity_sync",[n.run,"void"]),{code:"P0001",message:"errors.utilityState"});
 const otherLine=(await h.db.query("INSERT INTO utility_allocation_lines(org_id,run_id,lease_id,room_id,share_ratio,allocated_usage,amount_minor,bearer) VALUES($1,$2,$3,$4,0.5,100,861,'tenant') RETURNING id",[ORG_ID,n.run,other.lease,other.room])).rows[0].id;
 const count=separate?2:3;
 await h.db.query("UPDATE utility_allocation_lines SET share_ratio=1.0/$2 WHERE run_id=$1",[n.run,count]);
 await h.db.query("UPDATE utility_bills SET total_usage=$2,total_amount_minor=$3 WHERE id=(SELECT utility_bill_id FROM utility_allocation_runs WHERE id=$1)",[n.run,100*count,861*count]);
 await h.db.query("UPDATE utility_allocation_runs SET total_usage=$2,total_amount_minor=$3,inputs=jsonb_build_object('readings',jsonb_build_array(jsonb_build_object('spaceId',$4::text),jsonb_build_object('spaceId',$5::text))) WHERE id=$1",[n.run,100*count,861*count,f.room,other.room]);
 // The deducted share is settled. The next tenant's is open now, so complete bills can't be turned off before it is released.
 await assert.rejects(h.db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"full_bill_v1":false}'::jsonb WHERE id=$1`,[ORG_ID]),{code:"J3214"});
 const released=await call("j32_electricity_sync",[n.run,"release"]);assert.equal(released.withdrawn,1);assert.equal(released.kept,separate?0:1);
 await h.db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"full_bill_v1":false}'::jsonb WHERE id=$1`,[ORG_ID]);
 const check=await call("j32_electricity_sync",[n.run,"check"]);
 assert.deepEqual(check.frozen,separate?[]:[g.line]);
 await confirmUtilityRun(staff(),n.run);
 const billed=async(line:string)=>(await h.db.query("SELECT count(*)::int n FROM invoice_lines WHERE allocation_line_id=$1",[line])).rows[0].n;
 assert.equal(await billed(n.line),1);assert.equal(await billed(otherLine),1);assert.equal(await billed(g.line),0);
 await correctRemove(f,o.settlementId,sent.revision);
 await confirmUtilityRun(staff(),n.run);
 assert.equal(await billed(n.line),1);assert.equal(await billed(otherLine),1);
});

test("MGT-170 C1 the next tenant's share without its own registration is registered and billed once",async()=>{
 const f=await fixture({status:"ended",end:"2030-11-15"}),o=await open(f),g=await registration(f,861);
 await deduct(f,o,g);
 const next=await fixture({target:f,start:"2030-11-16"});
 const n=(await h.db.query("INSERT INTO utility_allocation_lines(org_id,run_id,lease_id,share_ratio,allocated_usage,amount_minor,bearer) VALUES($1,$2,$3,0.5,100,861,'tenant') RETURNING id",[ORG_ID,g.run,next.lease])).rows[0].id as string;
 await h.db.query("UPDATE utility_allocation_lines SET share_ratio=0.5 WHERE id=$1",[g.line]);
 await h.db.query("UPDATE utility_bills SET total_usage=200,total_amount_minor=1722 WHERE id=(SELECT utility_bill_id FROM utility_allocation_runs WHERE id=$1)",[g.run]);
 await h.db.query("UPDATE utility_allocation_runs SET total_usage=200,total_amount_minor=1722,inputs=jsonb_build_object('readings',jsonb_build_array(jsonb_build_object('spaceId',$2::text))) WHERE id=$1",[g.run,f.unit]);
 // Spec-Change: MGT-170-AC8 a deduction settles only the share of its own lease. Before: the next tenant's share counted as deducted even without a registration of its own, and was never billed.
 assert.deepEqual(await call("j32_deducted_allocations",[g.run]),[g.line]);
 assert.equal((await utilityRunDetail(staff(),g.run))?.lines.find(l=>l.id===n)?.deductedFromDeposit,false);
 const on=await call("j32_electricity_sync",[g.run,"confirm"]);assert.equal(on.registered,1);assert.equal(on.kept,1);
 assert.equal((await h.db.query("SELECT count(*)::int n FROM app.j32_electricity_registrations WHERE allocation_line_id=$1",[n])).rows[0].n,1);
 assert.deepEqual(await call("j32_deducted_allocations",[g.run]),[g.line]);
 assert.deepEqual(await call("j32_electricity_sync",[g.run,"release"]),{status:"release",withdrawn:1,kept:1});
 await h.db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"full_bill_v1":false}'::jsonb WHERE id=$1`,[ORG_ID]);
 await confirmUtilityRun(staff(),g.run);
 assert.deepEqual((await h.db.query("SELECT allocation_line_id AS id FROM invoice_lines WHERE allocation_line_id=ANY($1::uuid[])",[[g.line,n]])).rows,[{id:n}]);
});

// Use the same historical-run shape as the separate-run C1 regression above:
// the existing sent deduction survives the retired source meter/run.
async function retireDeductedRun(g:Awaited<ReturnType<typeof registration>>){
 await h.db.query("UPDATE utility_allocation_runs SET status='void',void_reason='Synthetic historical run',voided_by=$2,voided_at=now() WHERE id=$1",[g.run,USERS.admin]);
 await h.db.query("UPDATE meters SET archived_at=now() WHERE id=(SELECT meter_id FROM utility_allocation_runs WHERE id=$1)",[g.run]);
}
async function prepareSuccessorRun(next:Fixture,bearer="tenant",amount=861){
 const n=await allocationRun(next,amount,"2030-11-01","2030-11-30","TWD",false,bearer);
 await h.db.query("UPDATE utility_allocation_runs SET inputs=jsonb_build_object('readings',jsonb_build_array(jsonb_build_object('spaceId',$2::text))) WHERE id=$1",[n.run,next.room??next.unit]);
 return n;
}
async function registrationsFor(line:string){
 return (await h.db.query("SELECT id FROM app.j32_electricity_registrations WHERE allocation_line_id=$1",[line])).rows as {id:string}[];
}
async function invoicesFor(line:string){
 return (await h.db.query("SELECT amount_minor::text AS amount FROM invoice_lines WHERE allocation_line_id=$1",[line])).rows;
}

test("MGT-170 C1 a separate successor run after a deduction is billed once, also after the correction",async()=>{
 const f=await fixture({status:"ended",end:"2030-11-15"}),o=await open(f),g=await registration(f,861),{sent}=await deduct(f,o,g);
 await retireDeductedRun(g);
 const next=await fixture({target:f,start:"2030-11-16"}),n=await prepareSuccessorRun(next);
 assert.notEqual(n.run,g.run);
 assert.deepEqual(await registrationsFor(n.line),[]);
 await confirmUtilityRun(staff(),n.run);
 assert.equal((await h.db.query("SELECT status FROM utility_allocation_runs WHERE id=$1",[n.run])).rows[0].status,"posted");
 const registrations=await registrationsFor(n.line);assert.equal(registrations.length,1);
 const id=registrations[0].id;
 // Spec-Change: MGT-170-AC8 a deduction settles only the share of its own lease. Before: the next tenant's registration counted as deducted and could be billed only after the correction.
 assert.deepEqual(await call("j32_deducted_allocations",[n.run]),[]);
 const settled=await plan(next);
 assert.equal(settled.state,"ready");
 const electricity=settled.parts.find((p:{sourceId:string})=>p.sourceId===id);
 assert.equal(electricity.state,"ready");assert.equal(electricity.amountMinor,"861");
 const issued=await call("j32_full_bill_issue",[randomUUID(),next.lease,MONTH,settled.digest]);assert.equal(issued.status,"created");
 assert.deepEqual(await invoicesFor(n.line),[{amount:"861"}]);
 const repeated=await call("j32_full_bill_issue",[randomUUID(),next.lease,MONTH,settled.digest]);assert.equal(repeated.status,"already_issued");
 await correctRemove(f,o.settlementId,sent.revision);
 assert.deepEqual(await registrationsFor(n.line),[{id}]);
 assert.deepEqual(await invoicesFor(n.line),[{amount:"861"}]);
});

for(const kind of ["owner","non-postable","zero"] as const)test("MGT-170 C1 non-billable equivalent successor is not deducted: "+kind,async()=>{
 const f=await fixture({status:"ended",end:"2030-11-15"}),o=await open(f),g=await registration(f,861);
 await deduct(f,o,g);
 await retireDeductedRun(g);
 const next=await fixture({target:f,start:"2030-11-16"}),n=await prepareSuccessorRun(next,kind==="owner"?"owner":"tenant",kind==="zero"?0:861);
 if(kind==="non-postable")await h.db.query("UPDATE units SET electricity_method='tenant_direct' WHERE id=$1",[next.unit]);
 assert.deepEqual(await call("j32_deducted_allocations",[n.run]),[]);
 assert.deepEqual(await registrationsFor(n.line),[]);
 await confirmUtilityRun(staff(),n.run);
 assert.equal((await h.db.query("SELECT status FROM utility_allocation_runs WHERE id=$1",[n.run])).rows[0].status,"posted");
 assert.deepEqual(await call("j32_deducted_allocations",[n.run]),[]);
 assert.deepEqual(await registrationsFor(n.line),[]);
 assert.deepEqual(await invoicesFor(n.line),[]);
 // The original sent link is still protected even if the current method changed.
 assert.deepEqual(await call("j32_deducted_allocations",[g.run]),[g.line]);
});

test("MGT-170 A1 a deducted registration cannot be withdrawn until correction is sent, the next tenant's own can",async()=>{
 const f=await fixture({status:"ended",end:"2030-11-15"}),o=await open(f),g=await registration(f,861),{sent}=await deduct(f,o,g);
 const next=await fixture({target:f,start:"2030-11-16"}),n=await registrationOnRun(next,g,861);
 const withdraw=(id:string)=>h.db.query("SELECT app.j32_electricity_withdraw($1,'released',$2)",[id,USERS.admin]);
 await assert.rejects(withdraw(g.id),{code:"P0001",message:"errors.utilityState"});
 assert.deepEqual(await registrationsFor(g.line),[{id:g.id}]);
 // Spec-Change: MGT-170-AC8 a deduction settles only the share of its own lease. Before: the next tenant's registration couldn't be withdrawn either.
 await withdraw(n.id);
 assert.deepEqual(await registrationsFor(n.line),[]);
 assert.equal((await h.db.query("SELECT reason FROM app.j32_electricity_withdrawals WHERE registration_id=$1",[n.id])).rows[0].reason,"released");
 await correctRemove(f,o.settlementId,sent.revision);
 await withdraw(g.id);
 assert.deepEqual(await registrationsFor(g.line),[]);
});

test("MGT-170 C1 first invoice preview and writer take the next tenant's own share, never the deducted one",async()=>{
 const f=await fixture({status:"ended",end:"2030-11-15"}),o=await open(f),g=await registration(f,861);
 await deduct(f,o,g);
 // MGT-185a D: reusing the primary tenant the next day makes this a renewal, which has no move-in bill.
 const payerId=(await h.db.query("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'New tenant',true) RETURNING id",[f.org])).rows[0].id;
 const next=await fixture({target:f,status:"draft",start:"2030-11-16",payerId});
 assert.notEqual(next.payer,f.payer);
 await h.db.query("UPDATE leases SET esign_status='not_sent' WHERE id=$1",[next.lease]);
 assert.equal((await h.db.query("SELECT deposit_hold FROM leases WHERE id=$1",[next.lease])).rows[0].deposit_hold,null);
 const n=await registrationOnRun(next,g,861);
 // The first bill takes one share, the largest. The other one goes on the next complete bill.
 await registration(next,333,"2030-12-01","2030-12-31");
 const consent=buildStoredConsent("signup");
 await h.db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)",[USERS.admin,consent.accepted_at,consent.terms_version,consent.privacy_version,consent.source]);
 const estimate=await moveInPreview(staff(),next.lease);
 assert.ok(estimate);assert.equal(estimate.kind,"estimate");
 // Spec-Change: MGT-170-AC8 a deduction settles only the share of its own lease. Before: the next tenant's share of the deducted period was left out.
 assert.deepEqual(estimate.lines.filter(l=>l.type==="utility").map(l=>l.allocation_id),[n.line]);
 await h.db.query("BEGIN");
 try{
  await h.db.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)",[USERS.admin,ORG_ID]);
  await h.db.query("UPDATE leases SET status='active',esign_status='fully_signed' WHERE id=$1",[next.lease]);
  const id=await issueMoveInInvoice(h.db,next.lease,USERS.admin);
  assert.deepEqual((await h.db.query("SELECT allocation_line_id AS id FROM invoice_lines WHERE invoice_id=$1 AND allocation_line_id IS NOT NULL",[id])).rows,[{id:n.line}]);
  assert.equal((await h.db.query("SELECT count(*)::int n FROM invoice_lines WHERE allocation_line_id=$1",[g.line])).rows[0].n,0);
  await h.db.query("COMMIT");
 }catch(e){await h.db.query("ROLLBACK");throw e;}
});

// MGT-170-AC8: the next lease starts inside the period, so staff enter this tenant's part.
async function byHand(f:Fixture,sid:unknown,registrationId:string,rev:unknown,amount:string|null,requestId=randomUUID(),who:Who="admin",text="11/1–11/30"){
 return call("b011_edit_draft",[requestId,f.lease,sid,rev,"add_electricity",registrationId,"電費",amount,text,null,null],who);
}
async function split(){
 const f=await fixture({status:"ended",end:"2030-11-15"}),o=await open(f),g=await registration(f,861),next=await fixture({target:f,start:"2030-11-16"});
 return {f,o,g,next,sid:o.settlementId as string};
}
const row=async(f:Fixture,id:string)=>(await view(f)).postLeaseElectricity?.find(p=>p.registrationId===id);
const removeLine=(f:Fixture,sid:unknown,rev:unknown,line:unknown)=>call("b011_edit_draft",[randomUUID(),f.lease,sid,rev,"remove_line",line,null,null,null,null,null]);

test("MGT-170 AC8 by hand: linked line with staff's amount, once per period, back when removed, partly deducted after sending",async()=>{
 const {f,o,g,sid}=await split(),request=randomUUID();
 await h.db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) SELECT $1,$2,id,current_date-1 FROM contacts WHERE org_id=$1 AND user_id=$3 AND is_owner",[ORG_ID,f.property,USERS.owner]);
 for(const bad of ["0","-1"])assert.equal((await byHand(f,sid,g.id,o.revision,bad)).status,"invalid");
 const a=await byHand(f,sid,g.id,o.revision,"420",request);assert.equal(a.status,"saved");
 assert.equal((await byHand(f,sid,g.id,o.revision,"420",request)).replayed,true);
 assert.equal((await byHand(f,sid,g.id,o.revision,"430",request)).status,"conflict");
 const line=(await view(f)).draft.snapshot.lines[0];
 assert.deepEqual([line.category,line.amountMinor,line.note,line.sourceElectricityRegistrationId],["電費","420","11/1–11/30",g.id]);
 const listed=await row(f,g.id);assert.deepEqual([listed?.state,listed?.byHand,listed?.amountMinor],["added",true,"861"]);
 // The same period can't be deducted a second time, by hand or automatically.
 assert.equal((await byHand(f,sid,g.id,a.revision,"100")).status,"invalid");assert.equal((await add(f,sid,g.id,a.revision)).status,"invalid");
 const removed=await removeLine(f,sid,a.revision,a.lineId);assert.equal((await row(f,g.id))?.state,"unbilled");
 const again=await byHand(f,sid,g.id,removed.revision,"430");assert.equal(again.status,"saved");
 const sent=await call("b011_send",[randomUUID(),f.lease,sid,again.revision,"0","430",1,"0"]);assert.equal(sent.status,"saved");
 const done=await row(f,g.id);assert.deepEqual([done?.state,done?.byHand,done?.deductedMinor],["deducted",true,"430"]);
 await assert.rejects(invoice(f,{source:"utility",kind:"utility",allocation:g.line,amount:861}),{code:"23514"});
 for(const who of ["tenant","owner"] as const){const portal=await call("b011_view",[who,f.lease],who);assert.ok(portal);assert.doesNotMatch(JSON.stringify(portal),/byHand|amount_by_hand|sourceElectricityRegistrationId|postLeaseElectricity/);}
 const last=await correctRemove(f,sid,sent.revision);assert.equal(last.status,"saved");
 const open2=await row(f,g.id);assert.deepEqual([open2?.state,open2?.byHand],["sent_locked",true]);
});

test("MGT-170 AC8 after sending: no addition until 「更正」, then the period can be added",async()=>{
 const {f,o,g,sid}=await split();
 const sent=await call("b011_send",[randomUUID(),f.lease,sid,o.revision,"0","0",0,"0"]);assert.equal(sent.status,"saved");
 assert.equal((await row(f,g.id))?.state,"sent_locked");
 assert.equal((await byHand(f,sid,g.id,sent.revision,"420")).status,"invalid");
 assert.equal((await h.db.query("SELECT count(*)::int n FROM app.deposit_settlement_lines WHERE settlement_id=$1",[sid])).rows[0].n,0);
 const c=await call("b011_edit_draft",[randomUUID(),f.lease,sid,sent.revision,"begin_correction",null,null,null,null,null,null]);
 assert.equal((await row(f,g.id))?.state,"unbilled");
 assert.equal((await byHand(f,sid,g.id,c.revision,"420")).status,"saved");
});

test("MGT-170 AC8 the server asks for the tick above the registered amount, for exactly the amount being sent",async()=>{
 const {f,o,g,sid}=await split(),a=await byHand(f,sid,g.id,o.revision,"900");assert.equal(a.status,"saved");
 const send=(revision:unknown,amount:string,electricityChecked?:{lineId:string;amountMinor:string}[])=>r3moAction(staff(),async()=>({action:"send" as const,uploadsPending:false,electricityChecked,
  form:{requestId:randomUUID(),leaseId:f.lease,settlementId:sid,expectedRevision:String(revision),expectedDepositMinor:"0",expectedTotalDeductionMinor:amount,expectedLineCount:1,expectedReceiptSourceRevision:"0"}}));
 const line=String(a.lineId),reason=(r:Awaited<ReturnType<typeof send>>)=>r.ok?"ok":r.reason;
 assert.equal(reason(await send(a.revision,"900")),"electricity_unchecked");
 assert.equal(reason(await send(a.revision,"900",[{lineId:randomUUID(),amountMinor:"900"}])),"electricity_unchecked");
 const changed=await call("b011_edit_draft",[randomUUID(),f.lease,sid,a.revision,"save_line",line,"電費","950","11/1–11/30",null,null]);assert.equal(changed.status,"saved");
 assert.equal(reason(await send(changed.revision,"950",[{lineId:line,amountMinor:"900"}])),"electricity_unchecked");
 assert.equal((await row(f,g.id))?.state,"added");
 assert.equal(reason(await send(changed.revision,"950",[{lineId:line,amountMinor:"950"}])),"ok");
 assert.equal((await row(f,g.id))?.deductedMinor,"950");
});

test("MGT-170 AC8 up to the registered amount no tick is asked for",async()=>{
 const {f,o,g,sid}=await split(),a=await byHand(f,sid,g.id,o.revision,"861");
 const sent=await r3moAction(staff(),async()=>({action:"send",uploadsPending:false,form:{requestId:randomUUID(),leaseId:f.lease,settlementId:sid,expectedRevision:String(a.revision),expectedDepositMinor:"0",expectedTotalDeductionMinor:"861",expectedLineCount:1,expectedReceiptSourceRevision:"0"}}));
 assert.equal(sent.ok,true);
});

test("MGT-170 AC8 two people add the same period at once: one line",async()=>{
 const {f,o,g,sid}=await split();
 const results=await Promise.all([byHand(f,sid,g.id,o.revision,"420"),byHand(f,sid,g.id,o.revision,"430",randomUUID(),"manager")]);
 assert.equal(results.filter(r=>r.status==="saved").length,1);
 assert.ok(["stale","invalid"].includes(String(results.find(r=>r.status!=="saved")?.status)));
 assert.equal((await view(f)).draft.snapshot.lines.length,1);
});

test("MGT-170 AC8 another lease, another company, a withdrawn or billed period and a role without the right add nothing",async()=>{
 const f=await fixture({status:"ended",end:"2030-11-15"}),across=await fixture({org:ORG2_ID,status:"ended",end:"2030-11-15"}),other=await fixture({status:"ended",end:"2030-11-15"});
 const o=await open(f,[ORG2_ID]),g=await registration(f,861),foreign=await registration(across,861),elsewhere=await registration(other,861);
 await fixture({target:f,start:"2030-11-16"});await fixture({target:across,org:ORG2_ID,start:"2030-11-16"});
 for(const id of [foreign.id,elsewhere.id,randomUUID()])assert.equal((await byHand(f,o.settlementId,id,o.revision,"420")).status,"invalid");
 for(const who of ["accountant","maintenance","tenant"] as const)await assert.rejects(byHand(f,o.settlementId,g.id,o.revision,"420",randomUUID(),who),{code:"42501"});
 for(const role of ["anon","authenticated","service_role"])assert.equal((await h.db.query("SELECT has_function_privilege($1,'app.j32_postlease_open(app.j32_electricity_registrations,date,boolean)','EXECUTE') allowed",[role])).rows[0].allowed,false);
 await invoice(f,{source:"utility",kind:"utility",allocation:g.line,amount:861});
 assert.equal((await byHand(f,o.settlementId,g.id,o.revision,"420")).status,"invalid");assert.deepEqual((await view(f)).postLeaseElectricity,[]);
 assert.equal((await h.db.query("SELECT count(*)::int n FROM app.deposit_settlement_lines WHERE settlement_id=$1",[o.settlementId])).rows[0].n,0);
});

test("MGT-170 AC8 a whole amount taken before the next lease existed isn't sent until staff change it",async()=>{
 const f=await fixture({status:"ended",end:"2030-11-15"}),o=await open(f),g=await registration(f,861),a=await add(f,o.settlementId,g.id,o.revision);
 await fixture({target:f,start:"2030-11-16"});
 const listed=await row(f,g.id);assert.deepEqual([listed?.state,listed?.byHand],["unbilled",true]);
 assert.equal((await call("b011_send",[randomUUID(),f.lease,o.settlementId,a.revision,"0","861",1,"0"])).status,"stale");
 const saved=await call("b011_edit_draft",[randomUUID(),f.lease,o.settlementId,a.revision,"save_line",a.lineId,"電費","420","11/1–11/30",null,null]);
 assert.equal((await row(f,g.id))?.state,"added");
 const sent=await call("b011_send",[randomUUID(),f.lease,o.settlementId,saved.revision,"0","420",1,"0"]);assert.equal(sent.status,"saved");
 // 「更正」 keeps who entered the amount, so the corrected settlement can be sent as well.
 const c=await call("b011_edit_draft",[randomUUID(),f.lease,o.settlementId,sent.revision,"begin_correction",null,null,null,null,null,null]);
 assert.deepEqual((await h.db.query("SELECT amount_by_hand FROM app.deposit_settlement_lines WHERE settlement_id=$1 AND version_no=2",[o.settlementId])).rows,[{amount_by_hand:true}]);
 assert.equal((await call("b011_send",[randomUUID(),f.lease,o.settlementId,c.revision,"0","420",1,"0"])).status,"saved");
});

test("MGT-170 AC8 電費登記 names the deducted part, only where it differs and only to who may read a settlement",async()=>{
 const {f,o,g,sid}=await split(),a=await byHand(f,sid,g.id,o.revision,"420");
 const read=async(role:Session["role"]="admin")=>(await utilityRunDetail({...staff(),role} as Session,g.run))?.lines.find(l=>l.id===g.line);
 assert.deepEqual([(await read())?.deductedFromDeposit,(await read())?.deductedMinor],[false,undefined]);
 const sent=await call("b011_send",[randomUUID(),f.lease,sid,a.revision,"0","420",1,"0"]);
 assert.deepEqual([(await read())?.deductedFromDeposit,(await read())?.deductedMinor],[true,"420"]);
 // While a correction is open, the sent settlement still counts.
 const c=await call("b011_edit_draft",[randomUUID(),f.lease,sid,sent.revision,"begin_correction",null,null,null,null,null,null]);
 const line=(await view(f)).draft.snapshot.lines[0].lineId;
 const full=await call("b011_edit_draft",[randomUUID(),f.lease,sid,c.revision,"save_line",line,"電費","861","11/1–11/30",null,null]);
 assert.equal((await read())?.deductedMinor,"420");
 assert.equal((await call("b011_send",[randomUUID(),f.lease,sid,full.revision,"0","861",1,"0"])).status,"saved");
 assert.deepEqual([(await read())?.deductedFromDeposit,(await read())?.deductedMinor],[true,undefined]);
});

test("MGT-170 AC8 after registering: next bill, 退租結算 when every tenant of it moved out in the period or before, or both ways",async()=>{
 const f=await fixture({status:"ended",end:"2030-11-15",moved:"2030-11-15"});await open(f);const g=await registration(f,861);
 assert.equal(await registeredElectricityGoesTo(staff(),g.run),"settlement");
 const next=await fixture({target:f,start:"2030-11-16"});await registrationOnRun(next,g,430);
 // Spec-Change (MGT-170-AC8): one tenant gone and one not has a sentence of its own; it had named the next bill for both.
 assert.equal(await registeredElectricityGoesTo(staff(),g.run),"both");
 const later=await fixture({status:"ended",end:"2030-12-15",moved:"2030-12-01"}),h2=await registration(later,861);
 assert.equal(await registeredElectricityGoesTo(staff(),h2.run),"bill");
});

test("MGT-170 AC8 the undo brings the reviewed functions back and keeps lines; the migration applies again",async()=>{
 // Later migrations changed some of them (MGT-157-AC9, MGT-208, Spec-Change: MGT-241): undone first, applied last.
 const names=["20261231235845_settlement_electricity_by_hand.sql","20261231235850_deposit_settles_bills.sql","20261231235855_even_split_by_days.sql","20261231235905_next_lease_and_short_months.sql","20261231235920_rate_per_room.sql"],sql=(dir:string)=>(dir==="scripts/rollback"?[...names].reverse():names).map(name=>readFileSync(dir+"/"+name,"utf8")).join("\n");
 const texts=async()=>(await h.db.query("SELECT proname,md5(prosrc) AS body,proacl::text AS rights,prosecdef,proconfig FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname IN ('b011_edit_draft','b011_send','j32_postlease_rows','j32_postlease_open','j32_allocation_deducted','j32_postlease_offerable','j32_full_bill_plans','j32_full_bill_plan','j32_next_lease_in_period','j32_replaced_line','b011_view','j32_own_share','j32_changed_days','j32_other_share_settled','j32_replaced_left') AND NOT (proname='b011_send' AND pronargs=11) ORDER BY proname")).rows;
 const {f,o,g,sid}=await split(),a=await byHand(f,sid,g.id,o.revision,"420"),now=await texts();
 assert.equal(now.length,15);
 // Spec-Change: MGT-236 came after them, and its undo needs the records of this database gone.
 await undoOwnerReport(h.db);await h.db.query(sql("scripts/rollback"));
 const before=await texts();assert.equal(before.length,8);
 for(const old of before){const {body,...rest}=now.find(n=>n.proname===old.proname)!;assert.notEqual(old.body,body);assert.deepEqual({...old,body:undefined},{...rest,body:undefined});}
 assert.deepEqual((await view(f)).postLeaseElectricity,[]);
 assert.equal((await view(f)).draft.snapshot.lines[0].amountMinor,"420");
 assert.equal((await call("b011_send",[randomUUID(),f.lease,sid,a.revision,"0","420",1,"0"])).status,"stale");
 await h.db.query(sql("supabase/migrations"));await redoOwnerReport(h.db);
 assert.deepEqual(await texts(),now);
});
