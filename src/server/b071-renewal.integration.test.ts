import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { renewalHarness, ORG_ID, USERS } from './b071-renewal-fixtures';
import { readTenantIntent } from './b089-tenant-intent';
let h:Awaited<ReturnType<typeof renewalHarness>>;
test.before(async()=>{h=await renewalHarness();});
test.after(async()=>{await h?.cleanup();});
const count=async(lease:string)=>(await h.db.query('SELECT count(*)::int n FROM app.lease_party_intent_versions WHERE lease_id=$1',[lease])).rows[0].n;
async function tenant(lease:string,who:'tenant'|'tenant2'='tenant') {const c=await h.begin(who);try{return await h.call(c,'b089_read',[lease,true,false],who);}finally{await h.close(c);}}
test('MGT-130 AC2 / TEN-57 AC6 #221 staff-first read is own saved answer, claim and acted lock',async()=>{
 const lease=await h.fixture('Asia/Taipei');
 // The shared R34 fixture adds only the primary tenant; #221 is about every tenant on the lease, so add tenant2 as co-tenant.
 const co=await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) SELECT $1,$2,id,'co_tenant' FROM contacts WHERE org_id=$1 AND user_id=$3 AND is_tenant",[ORG_ID,lease,USERS.tenant2]);
 assert.equal(co.rowCount,1,'tenant2 needs a tenant contact in ORG_ID');
 assert.equal((await h.record(lease)).status,'saved');
 for(const who of ['tenant','tenant2'] as const) {
  const v=await tenant(lease,who);assert.equal(v.choice,'renew');assert.equal(v.isAnswerer,true);assert.equal(v.editable,true);assert.equal(v.answerer,null);assert.equal(v.proposal,null);
  assert.equal(JSON.stringify(v).includes('phone'),false);assert.equal(JSON.stringify(v).includes(USERS.admin),false);
  // The adapter reads the move-out-notice global switch from env, as in b089-ten-intent.integration.test.ts.
  const old=process.env.MOVE_OUT_NOTICE_ENABLED;process.env.MOVE_OUT_NOTICE_ENABLED='true';
  try{const adapter=await readTenantIntent(h.session(who),()=>lease,{enabled:async()=>true});assert.equal(adapter.isAnswerer,true);}
  finally{if(old===undefined)delete process.env.MOVE_OUT_NOTICE_ENABLED;else process.env.MOVE_OUT_NOTICE_ENABLED=old;}
 }
 const before=await tenant(lease,'tenant2'),c=await h.begin('tenant2');
 try{assert.equal((await h.call(c,'b089_write',[lease,randomUUID(),before.revision,before.fingerprint,'change','undecided',null,false,true,false],'tenant2')).status,'saved');await c.query('COMMIT');}finally{await h.close(c);}
 assert.equal((await tenant(lease,'tenant2')).isAnswerer,true);assert.equal((await tenant(lease)).isAnswerer,false);
 assert.equal((await tenant(lease)).modified,true);assert.equal(await count(lease),2);
 await h.save(lease,await h.read(lease));
 assert.equal((await tenant(lease,'tenant2')).editable,false);assert.equal((await tenant(lease,'tenant2')).staffActed,true);
});
test('MGT-130 AC2 staff correction retains history and original app answerer; replay before stale',async()=>{
 const lease=await h.fixture(),first=await h.readRenewal(lease),request=randomUUID();
 await h.record(lease,'renew','tenant',null,request,first);
 const corrected=await h.record(lease,'undecided');assert.equal(corrected.modified,true);
 assert.equal((await h.record(lease,'renew','tenant',null,request,first)).replayed,true);assert.equal(await count(lease),2);
 const history=await h.readRenewal(lease);assert.equal((history.history as unknown[]).length,2);
});
test('MGT-130 AC7 one notice: same party correction, other-party conflict atomic, staff unrestricted civil dates',async()=>{
 const lease=await h.fixture(),owner=(await h.db.query('SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_owner',[ORG_ID,USERS.owner])).rows[0].id;
 await h.db.query('INSERT INTO property_owners(org_id,property_id,owner_contact_id) SELECT org_id,property_id,$2 FROM leases WHERE id=$1',[lease,owner]);
 assert.equal((await h.record(lease,'decline','tenant','2020-01-01')).status,'saved');
 assert.equal((await h.record(lease,'decline','tenant','2035-01-01')).modified,true);
 assert.equal((await h.record(lease,'decline','owner:'+owner,'2027-01-01')).status,'conflict');
 assert.equal(await count(lease),2);
 const notice=(await h.db.query('SELECT * FROM app.read_effective_move_out_notice($1,$2,current_date)',[ORG_ID,lease])).rows[0];assert.equal(notice.declined,true);assert.equal(notice.revision,2);
 assert.equal((await h.db.query('SELECT count(*)::int n FROM app.lease_move_out_notices WHERE lease_id=$1',[lease])).rows[0].n,1);
 const other=await h.fixture();await h.db.query('INSERT INTO property_owners(org_id,property_id,owner_contact_id) SELECT org_id,property_id,$2 FROM leases WHERE id=$1',[other,owner]);
 await h.record(other,'decline','owner:'+owner,'2030-01-01');
 assert.equal((await h.db.query('SELECT declined FROM app.read_effective_move_out_notice($1,$2,current_date)',[ORG_ID,other])).rows[0].declined,false);
 assert.equal((await h.record(other,'decline','tenant','2030-01-01')).status,'conflict');
});
test('MGT-130 AC2 owner explicit precedence, several owners, no owner and rules OFF',async()=>{
 const lease=await h.fixture();await h.record(lease);const inputs=await h.inputs(lease);
 assert.equal((await h.readRenewal(lease,inputs)).ready,true);
 const owner=(await h.db.query('SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_owner',[ORG_ID,USERS.owner])).rows[0].id;
 const owner2=(await h.db.query("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic owner 2',true) RETURNING id",[ORG_ID])).rows[0].id;
 for(const id of [owner,owner2])await h.db.query('INSERT INTO property_owners(org_id,property_id,owner_contact_id) SELECT org_id,property_id,$2 FROM leases WHERE id=$1',[lease,id]);
 let view=await h.readRenewal(lease,inputs);assert.equal((view.owners as unknown[]).length,2);assert.equal(view.ready,true);
 assert.ok((view.owners as {ruleDate:unknown}[]).every(o=>o.ruleDate===null));
 await h.record(lease,'undecided','owner:'+owner);assert.equal((await h.readRenewal(lease,inputs)).ready,false);
 await h.db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"owner_rules\":false}'::jsonb WHERE id=$1",[ORG_ID]);
 try {
  await h.record(lease,'renew','owner:'+owner);assert.equal((await h.readRenewal(lease,inputs)).ready,false);
  await h.record(lease,'renew','owner:'+owner2);assert.equal((await h.readRenewal(lease,inputs)).ready,true);
 }finally{await h.db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"owner_rules\":true}'::jsonb WHERE id=$1",[ORG_ID]);}
 view=await h.readRenewal(lease,inputs);assert.equal(view.ready,true);
});
test('MGT-130 AC9 scope before OFF, cross-org/role denials and private ACLs',async()=>{
 const lease=await h.fixture();
 for(const who of ['accountant','maintenance','tenant','owner','coastAdmin'] as const) {
  const c=await h.begin(who);try{await assert.rejects(h.call(c,'b071_admission',[false,true],who),{code:'42501'});}finally{await h.close(c);}
 }
 const c=await h.begin();try {
  await c.query('RESET ROLE');await c.query("UPDATE platform_settings SET value='{}' WHERE key='lease_renewal'");await c.query('SET LOCAL ROLE service_role');
  assert.equal((await h.call(c,'b071_record_party_intent',[null,null,null,-1,-1,null,null,null,null,null,false])).status,'disabled');
  await c.query("SELECT set_config('app.active_org_id','wrong',true)");await assert.rejects(h.call(c,'b071_admission',[false,true]),{code:'42501'});
 }finally{await h.close(c);}
 assert.equal(await count(lease),0);
 for(const role of ['anon','authenticated','service_role'])assert.equal((await h.db.query("SELECT has_table_privilege($1,'app.lease_renewal_receipts','INSERT') ok",[role])).rows[0].ok,false);
 for(const role of ['anon','authenticated'])assert.equal((await h.db.query("SELECT has_function_privilege($1,'app.b071_record_renewal_created(uuid,uuid,text,uuid,uuid,jsonb,uuid,jsonb,boolean)','EXECUTE') ok",[role])).rows[0].ok,false);
});

test('MGT-130 AC2 owner rent rule compares exact monthly equivalents and stale context detects rule changes',async()=>{
 const lease=await h.fixture();await h.record(lease);
 const owner=(await h.db.query('SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_owner',[ORG_ID,USERS.owner])).rows[0].id;
 await h.db.query('INSERT INTO property_owners(org_id,property_id,owner_contact_id) SELECT org_id,property_id,$2 FROM leases WHERE id=$1',[lease,owner]);
 await h.db.query("UPDATE leases SET rent_amount_minor=3000100,rent_frequency='quarterly' WHERE id=$1",[lease]);
 await h.db.query("INSERT INTO app.b091_owner_rule_revisions(org_id,owner_contact_id,revision,renewal_rule,previous_rule,request_id,created_by) VALUES($1,$2,1,'delegate_unless_lower','delegate_notify',$3,$4)",[ORG_ID,owner,randomUUID(),USERS.owner]);
 const inputs=await h.inputs(lease),lower=await h.readRenewal(lease,inputs);assert.equal(lower.ready,false);
 const higher=await h.readRenewal(lease,{...inputs,rent:'10001'});assert.equal(higher.ready,true);
 await h.record(lease,'decline','owner:'+owner,'2030-01-01');assert.equal((await h.readRenewal(lease,{...inputs,rent:'10001'})).ready,false);
});

test('MGT-130 AC5 SQL and wizard derived terms agree on overflow and TWD half-month rounding',async()=>{
 const row=(await h.db.query("SELECT app.b071_terms($1,'TWD',2) result",[{startDate:'2026-01-31',months:'1',rent:'101',dueDay:'5',depositMonths:'0.5'}])).rows[0].result;
 assert.equal(row.endDate,'2026-03-02');assert.equal(row.depositMinor,'5100');
 assert.equal((await h.db.query("SELECT app.b071_terms(NULL,'TWD',2) result")).rows[0].result,null);
});

test('MGT-130 AC5 terms resolve existing deposit policy, require override and preserve exact prefill tuple',async()=>{
 const lease=await h.fixture();await h.record(lease);const inputs={...await h.inputs(lease),depositMonths:'3'};
 const view=await h.readRenewal(lease,inputs);assert.equal(view.depositState,'reason');
 const c=await h.begin();try {
  const request=randomUUID();const args=[lease,request,view.fingerprint,inputs,'',false];
  assert.equal((await h.call(c,'b071_save_renewal_terms',args)).status,'invalid');
  args[4]='Synthetic approved override';assert.equal((await h.call(c,'b071_save_renewal_terms',args)).status,'saved');await c.query('COMMIT');
 }finally{await h.close(c);}
 assert.deepEqual((await h.readRenewal(lease)).inputs,inputs);
});

test('MGT-130 AC6/9 handoff gateways are service-only, private table has no direct grants, and OFF wins',async()=>{
 for(const role of ['anon','authenticated','service_role']) {
  assert.equal((await h.db.query("SELECT has_table_privilege($1,'app.b071_renewal_handoffs','SELECT,INSERT,UPDATE,DELETE,TRUNCATE') ok",[role])).rows[0].ok,false);
 }
 const gateways=[
  ['b071_issue_handoff','uuid,uuid,text,uuid,uuid,integer,text,boolean',[null,null,null,false]],
  ['b071_read_handoff','uuid,uuid,text,uuid,uuid,boolean',[null,false]],
  ['b071_prepare_create','uuid,uuid,text,uuid,uuid,jsonb,boolean',[null,null,false]],
  ['b071_record_renewal_created','uuid,uuid,text,uuid,uuid,jsonb,uuid,jsonb,boolean',[null,null,null,null,false]],
 ] as const;
 for(const [name,signature] of gateways) for(const role of ['anon','authenticated','service_role']) {
  assert.equal((await h.db.query("SELECT has_function_privilege($1,$2,'EXECUTE') ok",[role,`app.${name}(${signature})`])).rows[0].ok,role==='service_role');
 }
 for(const [name,,args] of gateways) {
  const c=await h.begin();try {
   await c.query('RESET ROLE');await c.query("UPDATE platform_settings SET value='{}' WHERE key='lease_renewal'");await c.query('SET LOCAL ROLE service_role');
   const result=await h.call(c,name,[...args]);
   if(name==='b071_record_renewal_created')assert.fail('record must throw on OFF');
   assert.equal(result.status,'disabled');
  }catch(error){if(name!=='b071_record_renewal_created')throw error;assert.match(String(error),/errors.notFound/);}
  finally{await h.close(c);}
 }
});

// Review r1 F2: observe the wait edge, rather than hoping Promise.all overlaps.
async function bounded(c:import('pg').Client) {
 await c.query("SET LOCAL lock_timeout='3s'");await c.query("SET LOCAL statement_timeout='8s'");
 return Number((await c.query('SELECT pg_backend_pid() pid')).rows[0].pid);
}
async function waitForBlock(waiter:number,blocker:number) {
 const until=Date.now()+2000;
 while(Date.now()<until) {
  if((await h.db.query('SELECT $2::int=ANY(pg_blocking_pids($1)) blocked',[waiter,blocker])).rows[0].blocked)return;
  await new Promise(resolve=>setTimeout(resolve,10));
 }
 assert.fail('expected two-connection lock wait was not observed');
}
async function ownerFixture(dual=false) {
 const lease=await h.fixture('Asia/Taipei');
 // Fresh actor/contact isolates B091's exactly-one-owner admission from other fixtures.
 const owner=dual
  ? (await h.db.query('SELECT contact_id id FROM lease_parties WHERE lease_id=$1 AND role=\'primary\'',[lease])).rows[0].id as string
  : (await h.db.query("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic race owner',true) RETURNING id",[ORG_ID])).rows[0].id as string;
 if(dual)await h.db.query('UPDATE contacts SET is_owner=true WHERE org_id=$1 AND id=$2',[ORG_ID,owner]);
 const binding=(await h.db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) SELECT org_id,property_id,$2,DATE '2000-01-01' FROM leases WHERE id=$1 RETURNING id,property_id",[lease,owner])).rows[0];
 return {lease,owner,binding};
}
async function intentOn(c:import('pg').Client,lease:string,owner:string,view:Record<string,unknown>) {
 const party='owner:'+owner,revision=(view.owners as {partyKey:string;revision:number}[]).find(o=>o.partyKey===party)?.revision ?? 0;
 return h.call(c,'b071_record_party_intent',[lease,randomUUID(),party,revision,view.noticeRevision,view.intentFingerprint,'renew','phone','2026-11-28',null,false]);
}
for(const dual of [false,true])for(const ownerFirst of [true,false]) {
 test(`MGT-130 AC2 two connections: updateOwner ${ownerFirst?'first':'second'}, dual-role=${dual}`,async()=>{
  const f=await ownerFixture(dual),view=await h.readRenewal(f.lease);
  const editor=await h.begin(),intent=await h.begin();let pending:Promise<unknown>|undefined;
  try {
   const ep=await bounded(editor),ip=await bounded(intent);await editor.query('RESET ROLE');
   const update=()=>editor.query('UPDATE contacts SET display_name=display_name WHERE org_id=$1 AND id=$2',[ORG_ID,f.owner]);
   const replace=async()=>{
    await editor.query('DELETE FROM property_owners WHERE org_id=$1 AND id=$2',[ORG_ID,f.binding.id]);
    await editor.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,DATE '2000-01-01')",[ORG_ID,f.binding.property_id,f.owner]);
   };
   if(ownerFirst) {
    await update();pending=intentOn(intent,f.lease,f.owner,view);void pending.catch(()=>{});
    await waitForBlock(ip,ep);await replace();await editor.query('COMMIT');
    // The captured binding id was deleted/replaced while contact SHARE waited.
    await assert.rejects(pending,{code:'40001'});
    assert.equal(await count(f.lease),0);
   }else {
    assert.equal((await intentOn(intent,f.lease,f.owner,view)).status,'saved');
    pending=update();void pending.catch(()=>{});await waitForBlock(ep,ip);
    await intent.query('COMMIT');await pending;await replace();await editor.query('COMMIT');
    assert.equal(await count(f.lease),1);
   }
  }finally {
   // Release either blocker before draining a pending waiter, even on assertion failure.
   await (ownerFirst?editor:intent).query('ROLLBACK');await pending?.catch(()=>{});
   await h.close(editor);await h.close(intent);
  }
 });
}
for(const dual of [false,true])for(const ruleFirst of [true,false]) {
 test(`MGT-130 AC2 two connections: B091 rule ${ruleFirst?'first':'second'}, dual-role=${dual}`,async()=>{
  const f=await ownerFixture(dual),who=dual?'tenant':'owner';
  // Temporarily give this actor exactly this owner contact, restoring all identities afterwards.
  const contacts=(await h.db.query('SELECT id,user_id FROM contacts WHERE org_id=$1 AND is_owner AND user_id=$2',[ORG_ID,USERS[who]])).rows;
  await h.db.query('UPDATE contacts SET user_id=NULL WHERE org_id=$1 AND is_owner AND user_id=$2 AND id<>$3',[ORG_ID,USERS[who],f.owner]);
  await h.db.query('UPDATE contacts SET user_id=$3 WHERE org_id=$1 AND id=$2',[ORG_ID,f.owner,USERS[who]]);
  const view=await h.readRenewal(f.lease),rule=await h.begin(who),intent=await h.begin();let pending:Promise<unknown>|undefined;
  try {
   const rp=await bounded(rule),ip=await bounded(intent);
   const revision=Number((await h.db.query('SELECT coalesce(max(revision),0) n FROM app.b091_owner_rule_revisions WHERE org_id=$1 AND owner_contact_id=$2',[ORG_ID,f.owner])).rows[0].n);
   const {ownerRulePayloadFingerprint}=await import('./b091-owner-rules');
   const latest=(await h.db.query('SELECT renewal_rule FROM app.b091_owner_rule_revisions WHERE org_id=$1 AND owner_contact_id=$2 ORDER BY revision DESC LIMIT 1',[ORG_ID,f.owner])).rows[0]?.renewal_rule;
   const nextRule=latest==='ask_every_time'?'delegate_notify':'ask_every_time';
   const write=()=>h.call(rule,'b091_owner_rule_set',[randomUUID(),nextRule,revision,ownerRulePayloadFingerprint({rule:nextRule,expectedRevision:revision})],who);
   if(ruleFirst) {
    assert.equal((await write()).status,'saved');pending=intentOn(intent,f.lease,f.owner,view);void pending.catch(()=>{});
    await waitForBlock(ip,rp);await rule.query('COMMIT');
    assert.equal((await pending as {status:string}).status,'saved');await intent.query('COMMIT');
   }else {
    assert.equal((await intentOn(intent,f.lease,f.owner,view)).status,'saved');pending=write();void pending.catch(()=>{});
    await waitForBlock(rp,ip);await intent.query('COMMIT');
    assert.equal((await pending as {status:string}).status,'saved');await rule.query('COMMIT');
   }
   const after=await h.readRenewal(f.lease),card=(after.owners as {contactId:string;choice:string}[]).find(o=>o.contactId===f.owner);
   assert.equal(card?.choice,'renew','explicit owner intent still overrides the committed rule');
   assert.equal(await count(f.lease),1);
   assert.equal(Number((await h.db.query('SELECT max(revision) n FROM app.b091_owner_rule_revisions WHERE org_id=$1 AND owner_contact_id=$2',[ORG_ID,f.owner])).rows[0].n),revision+1);
  }finally {
   await (ruleFirst?rule:intent).query('ROLLBACK');await pending?.catch(()=>{});await h.close(rule);await h.close(intent);
   if(!dual)await h.db.query('UPDATE contacts SET user_id=NULL WHERE id=$1',[f.owner]);
   for(const row of contacts)await h.db.query('UPDATE contacts SET user_id=$2 WHERE id=$1',[row.id,row.user_id]);
  }
 });
}

async function renewalForm(dual=false) {
 const {openRenewalCreate,saveRenewalTerms}=await import('./b071-renewal');
 const dualFixture=dual?await ownerFixture(true):null;
 const lease=dualFixture?.lease ?? await h.fixture('Asia/Taipei');await h.record(lease);
 if(dualFixture)await h.record(lease,'renew','owner:'+dualFixture.owner);
 const inputs=await h.inputs(lease),initial=await h.readRenewal(lease,inputs);
 assert.equal((await saveRenewalTerms(h.session(),()=>({leaseId:lease,inputs,fingerprint:initial.fingerprint,requestId:randomUUID()}))).status,'saved');
 const view=await h.readRenewal(lease),opened=await openRenewalCreate(h.session(),()=>({leaseId:lease,termsRevision:Number(view.termsRevision),fingerprint:view.fingerprint}));
 const form=new FormData();form.set('renewalHandoffId',opened.handoffId);
 return {lease,opened,form};
}
for(const dual of [false,true])test(`MGT-130 AC6 two connections: concurrent real createLease same handoff saves one lease and fact, dual-role=${dual}`,async()=>{
 const {createRenewalLeaseFromForm}=await import('./lease-form');
 const previousDemo=process.env.DEMO_MODE,previousOptions=process.env.PGOPTIONS;
 process.env.DEMO_MODE='false';process.env.PGOPTIONS='-c lock_timeout=3s -c statement_timeout=8s';
 let gate:import('pg').Client|undefined;const pending:Promise<Awaited<ReturnType<typeof createRenewalLeaseFromForm>>>[]=[];
 try {
  const f=await renewalForm(dual);gate=await h.begin();const gp=await bounded(gate);
  // Hold the existing createLease idempotency advisory key; both real requests must reach it.
  await gate.query('SELECT pg_advisory_xact_lock(hashtext($1))',[`lease-key:${ORG_ID}:${f.opened.handoffId}`]);
  for(let i=0;i<2;i++){const p=createRenewalLeaseFromForm(h.session(),()=>f.form);void p.catch(()=>{});pending.push(p);}
  let observed=false;const until=Date.now()+2000;
  while(Date.now()<until) {
   const waiting=(await h.db.query('SELECT pid FROM pg_stat_activity WHERE $1::int=ANY(pg_blocking_pids(pid))',[gp])).rows;
   // Soft blockers may queue behind each other; pg_locks proves both wait on this advisory key.
   const queued=(await h.db.query("SELECT count(DISTINCT pid)::int n FROM pg_locks WHERE locktype='advisory' AND NOT granted AND (classid,objid,objsubid) IN (SELECT classid,objid,objsubid FROM pg_locks WHERE pid=$1 AND locktype='advisory' AND granted)",[gp])).rows[0].n;
   if(waiting.length>=1 && queued===2){observed=true;break;}
   await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.equal(observed,true,'both real save connections must wait before release');
  await gate.query('COMMIT');const results=await Promise.all(pending);
  assert.equal(results[0].leaseId,results[1].leaseId);assert.deepEqual(results.map(r=>r.reused).sort(),[false,true]);
  const totals=(await h.db.query(`SELECT
   (SELECT count(*)::int FROM leases WHERE previous_lease_id=$1) leases,
   (SELECT count(*)::int FROM app.lease_intent_staff_actions WHERE lease_id=$1 AND kind='renewal_drafted') facts,
   (SELECT count(*)::int FROM app.lease_renewal_receipts WHERE lease_id=$1 AND operation='create') receipts`,[f.lease])).rows[0];
  assert.deepEqual(totals,{leases:1,facts:1,receipts:1});
 }finally {
  if(gate){await gate.query('ROLLBACK');await Promise.allSettled(pending);await h.close(gate);}
  if(previousDemo===undefined)delete process.env.DEMO_MODE;else process.env.DEMO_MODE=previousDemo;
  if(previousOptions===undefined)delete process.env.PGOPTIONS;else process.env.PGOPTIONS=previousOptions;
 }
});
test('MGT-130 AC6 L2 successful create replays after two hours, conflicting payload and actor still refuse',async()=>{
 const {createRenewalLeaseFromForm}=await import('./lease-form');const previous=process.env.DEMO_MODE;process.env.DEMO_MODE='false';
 try {
  const f=await renewalForm(),saved=await createRenewalLeaseFromForm(h.session(),()=>f.form);
  await h.db.query("UPDATE app.b071_renewal_handoffs SET created_at=clock_timestamp()-interval '3 hours',expires_at=clock_timestamp()-interval '1 hour' WHERE id=$1",[f.opened.handoffId]);
  const retry=await createRenewalLeaseFromForm(h.session(),()=>f.form);assert.equal(retry.leaseId,saved.leaseId);assert.equal(retry.reused,true);
  await assert.rejects(createRenewalLeaseFromForm(h.session('manager'),()=>f.form));
  f.form.set('firstPeriodProrate','true');await assert.rejects(createRenewalLeaseFromForm(h.session(),()=>f.form));
  assert.equal((await h.db.query('SELECT count(*)::int n FROM leases WHERE previous_lease_id=$1',[f.lease])).rows[0].n,1);
  assert.equal((await h.db.query("SELECT count(*)::int n FROM app.lease_intent_staff_actions WHERE lease_id=$1 AND kind='renewal_drafted'",[f.lease])).rows[0].n,1);
 }finally{if(previous===undefined)delete process.env.DEMO_MODE;else process.env.DEMO_MODE=previous;}
});
test('MGT-130 AC2/7 L4 Asia/Taipei 00:01 uses property day for notice and company day for ownership',async()=>{
 const f=await ownerFixture(),noticeLease=await h.fixture('Asia/Taipei'),c=await h.begin();
 try {
  await c.query('RESET ROLE');await c.query("SET LOCAL TIME ZONE 'UTC'");
  // Freeze both clocks in the installed bodies within this transaction.
  // then ROLLBACK restores them. No production clock override or wall-clock-dependent skip.
  const day=(await c.query("SELECT ((clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date+1)::text d")).rows[0].d as string;
  for(const name of ['b071_read_renewal','b071_owner_renewal_context','b071_intent_core']) {
   const def=(await c.query("SELECT pg_get_functiondef(p.oid) body FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='app' AND p.proname=$1",[name])).rows[0].body as string;
   if(name!=='b071_owner_renewal_context') assert.ok(def.includes('clock_timestamp()'),'property clock');
   if(name!=='b071_read_renewal') assert.ok(def.includes('now() AT TIME ZONE o.timezone'),'company clock');
   const instant=`TIMESTAMPTZ '${day} 00:01:00+08'`;
   await c.query(def.replaceAll('clock_timestamp()',instant).replaceAll('now()',instant));
  }
  await c.query('UPDATE property_owners SET effective_from=$2::date,effective_to=$2::date WHERE id=$1',[f.binding.id,day]);
  await c.query('UPDATE leases SET moved_out_on=$2::date WHERE id=$1',[noticeLease,day]);
  await c.query('SET LOCAL ROLE service_role');
  const view=await h.call(c,'b071_read_renewal',[f.lease,null,null,false]);
  assert.ok((view.owners as {contactId:string}[]).some(o=>o.contactId===f.owner),'owner starts on Taipei today, still yesterday in UTC');
  const notice=await h.call(c,'b071_read_renewal',[noticeLease,null,null,false]);
  assert.equal((notice.notice as {planned_on:unknown}).planned_on,null,'legacy notice for Taipei today is no longer future');
  const own=await intentOn(c,f.lease,f.owner,view);assert.equal(own.status,'saved');
  const savedView=await h.call(c,'b071_read_renewal',[f.lease,null,null,false]);
  // On that company day a binding which ended yesterday is absent and unwritable.
  await c.query('RESET ROLE');await c.query('UPDATE property_owners SET effective_from=$2::date-2,effective_to=$2::date-1 WHERE id=$1',[f.binding.id,day]);await c.query('SET LOCAL ROLE service_role');
  const ended=await h.call(c,'b071_read_renewal',[f.lease,null,null,false]);
  assert.equal((ended.owners as {contactId:string}[]).some(o=>o.contactId===f.owner),false);
  // Send the existing revision so owner eligibility, rather than revision mismatch, rejects it.
  assert.equal((await intentOn(c,f.lease,f.owner,savedView)).status,'not_found');
 }finally{await h.close(c);}
});

for(const editorFirst of [true,false])test(`MGT-130 AC2 F1 updateProperty archive/property/binding order, editor first=${editorFirst}`,async()=>{
 const f=await ownerFixture(),view=await h.readRenewal(f.lease);
 const editor=await h.begin(),intent=await h.begin();let pending:Promise<unknown>|undefined;
 try {
  const ep=await bounded(editor),ip=await bounded(intent);await editor.query('RESET ROLE');
  const archive=()=>editor.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[`condola:record-archive:${ORG_ID.toLowerCase()}:property:${f.binding.property_id}`]);
  const property=()=>editor.query('UPDATE properties SET name=name WHERE org_id=$1 AND id=$2',[ORG_ID,f.binding.property_id]);
  const binding=()=>editor.query('UPDATE property_owners SET ownership_bp=ownership_bp WHERE org_id=$1 AND id=$2',[ORG_ID,f.binding.id]);
  if(editorFirst) {
   await archive();await property();pending=intentOn(intent,f.lease,f.owner,view);void pending.catch(()=>{});
   await waitForBlock(ip,ep);await binding();await editor.query('COMMIT');
   assert.equal((await pending as {status:string}).status,'saved');await intent.query('COMMIT');
  }else {
   assert.equal((await intentOn(intent,f.lease,f.owner,view)).status,'saved');
   pending=archive();void pending.catch(()=>{});await waitForBlock(ep,ip);
   await intent.query('COMMIT');await pending;await property();await binding();await editor.query('COMMIT');
  }
  assert.equal(await count(f.lease),1);
 }finally {
  await (editorFirst?editor:intent).query('ROLLBACK');await pending?.catch(()=>{});
  await h.close(editor);await h.close(intent);
 }
});

test('TEN-57 Design #223 L1 owner/staff-owner notice hides question and all notice details; own notice survives',async()=>{
 for(const source of ['staff','owner_app']) {
  const f=await ownerFixture();await h.record(f.lease,'renew');
  assert.equal((await h.record(f.lease,'decline','owner:'+f.owner,'2030-01-01')).status,'saved');
  // owner_app is a future producer: project the exact same giver using a transaction-local fixture.
  const c=await h.begin('tenant');try {
   if(source==='owner_app') {
    await c.query('RESET ROLE');await c.query('ALTER TABLE app.lease_move_out_notice_versions DISABLE TRIGGER b089_immutable');
    await c.query("UPDATE app.lease_move_out_notice_versions SET source='owner_app' WHERE org_id=$1 AND lease_id=$2",[ORG_ID,f.lease]);
    await c.query('ALTER TABLE app.lease_move_out_notice_versions ENABLE TRIGGER b089_immutable');await c.query('SET LOCAL ROLE service_role');
   }
   const view=await h.call(c,'b089_read',[f.lease,true,false],'tenant');
   assert.equal(view.notice,null);assert.equal(view.questionHidden,true);assert.equal(view.eligible,false);assert.equal(view.editable,false);
   assert.equal(view.withdrawable,false);assert.equal(JSON.stringify(view).includes('planned_on'),false);
   assert.equal(JSON.stringify(view).includes('2030-01-01'),false);assert.equal(JSON.stringify(view).includes(JSON.stringify(source)),false);
   const {asIntentView,intentFrame}=await import('../components/v3/tenant/intent-model');
   const mapped=asIntentView({...view,calendar:'gregorian',active:true})!;
   assert.equal(mapped.notice,null);assert.equal(intentFrame(mapped),'none');
  }finally{await h.close(c);}
 }
 const own=await h.fixture();await h.record(own,'decline','tenant','2030-01-01');
 const ownView=await tenant(own);assert.equal(ownView.questionHidden,false);
 assert.equal((ownView.notice as {planned_on:string}).planned_on,'2030-01-01');
});

for(const transition of ["status='cancelled'","esign_status='voided'"])test(`MGT-130 AC6 / TEN-57 AC8 #223 unsigned successor ${transition} closes fact and permits a second successor`,async()=>{
 const {createRenewalLeaseFromForm}=await import('./lease-form');
 const {openRenewalCreate}=await import('./b071-renewal');
 const previous=process.env.DEMO_MODE;process.env.DEMO_MODE='false';
 try {
  const f=await renewalForm(),first=await createRenewalLeaseFromForm(h.session(),()=>f.form);
  assert.equal((await tenant(f.lease)).staffActed,true);assert.equal((await tenant(f.lease)).editable,false);
  // Rollback proves closure and lifecycle mutation are one transaction.
  const c=await h.begin();try {
   await c.query('RESET ROLE');await c.query(`UPDATE leases SET ${transition} WHERE org_id=$1 AND id=$2`,[ORG_ID,first.leaseId]);
   assert.equal((await c.query('SELECT count(*)::int n FROM app.b071_renewal_fact_closures WHERE org_id=$1 AND source_record_id=$2',[ORG_ID,first.leaseId])).rows[0].n,1);
  }finally{await h.close(c);}
  assert.equal((await tenant(f.lease)).staffActed,true);
  await h.db.query(`UPDATE leases SET ${transition} WHERE org_id=$1 AND id=$2`,[ORG_ID,first.leaseId]);
  await h.db.query(`UPDATE leases SET ${transition} WHERE org_id=$1 AND id=$2`,[ORG_ID,first.leaseId]);
  const unlocked=await tenant(f.lease);assert.equal(unlocked.staffActed,false);assert.equal(unlocked.editable,true);
  const writer=await h.begin('tenant');try {
   assert.equal((await h.call(writer,'b089_write',[f.lease,randomUUID(),unlocked.revision,unlocked.fingerprint,'change','renew',null,false,true,false],'tenant')).status,'saved');
   await writer.query('COMMIT');
  }finally{await h.close(writer);}
  const view=await h.readRenewal(f.lease);assert.equal(view.mutable,true);assert.equal(view.ready,true);assert.equal(view.successorLeaseId,null);
  const opened=await openRenewalCreate(h.session(),()=>({leaseId:f.lease,termsRevision:Number(view.termsRevision),fingerprint:view.fingerprint}));
  const form=new FormData();form.set('renewalHandoffId',opened.handoffId);
  const second=await createRenewalLeaseFromForm(h.session(),()=>form);assert.notEqual(second.leaseId,first.leaseId);
  assert.equal((await tenant(f.lease)).staffActed,true);
  const totals=(await h.db.query(`SELECT
   (SELECT count(*)::int FROM leases WHERE previous_lease_id=$1) leases,
   (SELECT count(*)::int FROM app.lease_intent_staff_actions WHERE lease_id=$1 AND kind='renewal_drafted') facts,
   (SELECT count(*)::int FROM app.b071_renewal_fact_closures WHERE lease_id=$1) closed,
   (SELECT count(*)::int FROM app.b071_open_staff_actions WHERE lease_id=$1 AND kind='renewal_drafted') open`,[f.lease])).rows[0];
  assert.deepEqual(totals,{leases:2,facts:2,closed:1,open:1});
  assert.equal((await h.db.query('SELECT status FROM leases WHERE id=$1',[first.leaseId])).rows[0].status,'cancelled');
  await assert.rejects(h.db.query("UPDATE leases SET status='pending_signature' WHERE id=$1",[first.leaseId]),{code:'23514'});
  await assert.rejects(h.db.query('DELETE FROM app.b071_renewal_fact_closures WHERE source_record_id=$1',[first.leaseId]),{code:'42501'});
  for(const role of ['anon','authenticated','service_role'])assert.equal((await h.db.query("SELECT has_table_privilege($1,'app.b071_renewal_fact_closures','SELECT,INSERT,UPDATE,DELETE,TRUNCATE') ok",[role])).rows[0].ok,false);
 }finally{if(previous===undefined)delete process.env.DEMO_MODE;else process.env.DEMO_MODE=previous;}
});
test('MGT-130 AC6 / TEN-57 AC8 #223 signed successors never close even after a signing reset',async()=>{
 const {createRenewalLeaseFromForm}=await import('./lease-form');const previous=process.env.DEMO_MODE;process.env.DEMO_MODE='false';
 try {
  for(const evidence of ['signed_at','fully_signed']) {
   const f=await renewalForm(),saved=await createRenewalLeaseFromForm(h.session(),()=>f.form);
   if(evidence==='signed_at')await h.db.query("UPDATE leases SET signed_at=clock_timestamp(),esign_status='not_sent' WHERE id=$1",[saved.leaseId]);
   else await h.db.query("UPDATE leases SET esign_status='fully_signed' WHERE id=$1",[saved.leaseId]);
   await h.db.query("UPDATE leases SET status='cancelled',esign_status='voided' WHERE id=$1",[saved.leaseId]);
   assert.equal((await h.db.query('SELECT count(*)::int n FROM app.b071_renewal_fact_closures WHERE source_record_id=$1',[saved.leaseId])).rows[0].n,0);
   assert.equal((await tenant(f.lease)).staffActed,true);assert.equal((await tenant(f.lease)).editable,false);
   assert.equal((await h.readRenewal(f.lease)).mutable,false);
  }
 }finally{if(previous===undefined)delete process.env.DEMO_MODE;else process.env.DEMO_MODE=previous;}
});
