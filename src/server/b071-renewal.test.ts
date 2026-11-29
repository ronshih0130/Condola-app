import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as renewal from './b071-renewal';
import { renewalHandoffId, renewalLeaseInput } from './b071-renewal-context';
import { leaseInputFromForm } from './lease-form';
import { prepareRenewalSave } from './b071-renewal-save';
import type { Client } from 'pg';
import type { Session } from './types';
const s={orgId:'10000000-0000-4000-8000-000000000001',liveOrgId:'10000000-0000-4000-8000-000000000001',sessionId:'20000000-0000-4000-8000-000000000001',userId:'30000000-0000-4000-8000-000000000001',environment:'live',kind:'staff',role:'admin'} as Session;
const entries=[renewal.readRenewal,renewal.recordPartyIntent,renewal.compareRenewalTerms,renewal.saveRenewalTerms,renewal.readRenewalPrefill,renewal.openRenewalCreate];
test('MGT-130 AC9 every backend refuses OFF/failed lookup before input/transaction; scope wins',async()=>{
 for(const admission of [async()=>false,async()=>{throw Error('lookup');}]) for(const entry of entries)
  await assert.rejects(entry(s,()=>assert.fail('input'),{admission,transaction:async()=>assert.fail('business')}),/errors.notFound/);
 for(const entry of entries) await assert.rejects(entry({...s,liveOrgId:'other'},()=>assert.fail('input'),{admission:async()=>assert.fail('flag')}),/errors.forbidden/);
 for(const role of ['accountant','maintenance',null] as const) await assert.rejects(renewal.recordPartyIntent({...s,role},()=>assert.fail('input'),{admission:async()=>true}),/errors.forbidden/);
});
test('MGT-130 AC6 opaque ids and authoritative server prefill ignore forged linked form values',()=>{
 for(const value of ['',null,{},'forged','signed.payload']) assert.throws(()=>renewalHandoffId(value));
 assert.equal(renewalHandoffId(s.orgId),s.orgId);
 const inputs={startDate:'2027-01-01',months:'12',rent:'10000',dueDay:'5',depositMonths:'2'};
 const handoff={handoffId:s.sessionId,leaseId:s.orgId,targetId:s.orgId,tenantContactId:s.orgId,tenantUserId:s.userId,inputs,fingerprint:'f',termsRevision:1,depositReason:'saved'};
 const form=new FormData();form.set('rent','999999');form.set('roomId','forged');form.set('startDate','2026-01-01');
 const value=renewalLeaseInput({...leaseInputFromForm(form),startDate:'bad'},handoff);
 assert.equal(value.rentMajor,10000);assert.equal(value.startDate,inputs.startDate);assert.equal(value.endDate,'2027-12-31');
 assert.equal(value.roomId,s.orgId);assert.equal(value.tenantContactId,s.orgId);assert.equal(value.idempotencyKey,s.sessionId);assert.equal(value.depositReason,'saved');
});
test('MGT-130 AC6 handoff lookups refuse forged, expired, changed-terms and other-actor DB verdicts',async()=>{
 for(const status of ['invalid','expired','conflict','locked']) {
  const transaction=(async(_user:unknown,fn:(client:unknown)=>Promise<unknown>)=>fn({query:async()=>({rows:[{r:{status}}]})})) as NonNullable<renewal.RenewalDeps['transaction']>;
  await assert.rejects(renewal.readRenewalPrefill(s,()=>({handoffId:s.orgId}),{admission:async()=>true,transaction}),/b071.conflict/);
 }
});
test('MGT-130 AC6 issuance returns only opaque id and pins the current saved revision',async()=>{
 let parameters:unknown[]=[];
 const transaction=(async(_user:unknown,fn:(client:unknown)=>Promise<unknown>)=>fn({query:async(q:string,p:unknown[])=>{
  if(q.includes('b071_issue_handoff'))parameters=p;return {rows:[{r:{status:'issued',handoffId:s.sessionId,inputs:{forged:true}}}]};
 }})) as NonNullable<renewal.RenewalDeps['transaction']>;
 assert.deepEqual(await renewal.openRenewalCreate(s,()=>({leaseId:s.orgId,termsRevision:3,fingerprint:'f'}),{admission:async()=>true,transaction}),{handoffId:s.sessionId});
 assert.deepEqual(parameters.slice(0,7),[s.orgId,s.liveOrgId,s.environment,s.sessionId,s.orgId,3,'f']);
});
test('MGT-130 AC6 transaction prepare refuses invalid/expired/consumed/stale handoffs; only saved receipt replays',async()=>{
 const handoff={handoffId:s.sessionId,leaseId:s.orgId,targetId:s.orgId,tenantContactId:s.orgId,tenantUserId:s.userId,inputs:{startDate:'2027-01-01',months:'12',rent:'10000',dueDay:'5',depositMonths:'2'},fingerprint:'f',termsRevision:1,depositReason:''};
 for(const status of ['invalid','expired','conflict','locked','saved']) {
  const calls:string[]=[];const client={query:async(q:string,p:unknown[])=>{
   calls.push(q);if(q.includes('b071_prepare_create')) {assert.equal(p[4],handoff.handoffId);return {rows:[{r:{status,leaseId:s.orgId}}]};}return {rows:[]};
  }} as unknown as Client;
  const run=prepareRenewalSave(client,s,handoff,leaseInputFromForm(new FormData()));
  if(status==='saved')assert.equal((await run).leaseId,s.orgId);else await assert.rejects(run);
  assert.ok(calls.includes('SET LOCAL ROLE authenticated'));assert.equal(calls.filter(q=>q.includes('b071_prepare_create')).length,1);
 }
});
test('MGT-130 AC2 server adapter pins actor/org, preserves staff channel and dates',async()=>{
 let parameters:unknown[]=[];
 const transaction=(async(_user:unknown,fn:(client:unknown)=>Promise<unknown>)=>fn({query:async(q:string,p:unknown[])=>{
  if(q.includes('b071_record_party_intent'))parameters=p;return {rows:[{r:{status:'saved'}}]};
 }})) as NonNullable<renewal.RenewalDeps['transaction']>;
 const form={leaseId:s.orgId,requestId:s.sessionId,partyKey:'tenant',expectedRevision:0,noticeRevision:0,fingerprint:'fp',choice:'decline' as const,staffChannel:'phone' as const,statedOn:'2025-01-01',plannedOn:'2030-01-01'};
 assert.equal((await renewal.recordPartyIntent(s,()=>form,{admission:async()=>true,transaction})).status,'saved');
 assert.deepEqual(parameters.slice(0,4),[s.orgId,s.liveOrgId,s.environment,s.sessionId]);
 assert.deepEqual(parameters.slice(10,14),['decline','phone','2025-01-01','2030-01-01']);
});
test('MGT-130 AC6 source integration uses one transaction, suppresses notification, preserves latest stream isolation',()=>{
 const source=readFileSync('src/server/domain.ts','utf8'),sql=readFileSync('supabase/migrations/20261128110000_b071_renewal_s1.sql','utf8');
 assert.match(source,/if \(!renewal && !result.reused\)/);assert.match(source,/recordRenewalCreated\(client,session,renewal,input,saved\)/);
 assert.ok(source.indexOf('prepareRenewalSave(client,session,renewal,input)')<source.indexOf('const replay = !renewal'));
 assert.match(sql,/i\.party_key='tenant'/);assert.match(sql,/source_record_id\) WHERE kind='renewal_drafted'/);
 assert.match(sql,/VALUES\('renewal_drafted','20261128110000_b071_renewal_s1.sql'\)/);
 assert.doesNotMatch(sql,/UPDATE\s+(?:public\.)?leases\s+SET\s+(?:renewal_status|moved_out_on)/i);
});

test('TEN-57 #221 unchanged approved frame mapper consumes staff-first own-answer DTO',async()=>{
 const {asIntentView,intentFrame}=await import('../components/v3/tenant/intent-model');
 for(const choice of ['renew','undecided','decline']) {
  const dto={status:'ready',revision:1,fingerprint:'f',today:'2026-11-28',endDate:'2026-12-30',calendar:'gregorian',active:true,eligible:false,editable:true,staffActed:false,isAnswerer:true,choice,answererName:null,recordedOn:'2026-11-28',notice:{planned_on:'2026-12-30'}};
  const view=asIntentView(dto)!;assert.equal(intentFrame(view),choice==='decline'?'notice':choice);
  assert.equal(intentFrame(asIntentView({...dto,editable:false,staffActed:true})!),'locked');
  assert.equal(view.notice?.source,null);
 }
});

test('MGT-130 AC9 Round34 save preserves its entire latest body except tenant-stream lock scope',()=>{
 const original=readFileSync('supabase/migrations/20261127190000_mgt131_handover_schedule.sql','utf8');
 const migration=readFileSync('supabase/migrations/20261128110000_b071_renewal_s1.sql','utf8');
 const body=(s:string)=>s.match(/CREATE(?: OR REPLACE)? FUNCTION app\.r34_save_handover_schedule\([\s\S]*?END \$\$;/)![0];
 assert.equal(body(migration),body(original).replace('CREATE FUNCTION','CREATE OR REPLACE FUNCTION').replace('FROM app.lease_party_intents WHERE org_id=p_org AND lease_id=p_lease FOR UPDATE',"FROM app.lease_party_intents WHERE org_id=p_org AND lease_id=p_lease AND party_key='tenant' FOR UPDATE"));
});

test('MGT-130 AC6 renewal insert stays in the outer transaction for current-xid provenance',()=>{
 const source=readFileSync('src/server/domain.ts','utf8');
 assert.match(source,/if \(!renewal\) await client.query\("SAVEPOINT lease_idempotency"\)/);
 assert.match(source,/if \(renewal\) throw error;\s*await client.query\("ROLLBACK TO SAVEPOINT lease_idempotency"\)/);
});

test('MGT-130 AC6 DB handoff replaces signed payload and locks consumption atomically',()=>{
 const sql=readFileSync('supabase/migrations/20261128110000_b071_renewal_s1.sql','utf8');
 assert.match(sql,/CREATE TABLE app\.b071_renewal_handoffs/);
 assert.match(sql,/FROM app\.b071_renewal_handoffs[\s\S]*?FOR UPDATE/);
 assert.match(sql,/UPDATE app\.b071_renewal_handoffs SET consumed_at=clock_timestamp\(\),new_lease_id=p_new/);
 const source=readFileSync('src/server/b071-renewal-context.ts','utf8');
 assert.doesNotMatch(source,/createHmac|timingSafeEqual|process\.env/);
});

test('MGT-130 AC6 SQL handoff revalidates identity/expiry before replay and revisions before fresh save',()=>{
 const sql=readFileSync('supabase/migrations/20261128110000_b071_renewal_s1.sql','utf8');
 const body=(name:string)=>sql.slice(sql.indexOf('CREATE FUNCTION app.'+name+'(')).split('END $$;')[0];
 for(const name of ['b071_prepare_create','b071_record_renewal_created']) {
  const source=body(name);
  assert.match(source,/live_org_id=p_live AND environment=p_env AND actor_user_id=auth.uid\(\) FOR UPDATE/);
  assert.match(source,/handoff.expires_at<=clock_timestamp\(\)/);
 }
 const prepare=body('b071_prepare_create');
 assert.ok(prepare.indexOf('FOR UPDATE')<prepare.indexOf('FROM app.lease_renewal_receipts'));
 assert.ok(prepare.indexOf('handoff.expires_at<=clock_timestamp()')<prepare.indexOf('FROM app.lease_renewal_receipts'));
 assert.match(prepare,/prior.payload=jsonb_build_object\('context',view_row,'input',p_payload\)/);
 assert.match(body('b071_handoff_context'),/termsRevision.*IS DISTINCT FROM handoff.terms_revision/);
 const consume=body('b071_record_renewal_created');
 assert.match(consume,/occupied.id<>p_new/); // Own just-inserted successor is not a competing lease.
 assert.match(consume,/fresh->>'fingerprint' IS DISTINCT FROM handoff.snapshot->>'fingerprint'/);
 assert.ok(consume.indexOf("'renewal_drafted'")<consume.indexOf('UPDATE app.b071_renewal_handoffs'));
});
