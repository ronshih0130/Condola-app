import assert from 'node:assert/strict';
import test from 'node:test';
import type { Session } from '../types';
import { LineIdentity,LineIdentityError } from './line-identity';
import { createEsignLineHandlers,ESIGN_LINE_COOKIES } from './line-routes';
const origin='https://sign.example.test';
test('S3ALINE-AUTH-1/3 canonical routes use only e-sign cookies; relative 303 and private headers',async()=>{
  const value='a'.repeat(43);let calls=0;
  const fake={start:async()=>({url:'https://access.line.me/synthetic',handle:value,browser:value,csrf:value,verifier:value}),
    callback:async()=>{calls++;return {next:'/t/lease'};}} as unknown as LineIdentity;
  const routes=createEsignLineHandlers(fake,()=>origin);
  const start=await routes.start(new Request(origin+'/api/esign/line/start',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:JSON.stringify({caseId:'c',versionId:'v'})}),{} as Session);
  assert.equal(start.status,200);
  const cookies=start.headers.get('set-cookie')!;
  for(const name of Object.values(ESIGN_LINE_COOKIES))assert.ok(cookies.includes(name));
  for(const flag of ['HttpOnly','Secure','SameSite=lax'])assert.ok(cookies.includes(flag));
  assert.doesNotMatch(cookies,/condola_session|condola_org|portal_role|condola_line_flow/);
  const callback=await routes.callback(new Request(origin+'/api/esign/line/callback?state=synthetic&code=synthetic'),{} as Session);
  assert.equal(callback.status,303);assert.equal(callback.headers.get('location'),'/t/lease');
  assert.equal(callback.headers.get('cache-control'),'no-store');assert.equal(callback.headers.get('referrer-policy'),'no-referrer');
  assert.equal(calls,1);
});
test('S3ALINE-AUTH-4 noncanonical host/origin and arbitrary input are refused before adapters',async()=>{
  let calls=0;const fake={start:async()=>{calls++;},callback:async()=>{calls++;}} as unknown as LineIdentity;
  const routes=createEsignLineHandlers(fake,()=>origin);
  for(const url of ['https://evil.test/api/esign/line/start',origin+'/api/esign/line/start']){
    const r=await routes.start(new Request(url,{method:'POST',headers:{Origin:'https://evil.test','Content-Type':'application/json'},body:'{}'}),{} as Session);
    assert.equal(r.status,400);
  }
  const bad=await routes.start(new Request(origin+'/api/esign/line/start',{method:'POST',headers:{Origin:origin,'Content-Type':'application/json'},body:'{"caseId":"c","versionId":"v","orgId":"forged"}'}),{} as Session);
  assert.equal(bad.status,400);assert.equal(calls,0);
});
test('S3ALINE-AUTH-3 route error contains only approved key and clears transient cookies',async()=>{
  const fake={callback:async()=>{throw new LineIdentityError('esign.line.wrongAccount','wrong_account');}} as unknown as LineIdentity;
  const r=await createEsignLineHandlers(fake,()=>origin).callback(new Request(origin+'/api/esign/line/callback'),{} as Session);
  assert.deepEqual(await r.json(),{error:'esign.line.wrongAccount'});assert.match(r.headers.get('set-cookie')!,/Max-Age=0/);
});
