import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { answerRenewal, fileMoveOut, changeAnswer, withdrawNotice, correctTenantIntent, readTenantIntent } from './b089-tenant-intent';
import type { Session } from './types';
const s = { orgId:'00000000-0000-4000-8000-000000000001',kind:'tenant' } as Session;
test('TEN-57 AC2/5/6 flag OFF or lookup failure: every gateway refuses before input or business transaction',async()=>{
 for(const enabled of [async()=>false,async()=>{throw new Error('flag lookup');}]) {
  const deps={enabled,transaction:async()=>{assert.fail('business transaction');}};
  const input=()=>{assert.fail('input inspected while OFF');};
  for(const fn of [answerRenewal,fileMoveOut,changeAnswer,withdrawNotice,correctTenantIntent])
   await assert.rejects(fn(s,input,deps),/errors.notFound/);
  await assert.rejects(readTenantIntent(s,input,deps),/errors.notFound/);
 }
});
test('TEN-57 AC3/7/8 r3.1 migration never writes lease lifecycle; activation remains blocked',()=>{
 const sql=readFileSync('supabase/migrations/20261127130000_b089_tenant_intent.sql','utf8');
 assert.doesNotMatch(sql,/UPDATE\s+(?:public\.)?leases\s+SET/i);
 assert.doesNotMatch(sql,/INSERT INTO app\.b089_action_fact_producers/i);
 assert.match(sql,/CREATE TABLE app\.b089_action_fact_producers/);
 assert.match(sql,/p_expected IS DISTINCT FROM coalesce\(h.current_revision,0\)/);
 assert.match(sql,/h.answerer_user_id<>a/);
 assert.match(sql,/planned<d OR planned>l.end_date/);
 assert.match(sql,/AT TIME ZONE z/);
 assert.match(sql,/FOREIGN KEY\(org_id,lease_id,current_revision\)/);
 assert.doesNotMatch(sql,/CREATE CONSTRAINT TRIGGER/);
});
test('TEN-57 AC1/4 no fabricated proposed terms, signature or renewal status write',()=>{
 const sql=readFileSync('supabase/migrations/20261127130000_b089_tenant_intent.sql','utf8');
 assert.match(sql,/'proposal',NULL/);
 assert.doesNotMatch(sql,/SET\s+(?:renewal_status|esign_status|status)\s*=/i);
});
test('TEN-57 AC8 / MGT-131 AC9: date-only scheduling is a fact, never invented midnight',()=>{
 const sql=readFileSync('supabase/migrations/20261127130000_b089_tenant_intent.sql','utf8');
 assert.match(sql,/scheduled_on date, scheduled_time time, scheduled_timezone text/);
 assert.match(sql,/scheduled_at timestamptz GENERATED ALWAYS AS/);
 assert.doesNotMatch(sql,/scheduled_time time NOT NULL|scheduled_at IS NOT NULL/);
});

test('TEN-57 AC8 astra r1: shared admission requires activation; legacy guard uses current active tenant revision',()=>{
 const sql=readFileSync('supabase/migrations/20261127130000_b089_tenant_intent.sql','utf8');
 const enabled=sql.slice(sql.indexOf('CREATE FUNCTION app.b089_enabled'),sql.indexOf('-- Single effective reader'));
 assert.match(enabled,/app\.b089_activation\(\)->'ready'\)='true'::jsonb/);
 const guard=sql.slice(sql.indexOf('CREATE FUNCTION app.b089_legacy_notice_unmanaged'));
 assert.match(guard,/v.revision=h.current_revision/);
 assert.match(guard,/v.status='active'/);
 assert.match(guard,/v.source='tenant_app'/);
});

test('TEN-57 AC8: producer contract is private, unseeded and checked dynamically',()=>{
 const sql=readFileSync('supabase/migrations/20261127130000_b089_tenant_intent.sql','utf8');
 assert.match(sql,/ALTER TABLE app\.b089_action_fact_producers ENABLE ROW LEVEL SECURITY/);
 assert.match(sql,/REVOKE ALL ON app\.b089_action_fact_producers FROM PUBLIC,anon,authenticated,service_role/);
 const activation=sql.slice(sql.indexOf('CREATE FUNCTION app.b089_activation'),sql.indexOf('CREATE FUNCTION app.b089_enabled'));
 assert.match(activation,/STABLE SECURITY DEFINER/);
 assert.match(activation,/NOT EXISTS/);
 assert.match(activation,/'renewal_drafted'/);
 assert.match(activation,/'handover_scheduled'/);
 assert.match(activation,/app\.b089_action_fact_producers/);
 assert.doesNotMatch(sql,/move_out_handover_scheduled/);
});

test('TEN-57 S2 presentation read stays behind S1 authorization and never queries private intent tables directly',()=>{
 const source=readFileSync('src/server/b089-tenant-intent.ts','utf8');
 const view=source.slice(source.indexOf('export async function readTenantIntent'),source.indexOf('async function write'));
 assert.match(view,/const s = await admitted\(session,false,deps\);\s*const lease = input\(\);/);
 assert.match(view,/SELECT app\.b089_read/);
 assert.match(view,/if \(result.status !== 'ready'\) return result;\s*\/\/ TEN-57/);
 assert.doesNotMatch(view,/\b(?:FROM|JOIN)\s+app\.(?:lease_party_intent|lease_move_out_notice)/i);
 assert.match(view,/WHERE l\.org_id=\$1 AND l\.id=\$2/);
 assert.match(view,/l\.date_calendar::text calendar/);
 assert.match(view,/AT TIME ZONE p\.timezone/);
});
