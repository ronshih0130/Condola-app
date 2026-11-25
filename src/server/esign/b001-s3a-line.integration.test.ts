import assert from 'node:assert/strict';
import test from 'node:test';
import type { Client } from 'pg';
import { disposableDbUrl } from '../test-disposable-db';
import { withClient } from '../db';
import type { Session } from '../types';
import { LineIdentity } from './line-identity';
import { lineFixture,LINE_TEST_SECRET,LINE_TEST_PEPPER,signedLineToken } from './line-test-fixture';
import { asApiRole, helperAttack, markerAttack, assertMarkerCleared } from './line-source-guard.test';

disposableDbUrl(process.env.DATABASE_URL,process.env.CONDOLA_RLS_DISPOSABLE);
const originalFetch=globalThis.fetch;let outboundCalls=0;
globalThis.fetch=async()=>{outboundCalls++;throw new Error('External transport forbidden');};
test.after(()=>{globalThis.fetch=originalFetch;assert.equal(outboundCalls,0,'S3ALINE-AUTH-6 zero real outbound');});
type Fx=Awaited<ReturnType<typeof lineFixture>>;
async function rolled(work:(f:Fx)=>Promise<void>){await withClient(async c=>{await c.query('BEGIN');try{await work(await lineFixture(c,true));}finally{await c.query('ROLLBACK');}});}
function adapter(f:Fx,extra:Record<string,unknown>={},hook?:()=>Promise<void>){
  let nonce='',subject='',calls=0;
  const flow=new LineIdentity({enabled:()=>true,callbackOrigin:'https://sign.example.test',
    run:async(s,work)=>{
      await f.c.query('SAVEPOINT line_tx');
      try{
        await f.c.query("SELECT set_config('request.jwt.claim.sub',$1,true)",[s.userId]);
        const r=await work(f.c);await f.c.query('RELEASE SAVEPOINT line_tx');return r;
      }catch(e){await f.c.query('ROLLBACK TO SAVEPOINT line_tx');await f.c.query('RELEASE SAVEPOINT line_tx');throw e;}
    },
    resolve:async()=>({secret:LINE_TEST_SECRET,identityPepper:LINE_TEST_PEPPER,destination:"synthetic"}),
    exchange:async input=>{calls++;assert.equal(input.redirectUri,'https://sign.example.test/api/esign/line/callback');if(hook)await hook();return signedLineToken(nonce,{sub:subject,...extra});},
  });
  return {flow,calls:()=>calls,start:async(s:Session)=>{
    const r=await flow.start(s,{caseId:f.caseId,versionId:f.versionId});
    const u=new URL(r.url);nonce=u.searchParams.get('nonce')!;subject='U'+String(f.parties.findIndex(x=>x.userId===s.userId)+1).repeat(32);
    assert.equal(u.searchParams.get('max_age'),'0');assert.equal(u.searchParams.get('scope'),'openid');
    return {...r,state:u.searchParams.get('state')!,code:'synthetic-code'};
  }};
}
async function snapshot(f:Fx){return (await f.c.query(`SELECT (SELECT jsonb_agg(to_jsonb(s) ORDER BY id) FROM esign_signers s WHERE version_id=$1) signers,
 (SELECT state FROM esign_versions WHERE id=$1) state,
 (SELECT count(*) FROM esign_audit_events WHERE case_id=$2 AND event_type='domain' AND payload->>'type'='check_identity') audit,
 (SELECT count(*) FROM esign_audit_events WHERE case_id=$2) auditTotal,
 (SELECT count(*) FROM esign_audit_events WHERE case_id=$2 AND event_type='esign_signers.update') signerAudit,
 (SELECT count(*) FROM esign_audit_events WHERE case_id=$2 AND event_type='esign_versions.update') versionAudit,
 (SELECT count(*) FROM app.b028_center_events) bells,
 (SELECT count(*) FROM auth_sessions) sessions,(SELECT count(*) FROM auth.users) users,
 (SELECT count(*) FROM app.b033_line_identities) identities,(SELECT count(*) FROM line_account_links) links`,[f.versionId,f.caseId])).rows[0];}
async function rejectSql(c:Client,sql:string,args:unknown[]=[],role:'service_role'|null=null){
  await c.query('SAVEPOINT attack');let error:unknown;
  try{if(role)await asApiRole(c,role);await c.query(sql,args);await c.query('SET CONSTRAINTS ALL IMMEDIATE');}catch(e){error=e;}
  finally{await c.query('ROLLBACK TO SAVEPOINT attack');await c.query('RELEASE SAVEPOINT attack');}
  assert.equal((error as {code?:string}|undefined)?.code,'42501',`S3ALINE-AUTH-5 ${role??'runtime'} must fail with insufficient_privilege`);
  return error as {code:string;message:string};
}
test('S3ALINE-AUTH-1 owner, primary and co-tenant consume once; review/sign still required; zero provider outbound',async()=>rolled(async f=>{
  for(const s of f.parties){
    const a=adapter(f),beforeStart=await snapshot(f),input=await a.start(s),before=await snapshot(f);
    assert.deepEqual(before,beforeStart,'start writes private flow evidence only');
    await assertMarkerCleared(f.c);
    await a.flow.callback(s,input);
    await assertMarkerCleared(f.c);
    const row=(await f.c.query(`SELECT state,identity_method FROM esign_signers WHERE version_id=$1 AND id=$2`,[f.versionId,s.userId])).rows[0];
    assert.equal(row.state.status,'pending_review');assert.equal(row.identity_method,'line');assert.equal(row.state.signature,undefined);
    const evidence=(await f.c.query(`SELECT esign_outcome,esign_evidence_used_at FROM app.b033_line_flows WHERE esign_signer_id=$1`,[s.userId])).rows[0];
    assert.equal(evidence.esign_outcome,'success');assert.ok(evidence.esign_evidence_used_at);
    const after=await snapshot(f);
    // DESIGN-r2 §6/§7: one identity check plus the existing row-projection audits.
    assert.equal(Number(after.audit),Number(before.audit)+1);
    assert.equal(Number(after.signerAudit),Number(before.signerAudit)+1);
    assert.equal(Number(after.versionAudit),Number(before.versionAudit)+1);
    assert.equal(Number(after.auditTotal),Number(before.auditTotal)+3);
    assert.equal(after.bells,before.bells);
    await assert.rejects(a.flow.callback(s,input));assert.equal(a.calls(),1);assert.deepEqual(await snapshot(f),after);
  }
}));
test('S3ALINE-AUTH-2 company/vendor, borrowed persona, unlinked and unrelated user refused',async()=>rolled(async f=>{
  const a=adapter(f);
  for(const s of [f.admin,{...f.parties[1],kind:'staff',role:'admin'},{...f.parties[1],kind:'vendor'}, {...f.parties[1],kind:'owner'}, {...f.parties[1],userId:f.admin.userId}])
    await assert.rejects(a.start(s as Session));
  await f.c.query("UPDATE app.b033_line_identities SET status='revoked',unlinked_at=now() WHERE id=$1",[f.identities[1]]);
  await assert.rejects(a.start(f.parties[1]));assert.equal(a.calls(),0);
}));
for(const reason of ['wrong','cancel','down','nonce','stale','rollback'] as const)test(`S3ALINE-AUTH-3/4 ${reason}: rollback preserves signing and private terminal outcome commits separately`,async()=>rolled(async f=>{
  const a=adapter(f,reason==='wrong'?{sub:'U'+'f'.repeat(32)}:reason==='nonce'?{nonce:'wrong'}:reason==='stale'?{auth_time:1}:{},async()=>{
    if(reason==='down')throw new Error('synthetic unavailable');
    if(reason==='rollback')await f.c.query("UPDATE auth_sessions SET revoked_at=now() WHERE id=$1",[f.parties[1].sessionId]);
  });
  const input=await a.start(f.parties[1]),before=await snapshot(f);
  await assert.rejects(a.flow.callback(f.parties[1],{...input,...(reason==='cancel'?{error:'access_denied'}:{})}));
  assert.deepEqual(await snapshot(f),before);
  const e=(await f.c.query('SELECT esign_callback_claimed_at,esign_reason_code,verified_at,esign_outcome FROM app.b033_line_flows WHERE esign_signer_id=$1',[f.parties[1].userId])).rows[0];
  assert.ok(e.esign_callback_claimed_at);assert.ok(e.esign_reason_code);assert.equal(e.verified_at,null);assert.equal(e.esign_outcome,null);
  await assert.rejects(a.flow.callback(f.parties[1],input));
}));
for(const change of ['session','identity','channel','channel-config','version','gate'] as const)test(`S3ALINE-AUTH-4 ${change} changes during exchange refuse completion`,async()=>rolled(async f=>{
  const a=adapter(f,{},async()=>{
    if(change==='session')await f.c.query('UPDATE auth_sessions SET revoked_at=now() WHERE id=$1',[f.parties[1].sessionId]);
    if(change==='identity')await f.c.query("UPDATE app.b033_line_identities SET status='revoked' WHERE id=$1",[f.identities[1]]);
    if(change==='channel-config')await f.c.query("UPDATE line_channels SET login_channel_secret_ref='changed-synthetic-ref' WHERE id=$1",[f.channel]);
    if(change==='channel')await f.c.query("UPDATE line_channels SET is_active=false WHERE id=$1",[f.channel]);
    if(change==='version')await f.v3.step(f.admin,{type:'void',caseId:f.caseId,versionId:f.versionId,reason:'Synthetic void'});
    if(change==='gate')await f.c.query("UPDATE organizations SET feature_flags=feature_flags || '{\"esign_line_identity\":false}'::jsonb WHERE id=$1",[f.parties[1].orgId]);
  });
  const input=await a.start(f.parties[1]);await assert.rejects(a.flow.callback(f.parties[1],input));
  const e=(await f.c.query('SELECT esign_outcome,esign_reason_code FROM app.b033_line_flows WHERE esign_signer_id=$1',[f.parties[1].userId])).rows[0];
  assert.equal(e.esign_outcome,null);if(change==='gate')assert.equal(e.esign_reason_code,null);
}));
test('S3ALINE-AUTH-4 wrong session/state/browser/CSRF/PKCE cannot burn valid claim',async()=>rolled(async f=>{
  const a=adapter(f),s=f.parties[1],input=await a.start(s);
  const another=await f.session(s.userId,s.kind);
  await assert.rejects(a.flow.callback(another,input));
  for(const key of ['state','browser','csrf','verifier'] as const)await assert.rejects(a.flow.callback(s,{...input,[key]:'x'.repeat(43)}));
  assert.equal((await f.c.query('SELECT esign_callback_claimed_at FROM app.b033_line_flows WHERE esign_signer_id=$1',[s.userId])).rows[0].esign_callback_claimed_at,null);
  await a.flow.callback(s,input);assert.equal(a.calls(),1);
}));
test('S3ALINE-AUTH-5 S-A runtime and service_role INSERT/UPDATE/DELETE/TRUNCATE evidence and direct success/failure/halt refused',async()=>rolled(async f=>{
  const a=adapter(f),s=f.parties[1];await a.start(s);
  for(const role of [null,'service_role'] as const){
    await rejectSql(f.c,"UPDATE app.b033_line_flows SET verified_hash=repeat('a',64),verified_at=now() WHERE esign_signer_id=$1",[s.userId],role);
    await rejectSql(f.c,"UPDATE app.b033_line_flows SET kind='login' WHERE esign_signer_id=$1",[s.userId],role);
    await rejectSql(f.c,'DELETE FROM app.b033_line_flows WHERE esign_signer_id=$1',[s.userId],role);
    await rejectSql(f.c,'TRUNCATE app.b033_line_flows CASCADE',[],role);
    await rejectSql(f.c,`INSERT INTO app.b033_line_flows SELECT (jsonb_populate_record(NULL::app.b033_line_flows,to_jsonb(f)||jsonb_build_object('id',gen_random_uuid(),'flow_hash',repeat('f',64)))).* FROM app.b033_line_flows f WHERE esign_signer_id=$1`,[s.userId],role);
    const at=(await f.c.query('SELECT clock_timestamp() t')).rows[0].t.toISOString();
    const candidate=(await f.c.query(`SELECT party_role, state->>'status' old_status,
      'pending_review'::text status, 'line'::text method, 'completed'::text result,
      $1::timestamptz email_step_at, (jsonb_build_object('at',$1::timestamptz)->>'at')::timestamptz identity_at
      FROM esign_signers WHERE version_id=$2 AND id=$3`,[at,f.versionId,s.userId])).rows[0];
    assert.ok(['tenant','owner'].includes(candidate.party_role));assert.equal(candidate.old_status,'pending_identity');
    assert.equal(candidate.status,'pending_review');assert.equal(candidate.method,'line');assert.equal(candidate.result,'completed');
    assert.deepEqual(candidate.identity_at,candidate.email_step_at,'forgery satisfies signer guard shape, including identical timestamps');
    for(const result of ['completed','failed']){
      const error=await rejectSql(f.c,`UPDATE esign_signers SET identity_method=CASE WHEN $3='completed' THEN 'line' ELSE NULL END,
        email_step_state=$3,email_step_at=$4::timestamptz,state=state || jsonb_build_object('status',CASE WHEN $3='completed' THEN 'pending_review' ELSE 'pending_identity' END,
        'identity',jsonb_build_object('method','line','result',$3::text,'attempts',5,'at',$4::timestamptz)) WHERE version_id=$1 AND id=$2`,[f.versionId,s.userId,result,at],role);
      if(result==='completed')assert.equal(error.message,'S3ALINE missing evidence','only proof absence refuses a shape-valid completion');
    }
    await rejectSql(f.c,`UPDATE esign_versions SET state=jsonb_set(state,'{halted}','"identity_failed"') WHERE id=$1`,[f.versionId],role);
  }
  await a.flow.callback(s,await a.start(s)); // Complete a fresh flow; the earlier STARTED flow has no verified evidence.
  for(const role of [null,'service_role'] as const){
    await rejectSql(f.c,"UPDATE esign_signers SET email_step_state='failed' WHERE version_id=$1 AND id=$2",[f.versionId,s.userId],role);
    await rejectSql(f.c,"UPDATE esign_signers SET email_step_at=clock_timestamp() WHERE version_id=$1 AND id=$2",[f.versionId,s.userId],role);
  }
  await rejectSql(f.c,"UPDATE app.b033_line_flows SET consumed_at=NULL,esign_evidence_used_at=NULL,esign_outcome=NULL WHERE esign_signer_id=$1",[s.userId]);
}));
test('S3ALINE-AUTH-5 exact helper ACLs, migration ownership and unchanged legacy grants',async()=>rolled(async f=>{
  const owner=(await f.c.query('SELECT current_user name')).rows[0].name;
  const helpers=(await f.c.query(`SELECT p.oid,p.proname,p.prosecdef,p.proconfig,r.rolname owner FROM pg_proc p JOIN pg_roles r ON r.oid=p.proowner
    WHERE p.pronamespace='app'::regnamespace AND p.proname LIKE 'b001s3line_%'`)).rows;
  assert.equal(helpers.length,13);
  for(const p of helpers){
    assert.equal(p.owner,owner);
    assert.equal(p.prosecdef,p.proname!=='b001s3line_fence');assert.ok(p.proconfig.includes('search_path=pg_catalog, pg_temp'));
    for(const role of ['anon','authenticated','service_role'])assert.equal((await f.c.query("SELECT has_function_privilege($1,$2::oid,'EXECUTE') yes",[role,p.oid])).rows[0].yes,role==='service_role'&&p.proname==='b001s3line_gate');
    const acl=(await f.c.query(`SELECT a.grantee FROM pg_proc p, LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
      WHERE p.oid=$1 AND a.privilege_type='EXECUTE' AND a.grantee<>p.proowner
      AND NOT (p.proname='b001s3line_gate' AND a.grantee='service_role'::regrole)`,[p.oid])).rows;
    assert.deepEqual(acl,[],'no PUBLIC or other non-owner EXECUTE');
  }
  for(const priv of ['SELECT','INSERT','UPDATE','DELETE'])assert.equal((await f.c.query("SELECT has_table_privilege('service_role','app.b033_line_flows',$1) yes",[priv])).rows[0].yes,true);
}));
test('S3ALINE-AUTH-5 service-role helper attack stops at start with 42501; marker cannot authorize API DML',async()=>rolled(async f=>{
  const s=f.parties[1],a=adapter(f);await a.start(s);
  await f.c.query('SAVEPOINT helper_attack');
  try{
    await asApiRole(f.c,'service_role');
    await assert.rejects(helperAttack(f.c,s,f.caseId,f.versionId),{code:'42501',message:/permission denied for function b001s3line_start/});
  }finally{await f.c.query('ROLLBACK TO SAVEPOINT helper_attack');await f.c.query('RELEASE SAVEPOINT helper_attack');}
  for(const role of ['service_role','authenticated','anon'] as const){
    await f.c.query('SAVEPOINT marker_attack');
    try{
      await asApiRole(f.c,role);
      await assert.rejects(markerAttack(f.c,s.userId),{code:'42501'});
    }finally{await f.c.query('ROLLBACK TO SAVEPOINT marker_attack');await f.c.query('RELEASE SAVEPOINT marker_attack');}
  }
}));

test('S3ALINE-AUTH-5 legacy flow column DML still works; anon/authenticated cannot read evidence',async()=>rolled(async f=>{
  await f.c.query('SAVEPOINT legacy');
  try{
    await asApiRole(f.c,'service_role');
    const row=(await f.c.query(`INSERT INTO app.b033_line_flows(flow_hash,kind,line_channel_id,persona,state_hash,nonce_hash,expires_at)
      VALUES(repeat('d',64),'login',$1,'tenant',repeat('d',64),repeat('d',64),now()+interval '5 minutes') RETURNING id`,[f.channel])).rows[0];
    await rejectSql(f.c,"UPDATE app.b033_line_flows SET kind='esign_identity' WHERE id=$1",[row.id]);
    assert.equal((await f.c.query('UPDATE app.b033_line_flows SET attempts=1 WHERE id=$1',[row.id])).rowCount,1);
    assert.equal((await f.c.query('DELETE FROM app.b033_line_flows WHERE id=$1',[row.id])).rowCount,1);
  }finally{await f.c.query('ROLLBACK TO SAVEPOINT legacy');}
  for(const role of ['anon','authenticated']){
    await f.c.query('SAVEPOINT client_role');let error:unknown;
    try{await asApiRole(f.c,role as 'anon'|'authenticated');await f.c.query('SELECT * FROM app.b033_line_flows');}catch(e){error=e;}
    finally{await f.c.query('ROLLBACK TO SAVEPOINT client_role');}
    assert.equal((error as {code?:string}|undefined)?.code,'42501',`${role} cannot read private flow evidence`);
  }
}));
test('S3ALINE-AUTH-2 company signer cannot complete LINE by direct DB projection',async()=>rolled(async f=>{
  await f.v3.step(f.admin,{type:'void',caseId:f.caseId,versionId:f.versionId,reason:'Synthetic company fixture'});
  const pdf=(await f.c.query('SELECT pdf_bytes FROM esign_versions WHERE id=$1',[f.versionId])).rows[0].pdf_bytes;
  const company=await f.v3.send(f.admin,{leaseId:f.lease,pair:'company_tenant',pdf:new Uint8Array(pdf),foreign:[]});
  await f.v3.step(f.admin,{type:'consent',caseId:company.caseId,versionId:company.versionId});
  for(const role of [null,'service_role'] as const)await rejectSql(f.c,`WITH moment AS (SELECT clock_timestamp() t)
    UPDATE esign_signers SET identity_method='line',email_step_state='completed',email_step_at=moment.t,
    state=state || jsonb_build_object('status','pending_review','identity',jsonb_build_object('method','line','result','completed','attempts',1,'at',moment.t))
    FROM moment WHERE version_id=$1 AND id=$2`,[company.versionId,f.admin.userId],role);
}));

test('S3ALINE-AUTH-6 each database gate OFF refuses direct adapters before input and writes',async()=>rolled(async f=>{
  const s=f.parties[1],a=adapter(f),before=await snapshot(f);
  const poison=new Proxy({},{get(){throw new Error('input read');}});
  for(const key of ['esign','brand_v3','esign_line_identity','line_platform','line_tenant_portal']){
    await f.c.query('SAVEPOINT gate_off');
    try{
      await f.c.query("UPDATE organizations SET feature_flags=jsonb_set(feature_flags,ARRAY[$1::text],'false') WHERE id=$2",[key,s.orgId]);
      assert.equal(await a.flow.available(s),false);
      await assert.rejects(a.flow.start(s,poison as never),/esign.line.unavailable/);
      await assert.rejects(a.flow.callback(s,poison as never),/esign.line.unavailable/);
      assert.deepEqual(await snapshot(f),before);
    }finally{await f.c.query('ROLLBACK TO SAVEPOINT gate_off');}
  }
  for(const key of ['esign_line_identity','line_platform','line_tenant_portal']){
    await f.c.query('SAVEPOINT platform_off');
    try{
      await f.c.query("UPDATE platform_settings SET value='{\"enabled\":false,\"allowed_org_ids\":[]}' WHERE key=$1",[key]);
      assert.equal(await a.flow.available(s),false);assert.equal(a.calls(),0);
    }finally{await f.c.query('ROLLBACK TO SAVEPOINT platform_off');}
  }
}));
