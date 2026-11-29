import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { scheduleHarness, ORG_ID, USERS, type Who } from './r34-handover-schedule-fixtures';
let h: Awaited<ReturnType<typeof scheduleHarness>>;
test.before(async()=>{h=await scheduleHarness();});
test.after(async()=>{await h?.cleanup();});
async function count(table:string,lease:string) {return (await h.db.query(`SELECT count(*)::int n FROM app.${table} WHERE lease_id=$1`,[lease])).rows[0].n;}

test('MGT-131-AC9 date/time validation, DST gap/fold, optional time, 2000 code points',async()=>{
 const l=await h.fixture(),v=await h.read(l);
 for(const [date,time,key] of [['','', 'date_required'],['   ','','date_required'],['2026-02-30','','date_invalid'],['0000-01-01','','date_invalid'],['2026-1-01','','date_invalid'],['2026-12-01','24:00','date_invalid'],['2026-12-01','12:00:00','date_invalid'],['2026-03-08','02:30','date_invalid'],['2026-11-01','01:30','date_invalid']]) {
  const r=await h.save(l,v,date,time);assert.equal(r.status,'invalid');assert.equal(r.key,key);
 }
 assert.equal((await h.save(l,v,'2026-12-01',null,'😀'.repeat(2001))).key,'noteTooLong');
 assert.equal(await count('handover_schedule_revisions',l),0);
 for(const [date,time] of [['0001-01-01',null],['9999-12-31',null],['2024-02-29','00:00'],['2026-12-01','23:59']])
  assert.equal((await h.save(l,await h.read(l),date!,time,'😀'.repeat(2000))).status,'saved');
});
test('MGT-131-AC9 / TEN-57-AC8 first save and 修改 append exactly matching facts; history, replay and verified stale name',async()=>{
 const l=await h.fixture(),v=await h.read(l),request=randomUUID();
 const before=(await h.db.query('SELECT to_jsonb(l) l FROM leases l WHERE id=$1',[l])).rows[0].l;
 assert.equal((await h.save(l,v,'2026-12-01',null,'first','admin',request)).revision,1);
 const next=await h.read(l);assert.equal((next.current as {scheduled_time:null}).scheduled_time,null);
 assert.equal((await h.save(l,next,'2026-12-02','10:00','second','manager')).revision,2);
 const editor=(await h.db.query('SELECT display_name FROM profiles WHERE id=$1',[USERS.manager])).rows[0].display_name;
 const stale=await h.save(l,next);assert.equal(stale.status,'stale');assert.equal(stale.editorName,editor);
 assert.equal((await h.save(l,v,'2026-12-01',null,'first','admin',request)).replayed,true);
 assert.equal((await h.save(l,v,'2026-12-02',null,'first','admin',request)).status,'conflict');
 assert.equal((await h.read(l)).expectedRevision,2);
 assert.equal(((await h.read(l)).history as unknown[]).length,2);
 assert.equal(((await h.read(l,'admin',2)).history as unknown[]).length,1);
 assert.equal(await count('lease_intent_staff_actions',l),2);
 assert.equal((await h.db.query(`SELECT count(*)::int n FROM app.handover_schedule_revisions r JOIN app.lease_intent_staff_actions f ON f.org_id=r.org_id AND f.lease_id=r.lease_id AND f.source_record_id=r.id AND f.actor_user_id=r.actor_user_id AND f.scheduled_on=r.scheduled_on AND f.scheduled_time IS NOT DISTINCT FROM r.scheduled_time AND f.scheduled_timezone=r.scheduled_timezone WHERE r.lease_id=$1`,[l])).rows[0].n,2);
 assert.deepEqual((await h.db.query('SELECT to_jsonb(l) l FROM leases l WHERE id=$1',[l])).rows[0].l,before);
 assert.equal((await h.db.query("SELECT count(*)::int n FROM audit_log WHERE event_type='handover_schedule_saved' AND new_row->>'leaseId'=$1",[l])).rows[0].n,2);
});
test('MGT-131-AC9 lease states and native role matrix, authenticated private reads',async()=>{
 for(const state of ['active','ended','terminated','draft','pending_signature','cancelled']) {
  const l=await h.fixture(),v=await h.read(l);await h.db.query('UPDATE leases SET status=$2::lease_status WHERE id=$1',[l,state]);
  const allowed=['active','ended','terminated'].includes(state),read=await h.read(l);
  assert.equal(read.status,allowed?'ready':'not_found');
  assert.equal((await h.save(l,allowed?read:v)).status,allowed?'saved':'not_found');
 }
 const l=await h.fixture(),v=await h.read(l);
 for(const who of ['admin','manager','accountant'] as Who[]) assert.equal((await h.read(l,who)).status,'ready');
 assert.equal((await h.read(l,'accountant')).canWrite,false);
 for(const who of ['accountant','maintenance','tenant','tenant2','owner','coastAdmin'] as Who[])
  await assert.rejects(h.save(l,v,'2026-12-01',null,'',who),{code:'42501'});
 for(const who of ['maintenance','tenant','tenant2','owner','coastAdmin'] as Who[]) await assert.rejects(h.read(l,who),{code:'42501'});
 for(const role of ['anon','authenticated','service_role']) {
  assert.equal((await h.db.query("SELECT has_table_privilege($1,'app.handover_schedule_revisions','SELECT') ok",[role])).rows[0].ok,false);
  assert.equal((await h.db.query("SELECT has_table_privilege($1,'app.handover_schedule_revisions','INSERT') ok",[role])).rows[0].ok,false);
 }
});
test('MGT-131-AC9 two-connection first-save and edit races have exactly one winner',async()=>{
 const l=await h.fixture();
 for(let round=0;round<2;round++) {
  const v=await h.read(l),a=await h.begin(),b=await h.begin('manager');
  try {
   assert.equal((await h.call(a,'r34_save_handover_schedule',h.args(l,v,`2026-12-0${round+1}`))).status,'saved');
   const waiting=h.call(b,'r34_save_handover_schedule',h.args(l,v,`2026-12-0${round+1}`),'manager');
   await a.query('COMMIT');assert.equal((await waiting).status,'stale');await b.query('COMMIT');
   assert.equal(await count('handover_schedule_revisions',l),round+1);assert.equal(await count('lease_intent_staff_actions',l),round+1);
  } finally {await h.close(a);await h.close(b);}
 }
});
test('MGT-131-AC9 two-connection duplicate key replays; cross-lease same key conflicts',async()=>{
 const l=await h.fixture(),other=await h.fixture(),v=await h.read(l),ov=await h.read(other),request=randomUUID();
 const a=await h.begin(),b=await h.begin();
 try {
  assert.equal((await h.call(a,'r34_save_handover_schedule',h.args(l,v,'2026-12-01',null,'',request))).status,'saved');
  const pending=h.call(b,'r34_save_handover_schedule',h.args(other,ov,'2026-12-01',null,'',request));
  await a.query('COMMIT');assert.equal((await pending).status,'conflict');await b.query('COMMIT');
  assert.equal((await h.save(l,v,'2026-12-01',null,'','admin',request)).replayed,true);
  assert.equal(await count('handover_schedule_revisions',other),0);
 }finally{await h.close(a);await h.close(b);}
});
test('MGT-131-AC9 flag OFF before invalid values; scope mismatch remains 42501',async()=>{
 const c=await h.begin();try {
  await c.query('RESET ROLE');await c.query("UPDATE platform_settings SET value='{\"enabled\":false,\"allowed_org_ids\":[]}' WHERE key='handover_schedule'");await c.query('SET LOCAL ROLE service_role');
  assert.equal((await h.call(c,'r34_save_handover_schedule',[null,null,-1,null,-1,-1,'bad','bad','x'.repeat(2001),false])).status,'disabled');
  await c.query("SELECT set_config('app.active_org_id','wrong',true)");
  await assert.rejects(h.call(c,'r34_save_handover_schedule',[null,null,-1,null,-1,-1,'bad','bad','',false]),{code:'42501'});
 }finally{await h.close(c);}
});
test('MGT-131-AC9 property zone/context changes invalidate first save',async()=>{
 const l=await h.fixture(),v=await h.read(l);
 await h.db.query("UPDATE properties SET timezone='Asia/Taipei' WHERE id=(SELECT property_id FROM leases WHERE id=$1)",[l]);
 assert.equal((await h.save(l,v)).status,'stale');
 assert.equal((await h.save(l,await h.read(l),'2026-11-01','01:30')).status,'saved');
 assert.equal(((await h.read(l)).current as {scheduled_timezone:string}).scheduled_timezone,'Asia/Taipei');
});
test('MGT-131-AC9 immutable history and rollback of revision/fact/audit/receipt',async()=>{
 const l=await h.fixture(),v=await h.read(l),c=await h.begin();
 try {assert.equal((await h.call(c,'r34_save_handover_schedule',h.args(l,v))).status,'saved');await c.query('ROLLBACK');}finally{await h.close(c);}
 for(const t of ['handover_schedule_revisions','lease_intent_staff_actions','handover_schedule_receipts']) assert.equal(await count(t,l),0);
 await h.save(l,v);
 for(const table of ['handover_schedule_revisions','handover_schedule_receipts']) for(const op of [`UPDATE app.${table} SET lease_id=lease_id WHERE lease_id=$1`,`DELETE FROM app.${table} WHERE lease_id=$1`,`TRUNCATE app.${table} CASCADE`]) {
  await h.db.query('BEGIN');try{await assert.rejects(h.db.query(op,op.includes('$1')?[l]:[]),{code:'42501'});}finally{await h.db.query('ROLLBACK');}
 }
});
test('TEN-57-AC8 / MGT-131-AC9 producer registration and actual save lock change/withdraw only when B-089 otherwise ready',async()=>{
 // Spec-Change: B071 r2 §4.4 installs the second real producer.
 assert.deepEqual((await h.db.query('SELECT app.b089_activation() a')).rows[0].a,{ready:true,missing:[]});
 assert.equal((await h.db.query("SELECT registered_by_migration FROM app.b089_action_fact_producers WHERE kind='handover_scheduled'")).rows[0].registered_by_migration,'20261127190000_mgt131_handover_schedule.sql');
 for(const time of [null,'10:00']) {
  const l=await h.fixture(),c=await h.begin('tenant');
  try {
   // Exercise the one-producer case transactionally without changing the installed registry.
   await c.query('RESET ROLE');await c.query("DELETE FROM app.b089_action_fact_producers WHERE kind='renewal_drafted'");await c.query('SET LOCAL ROLE service_role');
   assert.equal((await h.call(c,'b089_read',[l,true,false],'tenant')).status,'disabled');
   await c.query('RESET ROLE');await c.query("INSERT INTO app.b089_action_fact_producers(kind,registered_by_migration) VALUES('renewal_drafted','test-only-rollback')");await c.query('SET LOCAL ROLE service_role');
   const v=await h.call(c,'b089_read',[l,true,false],'tenant');
   assert.equal((await h.call(c,'b089_write',[l,randomUUID(),v.revision,v.fingerprint,'answer','decline',v.today,false,true,false],'tenant')).status,'saved');
   await c.query("SELECT set_config('request.jwt.claim.sub',$1,true)",[USERS.admin]);await c.query('SET LOCAL ROLE authenticated');
   const staff=await h.call(c,'r34_read_handover_schedule',[l,null,false]);await c.query('SET LOCAL ROLE service_role');
   assert.equal((await h.call(c,'r34_save_handover_schedule',h.args(l,staff,'2026-12-01',time))).status,'saved');
   await c.query("SELECT set_config('request.jwt.claim.sub',$1,true)",[USERS.tenant]);
   const next=await h.call(c,'b089_read',[l,true,false],'tenant');
   for(const op of ['change','withdraw']) assert.equal((await h.call(c,'b089_write',[l,randomUUID(),next.revision,next.fingerprint,op,op==='change'?'decline':null,op==='change'?v.today:null,false,true,false],'tenant')).status,'locked');
  }finally{await h.close(c);}
  assert.equal(await count('handover_schedule_revisions',l),0);
 }
});

test('MGT-131-AC9 no sends: schedule never appends notifications, events, recipients or repair outbox',async()=>{
 const tables=['public.notifications','app.b028_notification_events','app.b028_notification_event_recipients','app.b013_repair_event_outbox','app.b028_center_events','app.b028_delivery_attempts'];
 const snapshot=async()=>Promise.all(tables.map(async t=>(await h.db.query(`SELECT count(*)::int n FROM ${t}`)).rows[0].n));
 const l=await h.fixture(),before=await snapshot();
 await h.save(l,await h.read(l));await h.save(l,await h.read(l),'2026-12-02','10:00');
 assert.deepEqual(await snapshot(),before);
});

test('MGT-131-AC9 revoked/expired session and inactive membership refuse writes',async()=>{
 const l=await h.fixture(),v=await h.read(l);
 for(const mutation of [
  {sql:'UPDATE auth_sessions SET revoked_at=now() WHERE id=$1',id:h.sessions.admin},
  {sql:"UPDATE auth_sessions SET expires_at=now()-interval '1 second' WHERE id=$1",id:h.sessions.admin},
  {sql:"UPDATE org_members SET status='suspended' WHERE user_id=$1",id:USERS.admin},
 ]) {
  const c=await h.begin();try{
   await c.query('RESET ROLE');await c.query(mutation.sql,[mutation.id]);await c.query('SET LOCAL ROLE service_role');
   await assert.rejects(h.call(c,'r34_save_handover_schedule',h.args(l,v)),{code:'42501'});
  }finally{await h.close(c);}
 }
 assert.equal(await count('handover_schedule_revisions',l),0);
});
test('MGT-131-AC9 audit failure rolls back schedule and AC8 fact; exact source mismatch fails at constraint check',async()=>{
 const l=await h.fixture(),v=await h.read(l),c=await h.begin();
 try {
  await c.query('RESET ROLE');
  await c.query("CREATE FUNCTION pg_temp.r34_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.event_type='handover_schedule_saved' THEN RAISE EXCEPTION 'r34 injected audit failure'; END IF; RETURN NEW; END $$");
  await c.query('CREATE TRIGGER r34_test_fail BEFORE INSERT ON public.audit_log FOR EACH ROW EXECUTE FUNCTION pg_temp.r34_fail_audit()');
  await c.query('SET LOCAL ROLE service_role');
  await assert.rejects(h.call(c,'r34_save_handover_schedule',h.args(l,v)),/r34 injected audit failure/);
 }finally{await h.close(c);}
 for(const table of ['handover_schedule_revisions','lease_intent_staff_actions','handover_schedule_receipts']) assert.equal(await count(table,l),0);
 await h.db.query('BEGIN');try {
  await h.db.query("INSERT INTO app.lease_intent_staff_actions(org_id,lease_id,kind,source_record_id,actor_user_id,scheduled_on,scheduled_timezone) VALUES($1,$2,'handover_scheduled',$3,$4,'2026-12-01','Asia/Taipei')",[ORG_ID,l,randomUUID(),USERS.admin]);
  await assert.rejects(h.db.query('SET CONSTRAINTS ALL IMMEDIATE'),{code:'23514'});
 }finally{await h.db.query('ROLLBACK');}
});

test('MGT-131-AC9 review r1 stale reasons never misattribute tenant/context or own-tab edits',async()=>{
 for(const first of [true,false]) {
  const l=await h.fixture();
  if(!first) await h.save(l,await h.read(l),'2026-12-01',null,'B schedule','manager');
  const v=await h.read(l);
  // Simulate stale optimistic tokens independently; no invented tenant transition around AC8 lock.
  for(const token of ['intentRevision','noticeRevision'] as const) {
   const r=await h.save(l,{...v,[token]:v[token]+1});
   assert.deepEqual(r,{status:'stale',reason:'tenant'});
  }
  assert.deepEqual(await h.save(l,{...v,contextFingerprint:'old context'}),{status:'stale',reason:'context'});
 }
 const l=await h.fixture(),v=await h.read(l);
 await h.save(l,v);
 assert.deepEqual(await h.save(l,v),{status:'stale',reason:'schedule'});
 const next=await h.read(l);await h.save(l,next,'2026-12-02',null,'B','manager');
 const named=await h.save(l,next);assert.equal(named.reason,'schedule');assert.equal(typeof named.editorName,'string');
 for(const mutation of ["UPDATE org_members SET status='suspended' WHERE org_id=$1 AND user_id=$2",'DELETE FROM org_members WHERE org_id=$1 AND user_id=$2']) {
  const c=await h.begin();try {
   await c.query('RESET ROLE');await c.query(mutation,[ORG_ID,USERS.manager]);await c.query('SET LOCAL ROLE service_role');
   assert.deepEqual(await h.call(c,'r34_save_handover_schedule',h.args(l,next)),{status:'stale',reason:'schedule'});
  }finally{await h.close(c);}
 }
});
test('MGT-131-AC9 review r1 normalized identical values return unchanged state without revision/fact/audit',async()=>{
 for(const time of [null,'10:00']) {
  const l=await h.fixture(),boundary='\t\n\u0085\u00a0\u1680\u2003\u2028\u2029\u202f\u205f\u3000\ufeff';
  const note='😀'.repeat(2000);
  assert.equal((await h.save(l,await h.read(l),'2026-12-01',time,boundary+note+boundary)).status,'saved');
  const v=await h.read(l),request=randomUUID();
  const r=await h.save(l,v,'2026-12-01',time,boundary+note+boundary,'admin',request);
  assert.equal(r.status,'unchanged');assert.equal(r.revision,1);assert.deepEqual(r.current,v.current);
  assert.equal((r.current as {note:string}).note,note);
  assert.equal(await count('handover_schedule_revisions',l),1);assert.equal(await count('lease_intent_staff_actions',l),1);
  assert.equal((await h.db.query("SELECT count(*)::int n FROM audit_log WHERE event_type='handover_schedule_saved' AND new_row->>'leaseId'=$1",[l])).rows[0].n,1);
  assert.equal((await h.save(l,v,'2026-12-01',time,note,'admin',request)).replayed,true);
  assert.equal((await h.save(l,v,'2026-12-02',time,note,'admin',request)).status,'conflict');
 }
});

test('MGT-131-AC9 review r1 tenant answer advances after B schedule / before first save: no B name',async()=>{
 for(const scheduled of [false,true]) {
  const l=await h.fixture();
  await h.db.query('BEGIN');try {
   await h.db.query(`INSERT INTO app.lease_party_intents(org_id,lease_id,answerer_user_id,answerer_contact_id,current_revision)
    SELECT $1,$2,$3,id,1 FROM contacts WHERE org_id=$1 AND user_id=$3 AND is_tenant`,[ORG_ID,l,USERS.tenant]);
   await h.db.query(`INSERT INTO app.lease_party_intent_versions(org_id,lease_id,revision,choice,operation,source,recorder_user_id,stated_on)
    VALUES($1,$2,1,'undecided','answer','tenant_app',$3,current_date)`,[ORG_ID,l,USERS.tenant]);
   await h.db.query('COMMIT');
  }catch(error){await h.db.query('ROLLBACK');throw error;}
  if(scheduled) await h.save(l,await h.read(l),'2026-12-01',null,'B schedule','manager');
  const v=await h.read(l);
  // Defensive fixture for changed upstream history; B089 normally locks tenant writes after a fact.
  // Do not weaken that writer's lock merely to exercise the stale response.
  await h.db.query('BEGIN');try {
   await h.db.query(`INSERT INTO app.lease_party_intent_versions(org_id,lease_id,revision,choice,operation,source,recorder_user_id,stated_on,predecessor)
    VALUES($1,$2,2,'renew','change','tenant_app',$3,current_date,1)`,[ORG_ID,l,USERS.tenant]);
   await h.db.query('UPDATE app.lease_party_intents SET current_revision=2 WHERE org_id=$1 AND lease_id=$2',[ORG_ID,l]);
   await h.db.query('COMMIT');
  }catch(error){await h.db.query('ROLLBACK');throw error;}
  assert.deepEqual(await h.save(l,v),{status:'stale',reason:'tenant'});
  assert.equal(await count('handover_schedule_revisions',l),scheduled?1:0);
 }
});
