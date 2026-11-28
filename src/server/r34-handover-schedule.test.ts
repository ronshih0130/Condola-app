import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { readHandoverSchedule, saveHandoverSchedule, handoverScheduleStaleMessage, HANDOVER_SCHEDULE_COPY } from './r34-handover-schedule';
import type { Session } from './types';
const s = { orgId:'10000000-0000-4000-8000-000000000001',liveOrgId:'10000000-0000-4000-8000-000000000001',userId:'20000000-0000-4000-8000-000000000001',sessionId:'30000000-0000-4000-8000-000000000001',environment:'live',kind:'staff',role:'admin' } as Session;
const sql = readFileSync('supabase/migrations/20261127190000_mgt131_handover_schedule.sql','utf8');
test('MGT-131-AC9 flag OFF / lookup failure refuses every lazy input and business transaction',async()=>{
 for(const admission of [async()=>false,async()=>{throw new Error('lookup');}]) {
  const deps={admission,readTransaction:async()=>assert.fail('read'),writeTransaction:async()=>assert.fail('write')};
  for(const fn of [readHandoverSchedule,saveHandoverSchedule]) await assert.rejects(fn(s,()=>assert.fail('input'),deps),/errors.notFound/);
 }
});
test('MGT-131-AC9 scope mismatch remains forbidden even OFF; native roles cannot be elevated',async()=>{
 await assert.rejects(saveHandoverSchedule({...s,liveOrgId:'other'},()=>assert.fail('input'),{admission:async()=>assert.fail('flag')}),/errors.forbidden/);
 for(const role of ['accountant','maintenance',null] as const) await assert.rejects(saveHandoverSchedule({...s,role},()=>assert.fail('input'),{admission:async()=>true}),/errors.forbidden/);
 for(const kind of ['tenant','owner'] as const) await assert.rejects(readHandoverSchedule({...s,kind},()=>assert.fail('input'),{admission:async()=>true}),/errors.forbidden/);
});
test('MGT-131-AC9 2000 Unicode code points; approved noteTooLong and conflict copy',async()=>{
 const input={leaseId:s.orgId,requestId:s.sessionId,expectedRevision:0,intentRevision:0,noticeRevision:0,contextFingerprint:'fp',date:'2026-01-01',note:'😀'.repeat(2001)};
 assert.deepEqual(await saveHandoverSchedule(s,()=>input,{admission:async()=>true,writeTransaction:async()=>assert.fail('write')}),{status:'invalid',key:'noteTooLong'});
 assert.equal(HANDOVER_SCHEDULE_COPY.noteTooLong,'備註最多 2000 字。');
 assert.equal(HANDOVER_SCHEDULE_COPY.stale,'{名字}剛才修改了點交時間。請先查看最新內容，你尚未儲存的修改會保留。');
 let queries=0;
 const writeTransaction = (async (_u: unknown, fn: (c: unknown)=>Promise<unknown>)=>fn({query:async()=>{queries++;return {rows:[{r:{status:'saved',revision:1}}]};}})) as unknown as NonNullable<Parameters<typeof saveHandoverSchedule>[2]>['writeTransaction'];
 assert.equal((await saveHandoverSchedule(s,()=>({...input,note:'😀'.repeat(2000)}),{admission:async()=>true,writeTransaction})).status,'saved');
 assert.equal(queries,4);
});
test('MGT-131-AC9 / TEN-57-AC8 migration has private history, keyed facts, OFF seed, no sends or lifecycle mutation',()=>{
 assert.match(sql,/VALUES\('handover_schedule','\{"enabled":false,"allowed_org_ids":\[\]\}'\)/);
 assert.match(sql,/VALUES\('handover_scheduled','20261127190000_mgt131_handover_schedule.sql'\)/);
 assert.doesNotMatch(sql,/VALUES\('renewal_drafted'/);
 assert.doesNotMatch(sql,/INSERT INTO[^;]*(notification|outbox|queue)|UPDATE\s+(public\.)?leases\s+SET/i);
 assert.match(sql,/f.source_record_id=source_id/);
 assert.match(sql,/SECURITY DEFINER SET search_path=pg_catalog,pg_temp/);
 assert.match(sql,/app.r34_read_handover_schedule[^;]+TO authenticated/);
 assert.match(sql,/app.r34_save_handover_schedule[^;]+TO service_role/);
});

test('MGT-131-AC9 review r1 trims every Unicode whitespace before code-point validation',async()=>{
 const boundary='\t\n\r\v\f \u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
 const note='😀'.repeat(1997)+'a\tb';
 let savedNote:unknown;
 const writeTransaction=(async (_u:unknown,fn:(c:unknown)=>Promise<unknown>)=>fn({query:async(q:string,params:unknown[])=>{
  if(q.includes('r34_save_handover_schedule')) savedNote=params[12];
  return {rows:[{r:{status:'unchanged',revision:1}}]};
 }})) as unknown as NonNullable<Parameters<typeof saveHandoverSchedule>[2]>['writeTransaction'];
 const r=await saveHandoverSchedule(s,()=>({leaseId:s.orgId,requestId:s.sessionId,expectedRevision:1,intentRevision:0,noticeRevision:0,contextFingerprint:'fp',date:'2026-12-01',note:boundary+note+boundary}),{admission:async()=>true,writeTransaction});
 assert.equal(r.status,'unchanged');assert.equal(savedNote,note);
});

test('MGT-131-AC9 review r1 SQL separates stale causes and guards unchanged before append',()=>{
 assert.match(sql,/status','stale','reason','tenant'/);
 assert.match(sql,/status','stale','reason','context'/);
 assert.match(sql,/old.actor_user_id<>a/);
 assert.match(sql,/m.org_id=p_org AND m.user_id=old.actor_user_id AND m.status='active'/);
 assert.ok(sql.indexOf("'status','unchanged'")<sql.indexOf('INSERT INTO app.handover_schedule_revisions'));
});

 test('MGT-131-AC9 review r1 single stale display mapping',()=>{
  for(const reason of ['tenant','context','schedule'] as const) {
   assert.equal(handoverScheduleStaleMessage({reason}),HANDOVER_SCHEDULE_COPY.staleGeneric);
   if(reason!=='schedule') assert.equal(handoverScheduleStaleMessage({reason,editorName:'B'}),HANDOVER_SCHEDULE_COPY.staleGeneric);
  }
  assert.equal(handoverScheduleStaleMessage({reason:'schedule',editorName:'B'}),HANDOVER_SCHEDULE_COPY.stale.replace('{名字}','B'));
 });
