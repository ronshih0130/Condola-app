import assert from 'node:assert/strict';
import { randomBytes,randomUUID } from 'node:crypto';
import test from 'node:test';
import { query,withClient } from './db';
import { expenseFormOptions,getExpense,updateExpense } from './expenses';
import { loadIncomeExpense,reportFilterOptions } from './income-expense';
import { ownerTransferView,recordOwnerTransfer,reverseOwnerTransfer } from './owner-transfers';
import { confirmPayment,rejectPayment,reversePayment } from './domain';
import { listPayments,statementRoster } from './queries';
import { confirmVendorCost } from './vendor-repair';
import { confirmUtilityRun,prepareUtilityRun,utilityRunDetail,voidUtilityRun } from './utility-posting';
import { ORG_ID,USERS } from './ids';
import { archiveCommand,archiveScope,archiveView } from './record-archive';
import { cloneTestDatabase } from './test-database-clone';
import { disposableDbUrl } from './test-disposable-db';
import { resetAndSeed } from './seed';
import { FlowError } from './errors';
import type { Session } from './types';

disposableDbUrl(process.env.DATABASE_URL,process.env.CONDOLA_RLS_DISPOSABLE);
let clone:Awaited<ReturnType<typeof cloneTestDatabase>>;
test.before(async()=>{clone=await cloneTestDatabase();const names=['DEMO_MODE','ID_DOC_ENCRYPTION_KEY','ID_DOC_HMAC_KEY','ID_DOC_SIGNING_SECRET','CRON_SECRET'] as const;const saved=Object.fromEntries(names.map(k=>[k,process.env[k]]));try{process.env.DEMO_MODE='true';for(const k of names.slice(1))process.env[k]=randomBytes(32).toString('hex');await resetAndSeed();}finally{for(const k of names){const v=saved[k];if(v===undefined)delete process.env[k];else process.env[k]=v;}}});
test.after(async()=>{await clone?.cleanup();});
function bounded<T>(p:Promise<T>):Promise<T>{let timer:ReturnType<typeof setTimeout>|undefined;return Promise.race([p,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('Operation did not finish')),10000);})]).finally(()=>{if(timer)clearTimeout(timer);});}

async function rejectsArchivedUtilityWithFlagsOff(s:Session,input:Parameters<typeof prepareUtilityRun>[1],runId:string) {
 const setting=(await query<{value:unknown}>(`SELECT value FROM platform_settings WHERE key='record_archive'`)).rows[0].value;
 const flags=(await query<{feature_flags:unknown}>(`SELECT feature_flags FROM organizations WHERE id=$1`,[ORG_ID])).rows[0].feature_flags;
 const snapshot=async()=>({
  run:(await query(`SELECT status::text,total_amount_minor::text,inputs FROM utility_allocation_runs WHERE id=$1`,[runId])).rows,
  lines:(await query(`SELECT * FROM utility_allocation_lines WHERE run_id=$1 ORDER BY id`,[runId])).rows,
  ledger:(await query(`SELECT * FROM ledger_transactions WHERE org_id=$1 ORDER BY id`,[ORG_ID])).rows,
  entries:(await query(`SELECT * FROM ledger_entries WHERE org_id=$1 ORDER BY id`,[ORG_ID])).rows,
 });
 const before=await snapshot();
 try {
  // Each switch independently closes both preparation and confirmation.
  for(const off of ['platform','organization'] as const) {
   await query(`UPDATE platform_settings SET value=$1::jsonb WHERE key='record_archive'`,[JSON.stringify(setting)]);
   await query(`UPDATE organizations SET feature_flags=$2::jsonb WHERE id=$1`,[ORG_ID,JSON.stringify(flags)]);
   if(off==='platform')await query(`UPDATE platform_settings SET value=jsonb_set(value,'{enabled}','false'::jsonb) WHERE key='record_archive'`);
   else await query(`UPDATE organizations SET feature_flags=jsonb_set(feature_flags,'{record_archive}','false'::jsonb) WHERE id=$1`,[ORG_ID]);
   await assert.rejects(()=>prepareUtilityRun(s,input),error=>error instanceof FlowError&&error.key==='errors.notFound');
   await assert.rejects(()=>confirmUtilityRun(s,runId),error=>error instanceof FlowError&&error.key==='errors.notFound');
   assert.deepEqual(await snapshot(),before);
  }
 } finally {
  await query(`UPDATE platform_settings SET value=$1::jsonb WHERE key='record_archive'`,[JSON.stringify(setting)]);
  await query(`UPDATE organizations SET feature_flags=$2::jsonb WHERE id=$1`,[ORG_ID,JSON.stringify(flags)]);
 }
}

test('archiving warns about an existing expense and leaves its ordinary correction and reports available',async()=>{
 const sid=randomUUID();await query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`,[sid,USERS.admin,randomUUID()]);
 const s:Session={userId:USERS.admin,sessionId:sid,email:'',name:'admin',kind:'staff',role:'admin',orgId:ORG_ID,liveOrgId:ORG_ID,environment:'live',locale:'en',calendar:'gregorian',leaseId:null};
 await query(`INSERT INTO platform_settings(key,value) VALUES('record_archive',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,[ORG_ID]);
 await query(`UPDATE organizations SET feature_flags=jsonb_set(coalesce(feature_flags,'{}'::jsonb),'{record_archive}','true'::jsonb,true) WHERE id=$1`,[ORG_ID]);
 const p=(await query<{id:string}>(`INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text`,[ORG_ID,`B015 finance ${randomUUID()}`])).rows[0].id;
 const u=(await query<{id:string}>(`INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'one','whole_unit') RETURNING id::text`,[ORG_ID,p])).rows[0].id;
 const expense=(await query<{id:string}>(`INSERT INTO expenses(org_id,property_id,unit_id,category,description,currency,amount_minor,incurred_on,paid_by,bill_to,status,created_by) VALUES($1,$2,$3,'cleaning','Before','TWD',150000,'2099-06-15','manager_firm','owner','draft',$4) RETURNING id::text`,[ORG_ID,p,u,s.userId])).rows[0].id;
 const before=(await query(`SELECT status::text,currency,amount_minor::text,ledger_transaction_id FROM expenses WHERE id=$1`,[expense])).rows[0];
 const ref={kind:'property' as const,id:p};const view=await archiveView(s,ref);assert.equal(view.state,'ready');if(view.state!=='ready')throw new Error('View unavailable');assert.ok(view.warnings.some(x=>x.label==='finance_outstanding'));
 assert.equal((await archiveCommand(s,{ref,desired:'archived',expectedVersion:view.observed.version,renderedScope:archiveScope(s),reason:'Ended work',requestId:randomUUID()})).state,'changed');
 assert.deepEqual((await query(`SELECT status::text,currency,amount_minor::text,ledger_transaction_id FROM expenses WHERE id=$1`,[expense])).rows[0],before);
 const options=await expenseFormOptions(s,expense);assert.ok(options.properties.some(x=>x.id===p && x.archiveState==='archived'));assert.ok(options.units.some(x=>x.id===u && x.archiveState==='inherited'));
 assert.ok(!(await expenseFormOptions(s)).properties.some(x=>x.id===p));assert.ok((await reportFilterOptions(s)).properties.some(x=>x.id===p && x.archiveState==='archived'));
 await updateExpense(s,expense,{propertyId:p,unitId:u,category:'cleaning',amountCents:150000,incurredOn:'2099-06-15',description:'Corrected'});
 const edited=await getExpense(s,expense);assert.equal(edited?.description,'Corrected');assert.equal(edited?.amount_minor,'150000');
});

test('an otherwise eligible owner financial record and its replay and reversal survive property archive',async()=>{
 const sid=randomUUID();await query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`,[sid,USERS.admin,randomUUID()]);
 const s:Session={userId:USERS.admin,sessionId:sid,email:'',name:'admin',kind:'staff',role:'admin',orgId:ORG_ID,liveOrgId:ORG_ID,environment:'live',locale:'en',calendar:'gregorian',leaseId:null};
 for(const key of ['record_archive','owner_transfers'])await query(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,[key,ORG_ID]);
 await query(`UPDATE organizations SET feature_flags=jsonb_set(jsonb_set(coalesce(feature_flags,'{}'::jsonb),'{record_archive}','true'::jsonb,true),'{owner_transfers}','true'::jsonb,true) WHERE id=$1`,[ORG_ID]);
 const p=(await query<{id:string}>(`INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text`,[ORG_ID,`B015 owner ${randomUUID()}`])).rows[0].id;
 const owner=(await query<{id:string}>(`INSERT INTO contacts(org_id,is_owner,display_name) VALUES($1,true,$2) RETURNING id::text`,[ORG_ID,`B015 owner ${randomUUID()}`])).rows[0].id;
 await query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2090-01-01')`,[ORG_ID,p,owner]);
 const scope={userId:s.userId,orgId:s.orgId,liveOrgId:s.liveOrgId,environment:s.environment};
 const choices=await ownerTransferView(s);const option=choices?.options.find(o=>o.propertyId===p && o.ownerId===owner);assert.ok(option);
 const first={requestId:randomUUID(),propertyId:p,ownerId:owner,effectiveDate:'2099-06-15',amount:'125',reference:'original',expectedCurrency:option.currency,expectedMinorUnit:option.minorUnit};
 assert.equal((await recordOwnerTransfer(s,first,scope)).state,'recorded');
 const ref={kind:'property' as const,id:p};const view=await archiveView(s,ref);assert.equal(view.state,'ready');if(view.state!=='ready')throw new Error('View unavailable');
 assert.equal((await archiveCommand(s,{ref,desired:'archived',expectedVersion:view.observed.version,renderedScope:archiveScope(s),reason:'Ended operations',requestId:randomUUID()})).state,'changed');
 assert.equal((await recordOwnerTransfer(s,first,scope)).state,'recorded');
 const after=await ownerTransferView(s);assert.ok(after?.options.some(o=>o.propertyId===p && o.ownerId===owner && o.archiveState==='archived'));
 assert.ok((await statementRoster(s,'2099-06')).some(row=>row.owner_id===owner));assert.ok(Array.isArray(await loadIncomeExpense(s,{start:'2099-06-01',end:'2099-06-30',propertyId:p})));
 assert.equal((await recordOwnerTransfer(s,{...first,requestId:randomUUID(),reference:'later'},scope)).state,'recorded');
 assert.equal((await reverseOwnerTransfer(s,{requestId:randomUUID(),originalId:first.requestId,effectiveDate:'2099-06-16',reason:'Correction'},scope)).state,'reversed');
});

test('ended work with a partial invoice and submitted payment archives with a warning and retains the normal payment action',async()=>{
 const sid=randomUUID();await query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`,[sid,USERS.admin,randomUUID()]);
 const s:Session={userId:USERS.admin,sessionId:sid,email:'',name:'admin',kind:'staff',role:'admin',orgId:ORG_ID,liveOrgId:ORG_ID,environment:'live',locale:'en',calendar:'gregorian',leaseId:null};
 await query(`INSERT INTO platform_settings(key,value) VALUES('record_archive',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,[ORG_ID]);
 await query(`UPDATE organizations SET feature_flags=jsonb_set(coalesce(feature_flags,'{}'::jsonb),'{record_archive}','true'::jsonb,true) WHERE id=$1`,[ORG_ID]);
 const payer=(await query<{id:string}>(`SELECT id::text FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant AND archived_at IS NULL`,[ORG_ID,USERS.tenant])).rows[0];assert.ok(payer);
 const property=(await query<{id:string}>(`INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text`,[ORG_ID,`B015 invoice ${randomUUID()}`])).rows[0].id;
 const unit=(await query<{id:string}>(`INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'one') RETURNING id::text`,[ORG_ID,property])).rows[0].id;
 const lease=(await query<{id:string}>(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'ended','2098-01-01','2098-12-31','TWD',0) RETURNING id::text`,[ORG_ID,property,unit])).rows[0].id;
 await query(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')`,[ORG_ID,lease,payer.id]);
 const invoice=(await query<{id:string}>(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,status,total_minor) VALUES($1,$2,$3,$4,'TWD','2098-11-01','open',100000) RETURNING id::text`,[ORG_ID,property,lease,`B015-${randomUUID()}`])).rows[0].id;
 await query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic',1,100000,100000)`,[ORG_ID,invoice]);
 const paid=(await query<{id:string}>(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,confirmed_by,confirmed_at) VALUES($1,$2,$3,$4,'TWD',100,'2098-11-01','bank_transfer','confirmed','manager_entry',$5,now()) RETURNING id::text`,[ORG_ID,property,lease,payer.id,s.userId])).rows[0].id;
 await query(`INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor,created_by) VALUES($1,$2,$3,100,$4)`,[ORG_ID,paid,invoice,s.userId]);
 const pending=(await query<{id:string}>(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by) VALUES($1,$2,$3,$4,'TWD',100,'2098-11-01','bank_transfer','submitted','manager_entry',$5) RETURNING id::text`,[ORG_ID,property,lease,payer.id,s.userId])).rows[0].id;
 const before=(await query(`SELECT status::text,total_minor::text,paid_minor::text,balance_minor::text FROM invoices WHERE id=$1`,[invoice])).rows[0];assert.equal(before.status,'partially_paid');
 const ref={kind:'property' as const,id:property};const view=await archiveView(s,ref);assert.equal(view.state,'ready');if(view.state!=='ready')throw new Error('View unavailable');assert.ok(view.warnings.some(x=>x.label==='finance_outstanding'));
 assert.equal((await archiveCommand(s,{ref,desired:'archived',expectedVersion:view.observed.version,renderedScope:archiveScope(s),reason:'Ended operations',requestId:randomUUID()})).state,'changed');
 assert.deepEqual((await query(`SELECT status::text,total_minor::text,paid_minor::text,balance_minor::text FROM invoices WHERE id=$1`,[invoice])).rows[0],before);
 assert.equal((await query<{status:string}>(`SELECT status::text FROM payments WHERE id=$1`,[pending])).rows[0].status,'submitted');
 assert.ok((await listPayments(s)).some(p=>p.id===pending));await rejectPayment(s,pending,'Synthetic correction');
 assert.equal((await query<{status:string}>(`SELECT status::text FROM payments WHERE id=$1`,[pending])).rows[0].status,'rejected');
 // Another amount than `paid`, so that it isn't asked about as the same money (MGT-226).
 const later=(await query<{id:string}>(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by) VALUES($1,$2,$3,$4,'TWD',200,'2098-11-01','bank_transfer','submitted','manager_entry',$5) RETURNING id::text`,[ORG_ID,property,lease,payer.id,s.userId])).rows[0].id;
 await confirmPayment(s,later);assert.equal((await query<{status:string}>(`SELECT status::text FROM payments WHERE id=$1`,[later])).rows[0].status,'confirmed');
 await reversePayment(s,later,'Synthetic reversal');assert.equal((await query<{status:string}>(`SELECT status::text FROM payments WHERE id=$1`,[later])).rows[0].status,'reversed');
});

test('a completed vendor report remains confirmable after archive',async()=>{
 const sid=randomUUID();await query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`,[sid,USERS.admin,randomUUID()]);
 const s:Session={userId:USERS.admin,sessionId:sid,email:'',name:'admin',kind:'staff',role:'admin',orgId:ORG_ID,liveOrgId:ORG_ID,environment:'live',locale:'en',calendar:'gregorian',leaseId:null};
 await query(`INSERT INTO platform_settings(key,value) VALUES('record_archive',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,[ORG_ID]);
 await query(`UPDATE organizations SET plan_tier='beta',feature_flags=jsonb_set(jsonb_set(coalesce(feature_flags,'{}'::jsonb),'{record_archive}','true'::jsonb,true),'{vendor_dispatch}','true'::jsonb,true) WHERE id=$1`,[ORG_ID]);
 const property=(await query<{id:string}>(`INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text`,[ORG_ID,`B015 reported ${randomUUID()}`])).rows[0].id;
 const unit=(await query<{id:string}>(`INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'one') RETURNING id::text`,[ORG_ID,property])).rows[0].id;
 const ticket=(await query<{id:string}>(`INSERT INTO maintenance_tickets(org_id,ticket_number,property_id,unit_id,category,priority,status,title,currency,final_cost_minor,scheduled_on,completed_on,resolved_at) VALUES($1,900002,$2,$3,'other','normal','resolved','Synthetic report','TWD',240000,'2099-06-15','2099-06-15',now()) RETURNING id::text`,[ORG_ID,property,unit])).rows[0].id;
 const job=(await query<{id:string}>(`INSERT INTO repair_vendor_jobs(org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,active,created_by,reported_at,reported_cost_minor) VALUES($1,$2,'Synthetic','+886912345678','daytime',$3,now()+interval '1 day',true,$4,now(),240000) RETURNING id::text`,[ORG_ID,ticket,randomBytes(32).toString('hex'),s.userId])).rows[0].id;
 const ref={kind:'property' as const,id:property};const view=await archiveView(s,ref);assert.equal(view.state,'ready');if(view.state!=='ready')throw new Error('View unavailable');assert.equal(view.blockers.length,0);assert.ok(view.warnings.some(x=>x.label==='finance_outstanding'));
 assert.equal((await archiveCommand(s,{ref,desired:'archived',expectedVersion:view.observed.version,renderedScope:archiveScope(s),reason:'Ended operations',requestId:randomUUID()})).state,'changed');
 await confirmVendorCost(s,ticket,job);
 const rows=await query<{status:string;amount:string;property_id:string}>(`SELECT t.status::text,e.amount_minor::text amount,e.property_id::text FROM maintenance_tickets t JOIN expenses e ON e.org_id=t.org_id AND e.id=t.expense_id WHERE t.id=$1`,[ticket]);assert.equal(rows.rowCount,1);assert.equal(rows.rows[0].status,'closed');assert.equal(rows.rows[0].amount,'240000');assert.equal(rows.rows[0].property_id,property);
});

test('a posted utility run remains available for its ordinary correction and void after archive',async()=>{
 const sid=randomUUID();await query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`,[sid,USERS.admin,randomUUID()]);
 const s:Session={userId:USERS.admin,sessionId:sid,email:'',name:'admin',kind:'staff',role:'admin',orgId:ORG_ID,liveOrgId:ORG_ID,environment:'live',locale:'en',calendar:'gregorian',leaseId:null};
 await query(`INSERT INTO platform_settings(key,value) VALUES('record_archive',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,[ORG_ID]);await query(`UPDATE organizations SET feature_flags=jsonb_set(coalesce(feature_flags,'{}'::jsonb),'{record_archive}','true'::jsonb,true) WHERE id=$1`,[ORG_ID]);
 const p=(await query<{id:string}>(`INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text`,[ORG_ID,`B015 posted utility ${randomUUID()}`])).rows[0].id;
 const u=(await query<{id:string}>(`INSERT INTO units(org_id,property_id,label,electricity_method) VALUES($1,$2,'one','even') RETURNING id::text`,[ORG_ID,p])).rows[0].id;
 const input={unitId:u,periodStart:'2099-01-01',periodEnd:'2099-02-01',rateMajor:5,totalKwh:20,readings:[],billTotalMajor:100,overrideReason:''};const prepared=await prepareUtilityRun(s,input);await confirmUtilityRun(s,prepared.runId);
 const before=(await query(`SELECT status::text,total_amount_minor::text,currency FROM utility_allocation_runs WHERE id=$1`,[prepared.runId])).rows[0];assert.equal(before.status,'posted');
 const ref={kind:'property' as const,id:p};const view=await archiveView(s,ref);assert.equal(view.state,'ready');if(view.state!=='ready')throw new Error('View unavailable');assert.ok(!view.blockers.some(x=>x.category==='utilities'));
 assert.equal((await archiveCommand(s,{ref,desired:'archived',expectedVersion:view.observed.version,renderedScope:archiveScope(s),reason:'Ended operations',requestId:randomUUID()})).state,'changed');
 assert.deepEqual((await query(`SELECT status::text,total_amount_minor::text,currency FROM utility_allocation_runs WHERE id=$1`,[prepared.runId])).rows[0],before);
 const detail=await utilityRunDetail(s,prepared.runId);assert.ok(detail?.correctionAvailable);assert.equal(detail.correctionSpaces.length,1);assert.equal(detail.correctionSpaces[0].space_id,u);assert.equal(detail.correctionBillMajor,'100');assert.equal(detail.correctionTotalKwh,20);
 await assert.rejects(()=>prepareUtilityRun(s,{...input,billTotalMajor:120}),error=>error instanceof FlowError&&error.key==='errors.notFound');
 await assert.rejects(()=>prepareUtilityRun(s,{...input,sourceRunId:randomUUID(),billTotalMajor:120}),error=>error instanceof FlowError&&error.key==='errors.notFound');
 const revised=await prepareUtilityRun(s,{...input,sourceRunId:prepared.runId,billTotalMajor:120});assert.equal(revised.runId,prepared.runId);assert.equal((await query<{status:string}>(`SELECT status::text FROM utility_allocation_runs WHERE id=$1`,[prepared.runId])).rows[0].status,'pending_repost');await confirmUtilityRun(s,prepared.runId);
 await rejectsArchivedUtilityWithFlagsOff(s,{...input,sourceRunId:prepared.runId,billTotalMajor:120},prepared.runId);
 await assert.rejects(()=>prepareUtilityRun(s,{...input,periodStart:'2099-03-01',periodEnd:'2099-04-01'}),error=>error instanceof FlowError&&error.key==='errors.notFound');
 await voidUtilityRun(s,prepared.runId,'Synthetic correction');assert.equal((await query<{status:string}>(`SELECT status::text FROM utility_allocation_runs WHERE id=$1`,[prepared.runId])).rows[0].status,'void');
});

test('a posted correction retains the exact archived room already on the run',async()=>{
 const sid=randomUUID();await query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`,[sid,USERS.admin,randomUUID()]);
 const s:Session={userId:USERS.admin,sessionId:sid,email:'',name:'admin',kind:'staff',role:'admin',orgId:ORG_ID,liveOrgId:ORG_ID,environment:'live',locale:'en',calendar:'gregorian',leaseId:null};
 await query(`INSERT INTO platform_settings(key,value) VALUES('record_archive',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,[ORG_ID]);await query(`UPDATE organizations SET feature_flags=jsonb_set(coalesce(feature_flags,'{}'::jsonb),'{record_archive}','true'::jsonb,true) WHERE id=$1`,[ORG_ID]);
 const p=(await query<{id:string}>(`INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text`,[ORG_ID,`B015 room utility ${randomUUID()}`])).rows[0].id;
 const u=(await query<{id:string}>(`INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method) VALUES($1,$2,'one','by_room','even') RETURNING id::text`,[ORG_ID,p])).rows[0].id;
 const room=(await query<{id:string}>(`INSERT INTO rooms(org_id,unit_id,label,electricity_method) VALUES($1,$2,'A','even') RETURNING id::text`,[ORG_ID,u])).rows[0].id;
 const input={unitId:u,periodStart:'2099-01-01',periodEnd:'2099-02-01',rateMajor:5,totalKwh:20,readings:[],billTotalMajor:100,overrideReason:''};const original=await prepareUtilityRun(s,input);await confirmUtilityRun(s,original.runId);
 const ref={kind:'room' as const,id:room};const view=await archiveView(s,ref);assert.equal(view.state,'ready');if(view.state!=='ready')throw new Error('View unavailable');assert.equal((await archiveCommand(s,{ref,desired:'archived',expectedVersion:view.observed.version,renderedScope:archiveScope(s),reason:'Ended room',requestId:randomUUID()})).state,'changed');
 const revised=await prepareUtilityRun(s,{...input,sourceRunId:original.runId,billTotalMajor:120});assert.equal(revised.runId,original.runId);assert.ok((await query(`SELECT id FROM utility_allocation_lines WHERE org_id=$1 AND run_id=$2 AND room_id=$3`,[ORG_ID,original.runId,room])).rowCount);await confirmUtilityRun(s,original.runId);
 await rejectsArchivedUtilityWithFlagsOff(s,{...input,sourceRunId:original.runId,billTotalMajor:120},original.runId);
 await query(`UPDATE units SET rental_mode='whole_unit' WHERE org_id=$1 AND id=$2`,[ORG_ID,u]);const before=(await query(`SELECT status::text,total_amount_minor::text FROM utility_allocation_runs WHERE id=$1`,[original.runId])).rows[0];
 await assert.rejects(()=>prepareUtilityRun(s,{...input,sourceRunId:original.runId,billTotalMajor:130}),error=>error instanceof FlowError&&error.key==='errors.notFound');assert.deepEqual((await query(`SELECT status::text,total_amount_minor::text FROM utility_allocation_runs WHERE id=$1`,[original.runId])).rows[0],before);
});

test('archived submeter correction retains the original readings and excludes later rooms',async()=>{
 const sid=randomUUID();await query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`,[sid,USERS.admin,randomUUID()]);
 const s:Session={userId:USERS.admin,sessionId:sid,email:'',name:'admin',kind:'staff',role:'admin',orgId:ORG_ID,liveOrgId:ORG_ID,environment:'live',locale:'en',calendar:'gregorian',leaseId:null};
 await query(`INSERT INTO platform_settings(key,value) VALUES('record_archive',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,[ORG_ID]);await query(`UPDATE organizations SET feature_flags=jsonb_set(coalesce(feature_flags,'{}'::jsonb),'{record_archive}','true'::jsonb,true) WHERE id=$1`,[ORG_ID]);
 const p=(await query<{id:string}>(`INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text`,[ORG_ID,`B015 submeter ${randomUUID()}`])).rows[0].id;
 const u=(await query<{id:string}>(`INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method) VALUES($1,$2,'one','by_room','submeter') RETURNING id::text`,[ORG_ID,p])).rows[0].id;
 const room=(await query<{id:string}>(`INSERT INTO rooms(org_id,unit_id,label,electricity_method) VALUES($1,$2,'original','submeter') RETURNING id::text`,[ORG_ID,u])).rows[0].id;
 const input={unitId:u,periodStart:'2099-01-01',periodEnd:'2099-02-01',rateMajor:5,totalKwh:20,readings:[{spaceId:room,kwh:7,previousKwh:10,currentKwh:17}],billTotalMajor:100,overrideReason:''};
 const original=await prepareUtilityRun(s,input);await confirmUtilityRun(s,original.runId);
 await query(`INSERT INTO rooms(org_id,unit_id,label,electricity_method) VALUES($1,$2,'later','submeter')`,[ORG_ID,u]);
 const ref={kind:'unit' as const,id:u};const v=await archiveView(s,ref);assert.equal(v.state,'ready');if(v.state!=='ready')throw new Error('View unavailable');assert.equal((await archiveCommand(s,{ref,desired:'archived',expectedVersion:v.observed.version,renderedScope:archiveScope(s),reason:'Ended work',requestId:randomUUID()})).state,'changed');
 const detail=await utilityRunDetail(s,original.runId);assert.ok(detail?.correctionAvailable);assert.deepEqual(detail.correctionSpaces.map(x=>[x.space_id,x.kwh,x.previousKwh,x.currentKwh]),[[room,7,10,17]]);
 const revised=await prepareUtilityRun(s,{...input,sourceRunId:original.runId,readings:[{spaceId:room,kwh:8,previousKwh:10,currentKwh:18}]});assert.equal(revised.runId,original.runId);await confirmUtilityRun(s,original.runId);
 const after=await utilityRunDetail(s,original.runId);assert.deepEqual(after?.correctionSpaces.map(x=>[x.space_id,x.kwh,x.previousKwh,x.currentKwh]),[[room,8,10,18]]);assert.equal(after?.run.status,'posted');
});

test('ended tenant remains the payer when an archived posted utility run is corrected',async()=>{
 const sid=randomUUID();await query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`,[sid,USERS.admin,randomUUID()]);
 const s:Session={userId:USERS.admin,sessionId:sid,email:'',name:'admin',kind:'staff',role:'admin',orgId:ORG_ID,liveOrgId:ORG_ID,environment:'live',locale:'en',calendar:'gregorian',leaseId:null};
 await query(`INSERT INTO platform_settings(key,value) VALUES('record_archive',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,[ORG_ID]);await query(`UPDATE organizations SET feature_flags=jsonb_set(coalesce(feature_flags,'{}'::jsonb),'{record_archive}','true'::jsonb,true) WHERE id=$1`,[ORG_ID]);
 const p=(await query<{id:string}>(`INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text`,[ORG_ID,`B015 tenant utility ${randomUUID()}`])).rows[0].id;
 const u=(await query<{id:string}>(`INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method) VALUES($1,$2,'one','by_room','submeter') RETURNING id::text`,[ORG_ID,p])).rows[0].id;
 const room=(await query<{id:string}>(`INSERT INTO rooms(org_id,unit_id,label,electricity_method) VALUES($1,$2,'A','submeter') RETURNING id::text`,[ORG_ID,u])).rows[0].id;
 const contact=(await query<{id:string}>(`SELECT id::text FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant AND archived_at IS NULL`,[ORG_ID,USERS.tenant])).rows[0];assert.ok(contact);
 const lease=(await query<{id:string}>(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$4,'active','2099-01-01','2099-02-01','TWD',0) RETURNING id::text`,[ORG_ID,p,u,room])).rows[0].id;
 await query(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')`,[ORG_ID,lease,contact.id]);
 const input={unitId:u,periodStart:'2099-01-01',periodEnd:'2099-02-01',rateMajor:4,totalKwh:20,readings:[{spaceId:room,kwh:20,previousKwh:0,currentKwh:20}],billTotalMajor:80,overrideReason:''};
 const original=await prepareUtilityRun(s,input);await confirmUtilityRun(s,original.runId);
 const before=(await query<{id:string;lease_id:string;bearer:string;posted_invoice_id:string;invoice_contact:string;posted_amount:string}>(`SELECT al.id::text,al.lease_id::text,al.bearer::text,al.posted_invoice_id::text,i.bill_to_contact_id::text AS invoice_contact,al.posted_amount_minor::text AS posted_amount FROM utility_allocation_lines al JOIN invoices i ON i.id=al.posted_invoice_id AND i.org_id=al.org_id WHERE al.org_id=$1 AND al.run_id=$2 AND al.room_id=$3`,[ORG_ID,original.runId,room])).rows[0];assert.ok(before);assert.equal(before.lease_id,lease);assert.equal(before.bearer,'tenant');assert.equal(before.invoice_contact,contact.id);assert.equal(before.posted_amount,'8000');
 await query(`UPDATE leases SET status='ended' WHERE id=$1`,[lease]);const ref={kind:'unit' as const,id:u};const v=await archiveView(s,ref);assert.equal(v.state,'ready');if(v.state!=='ready')throw new Error('View unavailable');assert.equal((await archiveCommand(s,{ref,desired:'archived',expectedVersion:v.observed.version,renderedScope:archiveScope(s),reason:'Ended work',requestId:randomUUID()})).state,'changed');
 const corrected={...input,sourceRunId:original.runId,totalKwh:25,billTotalMajor:100,readings:[{spaceId:room,kwh:25,previousKwh:0,currentKwh:25}]};
 const replacement=(await query<{id:string}>(`INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,'Different tenant') RETURNING id::text`,[ORG_ID])).rows[0].id;
 const snapshot=async()=>({run:(await query(`SELECT status::text,total_amount_minor::text,inputs FROM utility_allocation_runs WHERE id=$1`,[original.runId])).rows[0],lines:(await query(`SELECT id::text,lease_id::text,bearer::text,amount_minor::text,posted_invoice_id::text,posted_ledger_transaction_id::text FROM utility_allocation_lines WHERE run_id=$1 ORDER BY id`,[original.runId])).rows,ledger:(await query(`SELECT id::text,amount_minor::text FROM ledger_entries WHERE org_id=$1 AND lease_id=$2 ORDER BY id`,[ORG_ID,lease])).rows});
 await query(`UPDATE lease_parties SET contact_id=$2 WHERE lease_id=$1 AND role='primary'`,[lease,replacement]);const unchanged=await snapshot();
 await assert.rejects(()=>prepareUtilityRun(s,corrected),error=>error instanceof FlowError&&error.key==='errors.notFound');assert.deepEqual(await snapshot(),unchanged);
 await query(`UPDATE lease_parties SET contact_id=$2 WHERE lease_id=$1 AND role='primary'`,[lease,contact.id]);
 await withClient(async holder=>{let held=false;let pending:ReturnType<typeof prepareUtilityRun>|undefined;let primary:unknown;let failed=false;
  try{await holder.query('BEGIN');held=true;const pid=(await holder.query<{pid:number}>('SELECT pg_backend_pid() pid')).rows[0].pid;await holder.query(`SELECT pg_advisory_xact_lock(hashtext($1))`,[`utility-post:${original.runId}`]);
   pending=prepareUtilityRun(s,corrected);pending.catch(()=>{});const waiter=await withClient(async observer=>{for(let n=0;n<100;n++){await observer.query('SELECT pg_catalog.pg_stat_clear_snapshot()');const r=await observer.query<{pid:number}>(`SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid)) AND query LIKE '%pg_advisory_xact_lock%'`,[pid]);if(r.rows.length===1)return r.rows[0].pid;if(r.rows.length>1)throw new Error('Ambiguous correction waiter');await new Promise(resolve=>setTimeout(resolve,30));}return 0;});assert.ok(waiter);
   await query(`UPDATE lease_parties SET contact_id=$2 WHERE lease_id=$1 AND role='primary'`,[lease,replacement]);await holder.query('COMMIT');held=false;await assert.rejects(()=>bounded(pending!),error=>error instanceof FlowError&&error.key==='errors.notFound');assert.deepEqual(await snapshot(),unchanged);
  }catch(error){failed=true;primary=error;}
  const cleanup:unknown[]=[];if(held)try{await holder.query('ROLLBACK');}catch(error){cleanup.push(error);}if(pending)try{await bounded(Promise.allSettled([pending]));}catch(error){cleanup.push(error);}if(failed&&cleanup.length)throw new AggregateError([primary,...cleanup],'Utility source race and cleanup failed');if(failed)throw primary;if(cleanup.length)throw new AggregateError(cleanup,'Cleanup failed');
 });
 await query(`UPDATE lease_parties SET contact_id=$2 WHERE lease_id=$1 AND role='primary'`,[lease,contact.id]);
 assert.equal((await prepareUtilityRun(s,corrected)).runId,original.runId);await confirmUtilityRun(s,original.runId);
 const after=(await query<{id:string;lease_id:string;bearer:string;invoice_contact:string;posted_amount:string}>(`SELECT al.id::text,al.lease_id::text,al.bearer::text,i.bill_to_contact_id::text AS invoice_contact,al.posted_amount_minor::text AS posted_amount FROM utility_allocation_lines al JOIN invoices i ON i.id=al.posted_invoice_id AND i.org_id=al.org_id WHERE al.org_id=$1 AND al.run_id=$2 AND al.room_id=$3`,[ORG_ID,original.runId,room])).rows[0];assert.deepEqual(after,{id:before.id,lease_id:lease,bearer:'tenant',invoice_contact:contact.id,posted_amount:'10000'});
 assert.equal((await query(`SELECT id FROM utility_allocation_lines WHERE org_id=$1 AND run_id=$2 AND room_id=$3 AND (bearer='owner' OR lease_id IS NULL)`,[ORG_ID,original.runId,room])).rowCount,0);
 assert.equal((await query<{amount:string}>(`SELECT coalesce(sum(amount_minor),0)::text AS amount FROM expenses WHERE org_id=$1 AND utility_run_id=$2 AND status<>'void'`,[ORG_ID,original.runId])).rows[0].amount,'0');
 const ledger=(await query<{amount:string}>(`SELECT coalesce(sum(amount_minor),0)::text AS amount FROM ledger_entries WHERE org_id=$1 AND lease_id=$2 AND property_id=$3 AND account='tenant_receivable'`,[ORG_ID,lease,p])).rows[0].amount;assert.equal(ledger,'10000');
 await confirmUtilityRun(s,original.runId);assert.equal((await query<{amount:string}>(`SELECT coalesce(sum(amount_minor),0)::text AS amount FROM ledger_entries WHERE org_id=$1 AND lease_id=$2 AND property_id=$3 AND account='tenant_receivable'`,[ORG_ID,lease,p])).rows[0].amount,ledger);
 const currentInvoice=(await query<{id:string}>(`SELECT posted_invoice_id::text AS id FROM utility_allocation_lines WHERE id=$1`,[before.id])).rows[0].id;await query(`UPDATE invoices SET paid_minor=1 WHERE id=$1`,[currentInvoice]);
 await prepareUtilityRun(s,{...corrected,totalKwh:30,billTotalMajor:120,readings:[{spaceId:room,kwh:30,previousKwh:0,currentKwh:30}]});await confirmUtilityRun(s,original.runId);
 const frozen=(await query<{id:string;lease_id:string;bearer:string;invoice_id:string;payer:string;linked:string|null;amount:string}>(`SELECT al.id::text,al.lease_id::text,al.bearer::text,al.posted_invoice_id::text AS invoice_id,i.bill_to_contact_id::text AS payer,il.allocation_line_id::text AS linked,al.posted_amount_minor::text AS amount FROM utility_allocation_lines al JOIN invoices i ON i.id=al.posted_invoice_id JOIN invoice_lines il ON il.id=al.posted_invoice_line_id WHERE al.id=$1`,[before.id])).rows[0];assert.equal(frozen.id,before.id);assert.equal(frozen.lease_id,lease);assert.equal(frozen.bearer,'tenant');assert.equal(frozen.payer,contact.id);assert.notEqual(frozen.invoice_id,currentInvoice);assert.equal(frozen.linked,null);assert.equal(frozen.amount,'12000');
 await confirmUtilityRun(s,original.runId);assert.equal((await query<{amount:string}>(`SELECT coalesce(sum(amount_minor),0)::text AS amount FROM ledger_entries WHERE org_id=$1 AND lease_id=$2 AND property_id=$3 AND account='tenant_receivable'`,[ORG_ID,lease,p])).rows[0].amount,'12000');
});

test('archived correction rejects another same-firm posting and a different line on the same invoice',async()=>{
 const sid=randomUUID();await query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`,[sid,USERS.admin,randomUUID()]);
 const s:Session={userId:USERS.admin,sessionId:sid,email:'',name:'admin',kind:'staff',role:'admin',orgId:ORG_ID,liveOrgId:ORG_ID,environment:'live',locale:'en',calendar:'gregorian',leaseId:null};
 await query(`INSERT INTO platform_settings(key,value) VALUES('record_archive',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,[ORG_ID]);await query(`UPDATE organizations SET feature_flags=jsonb_set(coalesce(feature_flags,'{}'::jsonb),'{record_archive}','true'::jsonb,true) WHERE id=$1`,[ORG_ID]);
 const contact=(await query<{id:string}>(`SELECT id::text FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant AND archived_at IS NULL`,[ORG_ID,USERS.tenant])).rows[0];assert.ok(contact);
 const cases=[] as Array<{p:string;u:string;room:string;lease:string;run:string;line:string;ledger:string;invoice:string;invoiceLine:string}>;
 for(let n=0;n<2;n++){
  const p=(await query<{id:string}>(`INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text`,[ORG_ID,`B015 provenance ${randomUUID()}`])).rows[0].id;
  const u=(await query<{id:string}>(`INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method) VALUES($1,$2,'one','by_room','submeter') RETURNING id::text`,[ORG_ID,p])).rows[0].id;
  const room=(await query<{id:string}>(`INSERT INTO rooms(org_id,unit_id,label,electricity_method) VALUES($1,$2,'A','submeter') RETURNING id::text`,[ORG_ID,u])).rows[0].id;
  const lease=(await query<{id:string}>(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$4,'active','2099-01-01','2099-02-01','TWD',0) RETURNING id::text`,[ORG_ID,p,u,room])).rows[0].id;
  await query(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')`,[ORG_ID,lease,contact.id]);
  const input={unitId:u,periodStart:'2099-01-01',periodEnd:'2099-02-01',rateMajor:4,totalKwh:20,readings:[{spaceId:room,kwh:20}],billTotalMajor:80,overrideReason:''};const run=(await prepareUtilityRun(s,input)).runId;await confirmUtilityRun(s,run);
  const row=(await query<{line:string;ledger:string;invoice:string;invoiceLine:string}>(`SELECT id::text AS line,posted_ledger_transaction_id::text AS ledger,posted_invoice_id::text AS invoice,posted_invoice_line_id::text AS "invoiceLine" FROM utility_allocation_lines WHERE org_id=$1 AND run_id=$2 AND lease_id=$3`,[ORG_ID,run,lease])).rows[0];assert.ok(row);cases.push({p,u,room,lease,run,...row});
 }
 const [a,b]=cases;await query(`UPDATE leases SET status='ended' WHERE id=$1`,[a.lease]);const ref={kind:'unit' as const,id:a.u};const v=await archiveView(s,ref);assert.equal(v.state,'ready');if(v.state!=='ready')throw new Error('View unavailable');assert.equal((await archiveCommand(s,{ref,desired:'archived',expectedVersion:v.observed.version,renderedScope:archiveScope(s),reason:'Ended work',requestId:randomUUID()})).state,'changed');
 const corrected={unitId:a.u,periodStart:'2099-01-01',periodEnd:'2099-02-01',rateMajor:4,totalKwh:25,readings:[{spaceId:a.room,kwh:25}],billTotalMajor:100,overrideReason:'',sourceRunId:a.run};
 const snapshot=async()=>({runs:(await query(`SELECT id::text,status::text,total_amount_minor::text,inputs FROM utility_allocation_runs WHERE id=ANY($1::uuid[]) ORDER BY id`,[[a.run,b.run]])).rows,allocations:(await query(`SELECT * FROM utility_allocation_lines WHERE run_id=ANY($1::uuid[]) ORDER BY id`,[[a.run,b.run]])).rows,invoices:(await query(`SELECT * FROM invoices WHERE id=ANY($1::uuid[]) ORDER BY id`,[[a.invoice,b.invoice]])).rows,lines:(await query(`SELECT * FROM invoice_lines WHERE invoice_id=ANY($1::uuid[]) ORDER BY id`,[[a.invoice,b.invoice]])).rows,ledger:(await query(`SELECT * FROM ledger_transactions WHERE lease_id=ANY($1::uuid[]) ORDER BY id`,[[a.lease,b.lease]])).rows,entries:(await query(`SELECT * FROM ledger_entries WHERE lease_id=ANY($1::uuid[]) ORDER BY id`,[[a.lease,b.lease]])).rows,expenses:(await query(`SELECT * FROM expenses WHERE utility_run_id=ANY($1::uuid[]) ORDER BY id`,[[a.run,b.run]])).rows});
 await query(`UPDATE utility_allocation_lines SET posted_ledger_transaction_id=$2 WHERE id=$1`,[a.line,b.ledger]);let saved=await snapshot();await assert.rejects(()=>prepareUtilityRun(s,corrected),error=>error instanceof FlowError&&error.key==='errors.notFound');await assert.rejects(()=>confirmUtilityRun(s,a.run),error=>error instanceof FlowError&&error.key==='errors.notFound');assert.deepEqual(await snapshot(),saved);await query(`UPDATE utility_allocation_lines SET posted_ledger_transaction_id=$2 WHERE id=$1`,[a.line,a.ledger]);
 const wrong=(await query<{id:string}>(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor) SELECT $1,$2,coalesce(max(line_no),0)+1,'utility','Other utility',1,1000,1000 FROM invoice_lines WHERE invoice_id=$2 RETURNING id::text`,[ORG_ID,a.invoice])).rows[0].id;
 await query(`UPDATE utility_allocation_lines SET posted_invoice_line_id=$2 WHERE id=$1`,[a.line,wrong]);saved=await snapshot();await assert.rejects(()=>prepareUtilityRun(s,corrected),error=>error instanceof FlowError&&error.key==='errors.notFound');await assert.rejects(()=>confirmUtilityRun(s,a.run),error=>error instanceof FlowError&&error.key==='errors.notFound');assert.deepEqual(await snapshot(),saved);
 const ownerUnit=(await query<{id:string}>(`INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method) VALUES($1,$2,'owner','whole_unit','even') RETURNING id::text`,[ORG_ID,b.p])).rows[0].id;
 const ownerInput={unitId:ownerUnit,periodStart:'2099-01-01',periodEnd:'2099-02-01',rateMajor:4,totalKwh:20,readings:[],billTotalMajor:80,overrideReason:''};const ownerRun=(await prepareUtilityRun(s,ownerInput)).runId;await confirmUtilityRun(s,ownerRun);
 const ownerRef={kind:'unit' as const,id:ownerUnit};const ownerView=await archiveView(s,ownerRef);assert.equal(ownerView.state,'ready');if(ownerView.state!=='ready')throw new Error('Owner view unavailable');assert.equal((await archiveCommand(s,{ref:ownerRef,desired:'archived',expectedVersion:ownerView.observed.version,renderedScope:archiveScope(s),reason:'Ended work',requestId:randomUUID()})).state,'changed');
 await query(`UPDATE utility_allocation_lines a SET posted_invoice_id=b.posted_invoice_id,posted_invoice_line_id=b.posted_invoice_line_id,posted_ledger_transaction_id=b.posted_ledger_transaction_id,posted_amount_minor=b.posted_amount_minor,posted_description=b.posted_description FROM utility_allocation_lines b WHERE a.run_id=$1 AND b.id=$2`,[ownerRun,b.line]);
 const ownerBefore=(await query(`SELECT * FROM utility_allocation_lines WHERE run_id=$1`,[ownerRun])).rows;const bothBefore=await snapshot();await assert.rejects(()=>prepareUtilityRun(s,{...ownerInput,sourceRunId:ownerRun}),error=>error instanceof FlowError&&error.key==='errors.notFound');await assert.rejects(()=>confirmUtilityRun(s,ownerRun),error=>error instanceof FlowError&&error.key==='errors.notFound');assert.deepEqual((await query(`SELECT * FROM utility_allocation_lines WHERE run_id=$1`,[ownerRun])).rows,ownerBefore);assert.deepEqual(await snapshot(),bothBefore);
});

test('archived two-room run can correct a tenant charge to zero once and replay safely',async()=>{
 const sid=randomUUID();await query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`,[sid,USERS.admin,randomUUID()]);const s:Session={userId:USERS.admin,sessionId:sid,email:'',name:'admin',kind:'staff',role:'admin',orgId:ORG_ID,liveOrgId:ORG_ID,environment:'live',locale:'en',calendar:'gregorian',leaseId:null};
 await query(`INSERT INTO platform_settings(key,value) VALUES('record_archive',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,[ORG_ID]);await query(`UPDATE organizations SET feature_flags=jsonb_set(coalesce(feature_flags,'{}'::jsonb),'{record_archive}','true'::jsonb,true) WHERE id=$1`,[ORG_ID]);
 const p=(await query<{id:string}>(`INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text`,[ORG_ID,`B015 zero ${randomUUID()}`])).rows[0].id;
 const u=(await query<{id:string}>(`INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method) VALUES($1,$2,'one','by_room','submeter') RETURNING id::text`,[ORG_ID,p])).rows[0].id;
 const ids=[] as Array<{room:string;lease:string;contact:string}>;
 for(const [label,user] of [['A',USERS.tenant],['B',USERS.tenant2]] as const){const room=(await query<{id:string}>(`INSERT INTO rooms(org_id,unit_id,label,electricity_method) VALUES($1,$2,$3,'submeter') RETURNING id::text`,[ORG_ID,u,label])).rows[0].id;const contact=(await query<{id:string}>(`SELECT id::text FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant AND archived_at IS NULL`,[ORG_ID,user])).rows[0];assert.ok(contact);const lease=(await query<{id:string}>(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$4,'active','2099-01-01','2099-02-01','TWD',0) RETURNING id::text`,[ORG_ID,p,u,room])).rows[0].id;await query(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')`,[ORG_ID,lease,contact.id]);ids.push({room,lease,contact:contact.id});}
 const input={unitId:u,periodStart:'2099-01-01',periodEnd:'2099-02-01',rateMajor:4,totalKwh:30,readings:[{spaceId:ids[0].room,kwh:20},{spaceId:ids[1].room,kwh:10}],billTotalMajor:120,overrideReason:''};const run=(await prepareUtilityRun(s,input)).runId;await confirmUtilityRun(s,run);
 const before=await query<{id:string;lease_id:string;posted_ledger_transaction_id:string;posted_amount_minor:string}>(`SELECT id::text,lease_id::text,posted_ledger_transaction_id::text,posted_amount_minor::text FROM utility_allocation_lines WHERE run_id=$1 ORDER BY lease_id`,[run]);assert.equal(before.rowCount,2);const a=before.rows.find(x=>x.lease_id===ids[0].lease)!,b=before.rows.find(x=>x.lease_id===ids[1].lease)!;assert.equal(a.posted_amount_minor,'8000');assert.equal(b.posted_amount_minor,'4000');
 await query(`UPDATE leases SET status='ended' WHERE id=ANY($1::uuid[])`,[ids.map(x=>x.lease)]);const ref={kind:'unit' as const,id:u};const v=await archiveView(s,ref);assert.equal(v.state,'ready');if(v.state!=='ready')throw new Error('View unavailable');assert.equal((await archiveCommand(s,{ref,desired:'archived',expectedVersion:v.observed.version,renderedScope:archiveScope(s),reason:'Ended work',requestId:randomUUID()})).state,'changed');
 const zero={...input,sourceRunId:run,totalKwh:10,billTotalMajor:40,readings:[{spaceId:ids[0].room,kwh:0},{spaceId:ids[1].room,kwh:10}]};
 await rejectsArchivedUtilityWithFlagsOff(s,zero,run);
 await prepareUtilityRun(s,zero);
 await rejectsArchivedUtilityWithFlagsOff(s,zero,run);
 await confirmUtilityRun(s,run);
 const after=(await query<{id:string;lease_id:string;bearer:string;posted_ledger_transaction_id:string|null;amount_minor:string}>(`SELECT id::text,lease_id::text,bearer::text,posted_ledger_transaction_id::text,amount_minor::text FROM utility_allocation_lines WHERE run_id=$1 ORDER BY lease_id`,[run])).rows;const zeroLine=after.find(x=>x.id===a.id)!;const other=after.find(x=>x.id===b.id)!;assert.equal(zeroLine.lease_id,ids[0].lease);assert.equal(zeroLine.bearer,'tenant');assert.equal(zeroLine.amount_minor,'0');assert.equal(zeroLine.posted_ledger_transaction_id,null);assert.equal(other.posted_ledger_transaction_id,b.posted_ledger_transaction_id);
 const totals=async()=>({receivable:(await query<{amount:string}>(`SELECT coalesce(sum(amount_minor),0)::text AS amount FROM ledger_entries WHERE org_id=$1 AND lease_id=$2 AND account='tenant_receivable'`,[ORG_ID,ids[0].lease])).rows[0].amount,reversals:(await query(`SELECT id FROM ledger_transactions WHERE org_id=$1 AND reverses_transaction_id=$2`,[ORG_ID,a.posted_ledger_transaction_id])).rowCount,credits:(await query(`SELECT il.id FROM invoice_lines il JOIN invoices i ON i.org_id=il.org_id AND i.id=il.invoice_id WHERE i.org_id=$1 AND i.lease_id=$2 AND il.charge_type='credit'`,[ORG_ID,ids[0].lease])).rowCount});
 const expected=await totals();assert.deepEqual(expected,{receivable:'0',reversals:1,credits:1});await confirmUtilityRun(s,run);assert.deepEqual(await totals(),expected);
});
