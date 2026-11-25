import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from 'pg';
import { cloneTestDatabase } from '../test-database-clone';
import { disposableDbUrl } from '../test-disposable-db';
import { LineIdentity } from './line-identity';
import { lineFixture,LINE_TEST_SECRET,LINE_TEST_PEPPER,signedLineToken } from './line-test-fixture';
import { EsignFlowV3 } from './v3';
import type { Session } from '../types';

disposableDbUrl(process.env.DATABASE_URL,process.env.CONDOLA_RLS_DISPOSABLE);
async function context(work:(f:Awaited<ReturnType<typeof lineFixture>>,url:string)=>Promise<void>){
  const clone=await cloneTestDatabase(),c=new Client({connectionString:clone.url});
  try{await c.connect();await c.query('BEGIN');const f=await lineFixture(c);await c.query('COMMIT');await work(f,clone.url);}
  finally{await c.end();await clone.cleanup();}
}
function runner(url:string,errors:string[]=[]){return async<T>(session:Session,work:(c:Client)=>Promise<T>)=>{
  const c=new Client({connectionString:url});await c.connect();
  try{
    await c.query('BEGIN');await c.query("SET LOCAL lock_timeout='3s'");await c.query("SET LOCAL statement_timeout='8s'");
    await c.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)",[session.userId,session.orgId]);
    const r=await work(c);await c.query('COMMIT');return r;
  }catch(e){errors.push((e as {code?:string}).code??'app');await c.query('ROLLBACK');throw e;}finally{await c.end();}
};}
test('S3ALINE-AUTH-4 two simultaneous callbacks and separate flows commit exactly one identity audit',async()=>context(async(f,url)=>{
  let exchanges=0;const nonces=new Map<string,string>();
  const flow=new LineIdentity({enabled:()=>true,callbackOrigin:'https://sign.example.test',run:runner(url),
    resolve:async()=>({secret:LINE_TEST_SECRET,identityPepper:LINE_TEST_PEPPER,destination:'synthetic'}),
    exchange:async({code})=>{exchanges++;return signedLineToken(nonces.get(code)!,{sub:'U'+'2'.repeat(32)});}});
  const s=f.parties[1],starts=[await flow.start(s,f),await flow.start(s,f)];
  const inputs=starts.map((r,i)=>{const u=new URL(r.url);const code=`synthetic-${i}`;nonces.set(code,u.searchParams.get('nonce')!);return {...r,state:u.searchParams.get('state')!,code};});
  const results=await Promise.allSettled([flow.callback(s,inputs[0]),flow.callback(s,inputs[0]),flow.callback(s,inputs[1])]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  const events=(await f.c.query("SELECT count(*)::int n FROM esign_audit_events WHERE case_id=$1 AND payload->>'type'='check_identity'",[f.caseId])).rows[0].n;
  assert.equal(events,1);assert.ok(exchanges<=2);
  // Whichever claims succeeded are durable, even if competing completion locks caused refusal.
  for(const input of inputs){
    const claimed=(await f.c.query("SELECT esign_callback_claimed_at FROM app.b033_line_flows WHERE flow_hash=encode(digest($1,'sha256'),'hex')",[input.handle])).rows[0].esign_callback_claimed_at;
    if(claimed)await assert.rejects(flow.callback(s,input));
  }
}));
for(const race of ['revoke','unlink','channel-first','organization-first','session-revoke','gate-disable'] as const)
 test(`S3ALINE-AUTH-4 lock race ${race}: NOWAIT refusal, no deadlock or partial signing`,async()=>context(async(f,url)=>{
  const blocker=new Client({connectionString:url});await blocker.connect();const errors:string[]=[];
  try{
    await blocker.query('BEGIN');
    if(race==='revoke'){
      await blocker.query('SELECT id FROM auth_sessions WHERE id=$1 FOR UPDATE',[f.parties[1].sessionId]);
      await blocker.query('SELECT id FROM app.b033_line_identities WHERE id=$1 FOR UPDATE',[f.identities[1]]);
    }else if(race==='unlink'){
      await blocker.query('SELECT id FROM line_channels WHERE id=$1 FOR UPDATE',[f.channel]);
      await blocker.query('SELECT id FROM app.b033_line_identities WHERE id=$1 FOR UPDATE',[f.identities[1]]);
    }else if(race==='channel-first')await blocker.query('SELECT id FROM line_channels WHERE id=$1 FOR UPDATE',[f.channel]);
    else if(race==='session-revoke')await blocker.query('UPDATE auth_sessions SET revoked_at=now() WHERE id=$1',[f.parties[1].sessionId]);
    else if(race==='gate-disable')await blocker.query("UPDATE organizations SET feature_flags=jsonb_set(feature_flags,'{esign_line_identity}','false') WHERE id=$1",[f.parties[1].orgId]);
    else await blocker.query('SELECT id FROM organizations WHERE id=$1 FOR UPDATE',[f.parties[1].orgId]);
    const flow=new LineIdentity({enabled:()=>true,callbackOrigin:'https://sign.example.test',run:runner(url,errors)});
    await assert.rejects(flow.start(f.parties[1],f));
    assert.ok(errors.includes('55P03'),`expected exact NOWAIT SQLSTATE, received ${errors.join(',')}`);
    assert.ok(!errors.includes('40P01'),'not a deadlock timeout proof');
    // Reverse-side acquisition is still possible after the refused signing transaction rolled back.
    await blocker.query("SET LOCAL lock_timeout='1s'");
    await blocker.query('SELECT id FROM leases WHERE id=$1 FOR UPDATE NOWAIT',[f.lease]);
    await blocker.query(race==='gate-disable'?'COMMIT':'ROLLBACK');
    if(race==='gate-disable')assert.equal(await flow.available(f.parties[1]),false,'committed concurrent disable remains OFF');
    assert.equal((await f.c.query('SELECT count(*)::int n FROM app.b033_line_flows WHERE esign_case_id=$1',[f.caseId])).rows[0].n,0);
  }finally{await blocker.query('ROLLBACK');await blocker.end();}
 }));
for(const race of ['void','resend'] as const)test(`S3ALINE-AUTH-4 ${race} commits before completion: completion rechecks committed old-version state`,async()=>context(async(f,url)=>{
  let nonce='';const flow=new LineIdentity({enabled:()=>true,callbackOrigin:'https://sign.example.test',run:runner(url),
    resolve:async()=>({secret:LINE_TEST_SECRET,identityPepper:LINE_TEST_PEPPER,destination:'synthetic'}),
    exchange:async()=>{
      const run=runner(url);const v3=new EsignFlowV3({enabled:()=>true,run:(_actor,work)=>run(f.admin,c=>work(c))});
      await v3.step(f.admin,{type:'void',caseId:f.caseId,versionId:f.versionId,reason:'Synthetic race'});
      if(race==='resend'){
        const pdf=(await f.c.query('SELECT pdf_bytes FROM esign_versions WHERE id=$1',[f.versionId])).rows[0].pdf_bytes;
        await v3.send(f.admin,{leaseId:f.lease,pair:'owner_tenant',pdf:new Uint8Array(pdf),foreign:[]});
      }
      return signedLineToken(nonce,{sub:'U'+'2'.repeat(32)});
    }});
  const start=await flow.start(f.parties[1],f),u=new URL(start.url);nonce=u.searchParams.get('nonce')!;
  await assert.rejects(flow.callback(f.parties[1],{...start,state:u.searchParams.get('state')!,code:'synthetic'}));
  assert.equal((await f.c.query('SELECT esign_outcome FROM app.b033_line_flows WHERE esign_version_id=$1',[f.versionId])).rows[0].esign_outcome,null);
}));
