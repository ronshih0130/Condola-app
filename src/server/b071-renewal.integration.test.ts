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
