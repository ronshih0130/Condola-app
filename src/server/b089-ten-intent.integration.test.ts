import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { Client } from 'pg';
import { ORG_ID, ORG2_ID, USERS } from './ids';
import { resetAndSeed } from './seed';
import { cloneTestDatabase } from './test-database-clone';
import { disposableDbUrl } from './test-disposable-db';
import { COUNTS_SQL_FOR_TEST, LISTS_SQL_FOR_TEST } from './b3-rental-turns';
import { readTenantIntent, answerRenewal, changeAnswer, withdrawNotice, correctTenantIntent } from './b089-tenant-intent';
import type { Session } from './types';
import { recordMoveOutNotice } from './move-out-notice';
// TEN-57 AC1-8. No provider or outbound calls. Requires disposable, fully migrated DB.
disposableDbUrl(process.env.DATABASE_URL,process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
type Who = keyof typeof USERS;
type Result = {status: string; revision: number; fingerprint: string; today: string; endDate: string; [k:string]: unknown};
const sessions: Partial<Record<Who,string>> = {};
const connections = new Set<Client>();
async function connect() { const c=new Client({connectionString:process.env.DATABASE_URL}); await c.connect(); connections.add(c); return c; }
async function close(c: Client) { try { await c.query('ROLLBACK'); } finally { await c.end(); connections.delete(c); registered.delete(c); } }
async function begin(who: Who='tenant',org=ORG_ID) {
 const c=await connect(); await c.query('BEGIN');
 await c.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)",[USERS[who],org]);
 await c.query('SET LOCAL ROLE service_role'); return c;
}
// Test-only migration-owner fixture: registrations never survive COMMIT/ROLLBACK.
// Concurrent transactions may wait on registry keys as well as the lease lock.
const registered = new Set<Client>();
async function registerProducers(c: Client, kinds=['renewal_drafted','handover_scheduled']) {
 await c.query('RESET ROLE');
 for(const kind of kinds) await c.query('INSERT INTO app.b089_action_fact_producers(kind,registered_by_migration) VALUES($1,$2)',[kind,'test-only-rollback']);
 await c.query('SET LOCAL ROLE service_role');
 registered.add(c);
}
async function commit(c: Client) {
 if(registered.has(c)) {
  await c.query('RESET ROLE');
  await c.query("DELETE FROM app.b089_action_fact_producers WHERE registered_by_migration='test-only-rollback'");
  registered.delete(c);
 }
 await c.query('COMMIT');
}
async function call(c: Client, name: string, args: unknown[], who: Who='tenant', org=ORG_ID, producers=true): Promise<Result> {
 if(producers && !registered.has(c)) await registerProducers(c);
 const values=[org,org,'live',sessions[who],...args];
 return (await c.query(`SELECT app.${name}(${values.map((_,i)=>'$'+(i+1)).join(',')}) r`,values)).rows[0].r;
}
async function gateway(name: string,args: unknown[],who: Who='tenant',org=ORG_ID,producers=true) {
 const c=await begin(who,org);try { const r=await call(c,name,args,who,org,producers);await commit(c);return r; } finally { await close(c); }
}
const read=(lease:string,who:Who='tenant')=>gateway('b089_read',[lease,true,false],who);
const write=(lease:string,view:Result,choice:string|null='decline',date:string|null=view.today,op='answer',who:Who='tenant',request=randomUUID())=>
 gateway('b089_write',[lease,request,view.revision,view.fingerprint,op,choice,date,who==='admin',true,false],who);
async function fixture(offset=30,zone='Asia/Taipei') {
 const p=(await db.query("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'B089 synthetic','TW','TWD',$2) RETURNING id",[ORG_ID,zone])).rows[0].id;
 const u=(await db.query("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'A','whole_unit') RETURNING id",[ORG_ID,p])).rows[0].id;
 const l=(await db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
 VALUES($1,$2,$3,$3,'active','imported',(clock_timestamp() AT TIME ZONE $4)::date-30,(clock_timestamp() AT TIME ZONE $4)::date+$5::int,'TWD',10000) RETURNING id`,[ORG_ID,p,u,zone,offset])).rows[0].id as string;
 for(const [who,role] of [['tenant','primary'],['tenant2','co_tenant']] as const)
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) SELECT $1,$2,id,$4::lease_party_role FROM contacts WHERE org_id=$1 AND user_id=$3 AND is_tenant",[ORG_ID,l,USERS[who],role]);
 return l;
}
async function snapshot(lease:string) {
 return (await db.query(`SELECT jsonb_build_object('lease',to_jsonb(l),'rentStop',app.b124_lease_ended(l.status::text,l.terminated_on,l.moved_out_on,(clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date),
 'reminderEligible',l.moved_out_on IS NULL,'retention',public.id_document_delete_after(l.id,l.org_id,'2026-01-01'::timestamptz))::text bytes FROM leases l WHERE id=$1`,[lease])).rows[0].bytes;
}
async function effective(lease:string) { return (await db.query("SELECT * FROM app.read_effective_move_out_notice($1,$2,(clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date)",[ORG_ID,lease])).rows[0]; }
async function today(lease:string) {
 const day=(await read(lease)).today;
 const c=await begin('admin');
 try {
  await c.query('SET LOCAL ROLE authenticated');
  const rows=(await c.query(LISTS_SQL_FOR_TEST,[ORG_ID,day,'live',true,true,true,10000])).rows.filter(r=>r.lease_id===lease&&r.kind==='early_vacancy');
  const counts=(await c.query(COUNTS_SQL_FOR_TEST,[ORG_ID,day,'live',true,true,true])).rows;
  assert.ok(counts.every(r=>r.count>=0));return rows;
 } finally { await close(c); }
}
test.before(async()=>{
 clone=await cloneTestDatabase();db=await connect();
 // Spec-Change: R34-DESIGN-r1 §7: preserve this suite's PRE-R34 zero-producer
 // baseline in its disposable clone; post-R34 producer/writer is covered separately.
 // No production migration, assertion or application role gains a bypass.
 await db.query("DROP TRIGGER IF EXISTS r34_matching_fact ON app.lease_intent_staff_actions");
 // Spec-Change: B071 r2 §8 / #221: retain this PRE-producer fixture; real producer integrity is tested in b071-renewal-producer.integration.test.ts.
 await db.query("DROP TRIGGER IF EXISTS b071_matching_fact ON app.lease_intent_staff_actions");
 await db.query("DELETE FROM app.b089_action_fact_producers WHERE kind='renewal_drafted' AND registered_by_migration='20261128110000_b071_renewal_s1.sql'");
 await db.query("DELETE FROM app.b089_action_fact_producers WHERE kind='handover_scheduled' AND registered_by_migration='20261127190000_mgt131_handover_schedule.sql'");
 const old=process.env.DEMO_MODE,key=process.env.ID_DOC_ENCRYPTION_KEY;
 try {process.env.DEMO_MODE='true';process.env.ID_DOC_ENCRYPTION_KEY=randomBytes(32).toString('hex');await resetAndSeed();}
 finally {if(old===undefined)delete process.env.DEMO_MODE;else process.env.DEMO_MODE=old;if(key===undefined)delete process.env.ID_DOC_ENCRYPTION_KEY;else process.env.ID_DOC_ENCRYPTION_KEY=key;}
 for(const who of ['tenant','tenant2','admin','accountant','maintenance','owner'] as Who[]) {
  sessions[who]=randomUUID();await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')",[sessions[who],USERS[who],randomUUID()]);
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,now(),'2026-10-22','2026-10-22','portal')",[USERS[who]]);
 }
 await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"brand_v2\":true,\"brand_v3\":true,\"tenant_intent\":true,\"move_out_notice\":true}'::jsonb WHERE id=$1",[ORG_ID]);
 for(const key of ['tenant_intent','move_out_notice']) await db.query("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",[key,ORG_ID]);
});
test.afterEach(async()=>{assert.equal((await db.query('SELECT count(*)::int n FROM app.b089_action_fact_producers')).rows[0].n,0);});
test.after(async()=>{try {for(const c of [...connections])await close(c);}finally{await clone?.cleanup();}});

test('TEN-57 AC8 astra r1: all flags ON cannot admit reads or writes without activation',async()=>{
 const l=await fixture(),before=await snapshot(l);
 const activation=(await db.query('SELECT app.b089_activation() a')).rows[0].a;
 assert.equal(activation.ready,false);
 const deps={enabled:async()=>(await db.query('SELECT app.b089_enabled($1,true,true) e',[ORG_ID])).rows[0].e,
  transaction:async()=>{assert.fail('business transaction before readiness');}};
 const session={orgId:ORG_ID,kind:'tenant'} as Session;
 const input=()=>{assert.fail('input before readiness');};
 await assert.rejects(readTenantIntent(session,input,deps),/errors.notFound/);
 for(const fn of [answerRenewal,changeAnswer,withdrawNotice,correctTenantIntent])
  await assert.rejects(fn(session,input,deps),/errors.notFound/);

 assert.equal((await db.query('SELECT app.b089_enabled($1,true,true) enabled',[ORG_ID])).rows[0].enabled,false);
 assert.equal((await gateway('b089_read',[l,true,true],'tenant',ORG_ID,false)).status,'disabled');
 for (const [op,staff,who] of [
  ['answer',false,'tenant'],['change',false,'tenant'],['withdraw',false,'tenant'],['staff_change',true,'admin'],
 ] as const) {
  assert.equal((await gateway('b089_write',[l,randomUUID(),0,'invalid-input',''+op,'decline','not-a-date',staff,true,true],who,ORG_ID,false)).status,'disabled');
 }
 assert.equal(await snapshot(l),before);
 for(const table of ['lease_party_intents','lease_move_out_notices','lease_intent_receipts','lease_intent_audit'])
  assert.equal((await db.query('SELECT count(*)::int n FROM app.'+table+' WHERE lease_id=$1',[l])).rows[0].n,0);
});

test('TEN-57 AC1/2/4: terms untouched, 0/60/61 days, no fabricated proposal or read mutation',async()=>{
 for(const [offset,eligible] of [[0,true],[60,true],[61,false]] as const) {
  const l=await fixture(offset);const before=await snapshot(l);const v=await read(l);
  assert.equal(v.eligible,eligible);assert.equal(v.proposal,null);assert.equal(v.choice,null);assert.equal(await snapshot(l),before);
 }
 for(const status of ['pending_signature','ended','terminated']) {
  const l=await fixture();await db.query('UPDATE leases SET status=$2::lease_status WHERE id=$1',[l,status]);assert.equal((await read(l)).eligible,false);
 }
});
// Exercise the actual TypeScript ready-path enrichment in the same disposable
// transaction/producer fixture used by the S1 gateway cases above.
async function readPresented(lease:string,who:'tenant'|'tenant2'='tenant') {
 const c=await begin(who);const old=process.env.MOVE_OUT_NOTICE_ENABLED;
 try {
  await registerProducers(c);process.env.MOVE_OUT_NOTICE_ENABLED='true';
  const session:Session={orgId:ORG_ID,liveOrgId:ORG_ID,environment:'live',kind:'tenant',userId:USERS[who],
   sessionId:sessions[who]!,email:'',name:'',role:null,locale:'zh-TW',calendar:'gregorian',leaseId:lease};
  return await readTenantIntent(session,()=>lease,{
   enabled:async org=>(await c.query('SELECT app.b089_enabled($1,true,false) e',[org])).rows[0].e,
   transaction:async <T>(userId:string|null,fn:(client:Client)=>Promise<T>)=>{assert.equal(userId,USERS[who]);return fn(c);},
  });
 } finally {
  if(old===undefined)delete process.env.MOVE_OUT_NOTICE_ENABLED;else process.env.MOVE_OUT_NOTICE_ENABLED=old;
  await close(c);
 }
}
test('TEN-57 AC2/6 S2 ready presentation: primary answers and both tenants read the property-local date',async()=>{
 // Choose a zone where the local day differs from UTC at this time of day.
 const zone=new Date().getUTCHours()<11?'Etc/GMT+12':'Pacific/Kiritimati';
 const l=await fixture(30,zone);
 const initial=await readPresented(l);
 assert.equal(initial.status,'ready');assert.equal(initial.active,true);assert.equal(initial.calendar,'gregorian');
 assert.equal(initial.isAnswerer,false);assert.equal(initial.recordedOn,null);
 assert.equal((await write(l,await read(l),'renew',null)).status,'saved');
 const primary=await readPresented(l),co=await readPresented(l,'tenant2');
 assert.equal(primary.status,'ready');assert.equal(primary.choice,'renew');assert.equal(primary.isAnswerer,true);
 assert.equal(primary.active,true);assert.equal(primary.editable,true);assert.equal(primary.calendar,'gregorian');
 assert.equal(co.status,'ready');assert.equal(co.choice,'renew');assert.equal(co.isAnswerer,false);
 assert.equal(co.active,true);assert.equal(co.editable,false);assert.equal(co.calendar,'gregorian');
 assert.ok(typeof primary.recordedAt==='string');
 const instant=new Date(primary.recordedAt);
 const parts=new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(instant);
 const part=(type:string)=>parts.find(p=>p.type===type)?.value;
 const expected=`${part('year')}-${part('month')}-${part('day')}`;
 assert.notEqual(expected,instant.toISOString().slice(0,10));
 assert.equal(primary.recordedOn,expected);assert.equal(co.recordedOn,expected);
 // PLT-60-AC14f-3 and AC14f-5: the other tenant's whole answer holds neither the full name nor the contact id.
 assert.ok(typeof primary.answererName==='string' && typeof primary.answerer==='string');
 const letters=[...primary.answererName];
 assert.equal(co.answererName,letters.length>2?`${letters[0]}○${letters.at(-1)}`:`${letters[0]}○`);assert.notEqual(co.answererName,primary.answererName);
 assert.ok(!JSON.stringify(co).includes(primary.answererName) && !JSON.stringify(co).includes(primary.answerer));
});
test('TEN-57 AC1/6 S2 ready presentation: ROC lease keeps its persisted calendar',async()=>{
 const l=await fixture();await db.query("UPDATE leases SET date_calendar='roc' WHERE id=$1",[l]);
 assert.equal((await write(l,await read(l),'renew',null)).status,'saved');
 for(const who of ['tenant','tenant2'] as const) {
  const v=await readPresented(l,who);
  assert.equal(v.status,'ready');assert.equal(v.calendar,'roc');assert.equal(v.active,true);
  assert.equal(v.isAnswerer,who==='tenant');assert.match(String(v.recordedOn),/^\d{4}-\d{2}-\d{2}$/);
 }
});
test('TEN-57 AC3/7 r3.1: date bounds in property timezone; filing/withdrawal leaves lifecycle, rent, reminder and retention bytes identical',async()=>{
 const l=await fixture(30,'America/Los_Angeles'), v=await read(l), before=await snapshot(l);
 for(const d of ['', '2026-02-30','2000-01-01','2099-01-01']) {
  const r=await write(l,v,'decline',d);assert.equal(r.status,'invalid_date');assert.equal(r.message,`請選擇今天至 ${v.endDate} 之間的日期。`);
 }
 assert.equal((await write(l,v)).status,'saved');assert.equal(await snapshot(l),before);
 const next=await read(l);assert.equal((await write(l,next,'decline',v.endDate,'change')).status,'saved');assert.equal(await snapshot(l),before);
 assert.equal((await write(l,await read(l),null,null,'withdraw')).status,'saved');assert.equal(await snapshot(l),before);
});
test('TEN-57 AC5: replay creates no extra versions/audit; conflicting reuse refuses; rollback leaves no residue',async()=>{
 const l=await fixture(),v=await read(l),request=randomUUID();const a=await write(l,v,'renew',null,'answer','tenant',request);
 const b=await write(l,v,'renew',null,'answer','tenant',request);assert.equal(b.replayed,true);assert.equal(a.revision,b.revision);
 assert.equal((await write(l,v,'undecided',null,'answer','tenant',request)).status,'conflict');
 assert.equal((await db.query('SELECT count(*)::int n FROM app.lease_intent_audit WHERE lease_id=$1',[l])).rows[0].n,1);
 const l2=await fixture(),v2=await read(l2),c=await begin();
 try {assert.equal((await call(c,'b089_write',[l2,randomUUID(),0,v2.fingerprint,'answer','renew',null,false,true,false])).status,'saved');await c.query('ROLLBACK');}
 finally{await close(c);}
 assert.equal((await read(l2)).revision,0);
});
test('TEN-57 AC6: first answer wins on two connections with transactional producer fixtures',async()=>{
 const l=await fixture(),v=await read(l),a=await begin(),b=await begin('tenant2');
 try {
  const first=await call(a,'b089_write',[l,randomUUID(),0,v.fingerprint,'answer','renew',null,false,true,false]);
  assert.equal(first.status,'saved');
  const pending=call(b,'b089_write',[l,randomUUID(),0,v.fingerprint,'answer','undecided',null,false,true,false],'tenant2');
  await commit(a);const second=await pending;assert.ok(['conflict','answered'].includes(second.status));await commit(b);
 } finally {await close(a);await close(b);}
 assert.equal((await db.query('SELECT count(*)::int n FROM app.lease_party_intent_versions WHERE lease_id=$1',[l])).rows[0].n,1);
});
test('TEN-57 AC6/8: staff correction logs recorder while retaining original answerer edit and withdrawn reservation',async()=>{
 const l=await fixture();await write(l,await read(l));const original=await read(l);
 assert.equal((await write(l,original,'decline',original.endDate,'staff_change','admin')).status,'saved');
 const corrected=await read(l);assert.equal(corrected.answerer,original.answerer);assert.equal(corrected.editable,true);
 assert.equal((await db.query("SELECT persona FROM app.lease_intent_audit WHERE lease_id=$1 ORDER BY new_revision DESC LIMIT 1",[l])).rows[0].persona,'staff');
 await write(l,corrected,null,null,'withdraw');const withdrawn=await read(l);assert.equal(withdrawn.eligible,true);
 const other=await read(l,'tenant2');assert.equal(other.eligible,false);assert.equal((await write(l,other,'renew',null,'answer','tenant2')).status,'answered');
 assert.equal((await write(l,withdrawn,'undecided',null)).status,'saved');
});
test('TEN-57 AC8: registered producers without facts means not acted; saved Round34-shaped fact locks tenant',async()=>{
 const l=await fixture();await write(l,await read(l),'renew',null);const v=await read(l);
 assert.equal(v.staffActed,false);assert.equal((v.activation as {ready:boolean}).ready,true);
 await db.query("INSERT INTO app.lease_intent_staff_actions(org_id,lease_id,kind,source_record_id,actor_user_id,scheduled_on,scheduled_timezone) VALUES($1,$2,'handover_scheduled',$3,$4,(clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date+1,'Asia/Taipei')",[ORG_ID,l,randomUUID(),USERS.admin]);
 assert.equal((await db.query('SELECT scheduled_at FROM app.lease_intent_staff_actions WHERE lease_id=$1',[l])).rows[0].scheduled_at,null);
 assert.equal((await read(l)).staffActed,true);assert.equal((await read(l)).editable,false);assert.equal((await write(l,v,'undecided',null,'change')).status,'locked');
 assert.equal((await write(l,v,null,null,'withdraw')).status,'locked');
 assert.equal((await write(l,v,'undecided',null,'staff_change','admin')).status,'saved');
 await assert.rejects(db.query('DELETE FROM app.lease_intent_staff_actions WHERE lease_id=$1',[l]),/immutable/);
});
test('TEN-57 AC3/8: single effective reader and 今天 row; withdrawn tombstone suppresses declined and legacy dates',async()=>{
 const l=await fixture();await write(l,await read(l));assert.equal((await today(l)).length,1);
 await db.query("UPDATE leases SET renewal_status='declined' WHERE id=$1",[l]);
 await write(l,await read(l),null,null,'withdraw');assert.equal((await effective(l)).planned_on,null);assert.equal((await today(l)).length,0);
 const legacy=await fixture();await db.query("UPDATE leases SET moved_out_on=(clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date+3 WHERE id=$1",[legacy]);
 assert.equal((await effective(legacy)).source,'legacy_unknown');assert.equal((await today(legacy)).length,1);
 assert.equal((await write(legacy,await read(legacy))).status,'conflict');
});
test('TEN-57 AC6/8: B-002 writer uses authority then lease lock and refuses a managed notice with no expected revision',async()=>{
 const l=await fixture(),v=await read(l),a=await begin(),b=await connect();const old=process.env.MOVE_OUT_NOTICE_ENABLED;process.env.MOVE_OUT_NOTICE_ENABLED='true';
 try {
  const query=b.query.bind(b);
  b.query=(async (...args: Parameters<typeof b.query>)=>{
   if(args[0]==='COMMIT') {
    await query('RESET ROLE');
    await query("DELETE FROM app.b089_action_fact_producers WHERE registered_by_migration='test-only-rollback'");
   }
   const result=await query(...args);
   if(args[0]==='BEGIN') { await registerProducers(b); await query('RESET ROLE'); }
   return result;
  }) as typeof b.query;
  await call(a,'b089_write',[l,randomUUID(),0,v.fingerprint,'answer','decline',v.today,false,true,false]);
  const pending=recordMoveOutNotice(b,{orgId:ORG_ID,liveOrgId:ORG_ID,environment:'live',actorUserId:USERS.admin,leaseId:l,movedOutOn:v.endDate});
  await commit(a);assert.deepEqual(await pending,{ok:false,reason:'conflict'});
 } finally {if(old===undefined)delete process.env.MOVE_OUT_NOTICE_ENABLED;else process.env.MOVE_OUT_NOTICE_ENABLED=old;await close(a);await close(b);}
 assert.equal((await effective(l)).source,'tenant_app');
});
test('TEN-57 AC6: scope mismatch stays 42501 even OFF; disabled gate, expired session, wrong persona and cross-org denied',async()=>{
 const l=await fixture();assert.equal((await gateway('b089_read',[l,false,false])).status,'disabled');
 const c=await begin();try {await assert.rejects(call(c,'b089_read',[l,false,false],'tenant',ORG2_ID),{code:'42501'});}finally{await close(c);}
 for(const who of ['admin','accountant','maintenance'] as const) assert.equal((await read(l,who)).status,'not_found');
 assert.equal((await read(l,'owner')).status,'not_found');
 await db.query("UPDATE auth_sessions SET expires_at=now()-interval '1 second' WHERE id=$1",[sessions.tenant2]);
 try {await assert.rejects(read(l,'tenant2'),{code:'42501'});}finally{await db.query("UPDATE auth_sessions SET expires_at=now()+interval '2 hours' WHERE id=$1",[sessions.tenant2]);}
});

test('TEN-57 AC5/8: receipt replay survives subsequent staff action; current authorization and consent still required',async()=>{
 const l=await fixture(),v=await read(l),request=randomUUID();
 const saved=await write(l,v,'renew',null,'answer','tenant',request);
 await db.query("INSERT INTO app.lease_intent_staff_actions(org_id,lease_id,kind,source_record_id,actor_user_id) VALUES($1,$2,'renewal_drafted',$3,$4)",[ORG_ID,l,randomUUID(),USERS.admin]);
 const replay=await write(l,v,'renew',null,'answer','tenant',request);assert.equal(replay.replayed,true);assert.equal(replay.revision,saved.revision);
 await db.query("UPDATE auth_sessions SET revoked_at=now() WHERE id=$1",[sessions.tenant]);
 try {await assert.rejects(write(l,v,'renew',null,'answer','tenant',request),{code:'42501'});}finally{await db.query('UPDATE auth_sessions SET revoked_at=NULL WHERE id=$1',[sessions.tenant]);}
 const c=await begin();
 try {
  // Fresh actor with obsolete evidence: append-only consent is never removed.
  const actor=randomUUID(),session=randomUUID();
  await c.query('RESET ROLE');
  await c.query('INSERT INTO auth.users(id) VALUES($1)',[actor]);
  await c.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')",[session,actor,randomUUID()]);
  await c.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,now(),'2025-01-01','2025-01-01','portal')",[actor]);
  await c.query("SELECT set_config('request.jwt.claim.sub',$1,true)",[actor]);
  await c.query('SET LOCAL ROLE service_role');
  await c.query('SAVEPOINT obsolete_consent');
  await assert.rejects(c.query("SELECT app.b089_context($1,$1,'live',$2,false)",[ORG_ID,session]),{code:'42501'});
  await c.query('ROLLBACK TO SAVEPOINT obsolete_consent');
  await c.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,now(),'2026-10-22','2026-10-22','reconsent')",[actor]);
  assert.equal((await c.query("SELECT app.b089_context($1,$1,'live',$2,false) AS actor",[ORG_ID,session])).rows[0].actor,actor);
 }finally{await close(c);}
});

test('TEN-57 AC5: failed deferred commit cannot retain intent, notice, audit or receipt',async()=>{
 const l=await fixture(),v=await read(l),c=await begin();
 try {
  assert.equal((await call(c,'b089_write',[l,randomUUID(),0,v.fingerprint,'answer','decline',v.today,false,true,false])).status,'saved');
  await c.query('RESET ROLE');
  await c.query('UPDATE app.lease_party_intents SET current_revision=999 WHERE org_id=$1 AND lease_id=$2',[ORG_ID,l]);
  await assert.rejects(c.query('COMMIT'),{code:'23503'});
 }finally{await close(c);}
 for(const table of ['lease_party_intents','lease_party_intent_versions','lease_move_out_notices','lease_move_out_notice_versions','lease_intent_receipts','lease_intent_audit'])
  assert.equal((await db.query(`SELECT count(*)::int n FROM app.${table} WHERE org_id=$1 AND lease_id=$2`,[ORG_ID,l])).rows[0].n,0);
});

test('TEN-57 AC6/8: B-002 winning parent lock makes waiting tenant observe the legacy notice conflict',async()=>{
 const l=await fixture(),v=await read(l),staff=await connect(),tenant=await begin();
 try {
  await staff.query('BEGIN');await staff.query('SELECT id FROM leases WHERE org_id=$1 AND id=$2 FOR UPDATE',[ORG_ID,l]);
  const pending=call(tenant,'b089_write',[l,randomUUID(),0,v.fingerprint,'answer','decline',v.today,false,true,false]);
  await staff.query('UPDATE leases SET moved_out_on=$2::date WHERE id=$1',[l,v.endDate]);await staff.query('COMMIT');
  assert.equal((await pending).status,'conflict');await commit(tenant);
 }finally{await close(staff);await close(tenant);}
 assert.equal((await effective(l)).source,'legacy_unknown');
});

test('TEN-57 AC6: private RLS tables and service-only EXECUTE; no raw receipt/history exposure',async()=>{
 for(const table of ['b089_action_fact_producers','lease_party_intents','lease_party_intent_versions','lease_move_out_notices','lease_move_out_notice_versions','lease_intent_receipts','lease_intent_staff_actions','lease_intent_audit']) {
  const r=(await db.query("SELECT relrowsecurity,has_table_privilege('anon',oid,'SELECT,INSERT,UPDATE,DELETE') a,has_table_privilege('authenticated',oid,'SELECT,INSERT,UPDATE,DELETE') u,has_table_privilege('service_role',oid,'SELECT,INSERT,UPDATE,DELETE') s FROM pg_class WHERE oid=$1::regclass",['app.'+table])).rows[0];
  assert.deepEqual(r,{relrowsecurity:true,a:false,u:false,s:false});
 }
 const functions=(await db.query("SELECT proname,prosecdef,proconfig,has_function_privilege('anon',oid,'EXECUTE') a,has_function_privilege('authenticated',oid,'EXECUTE') u FROM pg_proc WHERE pronamespace='app'::regnamespace AND (proname LIKE 'b089_%' OR proname='read_effective_move_out_notice')")).rows;
 assert.ok(functions.length>=8);
 for(const f of functions) {assert.equal(f.a,false);assert.equal(f.u,f.proname==='b089_effective_move_out_notices');assert.equal(f.prosecdef,f.proname!=='b089_immutable');assert.ok(f.proconfig.includes('search_path=pg_catalog, pg_temp'));}
 const l=await fixture(),v=await read(l);await write(l,v,'renew',null);
 for(const who of ['accountant','maintenance','owner','tenant2'] as const)
  await assert.rejects(gateway('b089_write',[l,randomUUID(),1,v.fingerprint,'staff_change','renew',null,true,true,false],who),{code:'42501'});
});


test('TEN-57 AC6/7 r3.1: authenticated notice projection denies cross-org and tenant callers with no rows', async()=>{
 const l=await fixture(),v=await read(l);
 assert.equal((await write(l,v)).status,'saved');
 for(const who of ['admin','tenant'] as const) {
  const c=await begin(who);
  try {
   await c.query('SET LOCAL ROLE authenticated');
   const result=await c.query('SELECT * FROM app.b089_effective_move_out_notices($1,$2::date) WHERE lease_id=$3',[ORG_ID,v.today,l]);
   if(who==='admin') {
    assert.equal(result.rows.length,1);
    assert.equal(result.rows[0].managed,true);
   } else assert.deepEqual(result.rows,[]);
   assert.deepEqual((await c.query('SELECT * FROM app.b089_effective_move_out_notices($1,$2::date)',[ORG2_ID,v.today])).rows,[]);
  } finally { await close(c); }
 }
});

test('TEN-57 AC8: each single producer remains disabled; both are transactional',async()=>{
 for(const kind of ['renewal_drafted','handover_scheduled']) {
  const c=await begin();
  try {
   await registerProducers(c,[kind]);
   assert.equal((await c.query('SELECT app.b089_activation() a')).rows[0].a.ready,false);
   assert.equal((await c.query('SELECT app.b089_enabled($1,true,true) e',[ORG_ID])).rows[0].e,false);
   assert.equal((await call(c,'b089_read',[null,true,true])).status,'disabled');
   assert.equal((await call(c,'b089_write',[null,null,0,'bad','withdraw',null,null,false,true,true])).status,'disabled');
  } finally { await close(c); }
 }
 const c=await begin();
 try {
  await registerProducers(c);
  assert.equal((await c.query('SELECT app.b089_activation() a')).rows[0].a.ready,true);
  assert.equal((await c.query('SELECT app.b089_enabled($1,true,true) e',[ORG_ID])).rows[0].e,true);
  assert.equal((await c.query('SELECT app.b089_enabled($1,false,true) e',[ORG_ID])).rows[0].e,false);
 } finally { await close(c); }
 assert.equal((await db.query('SELECT count(*)::int n FROM app.b089_action_fact_producers')).rows[0].n,0);
});
test('TEN-57 AC8: renewal draft fact locks both tenant change and withdrawal',async()=>{
 const l=await fixture();assert.equal((await write(l,await read(l),'renew',null)).status,'saved');
 const v=await read(l);
 await db.query("INSERT INTO app.lease_intent_staff_actions(org_id,lease_id,kind,source_record_id,actor_user_id) VALUES($1,$2,'renewal_drafted',$3,$4)",[ORG_ID,l,randomUUID(),USERS.admin]);
 const locked=await read(l);assert.equal(locked.staffActed,true);assert.equal(locked.editable,false);
 assert.equal((await write(l,v,'undecided',null,'change')).status,'locked');
 assert.equal((await write(l,v,null,null,'withdraw')).status,'locked');
});
