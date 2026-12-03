import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { LineError,lineHash,verifyFreshLoginToken,verifyLoginToken } from "../line/login-token";
import { lineIdentityFailure, canonicalCallback, LINE_ERROR_COPY, LINE_ERROR_KEYS, lineIdentityEnv, LineIdentity } from "./line-identity";
import { lineAuthorizationUrl } from '../line/oauth-authorize';
import type { Session } from "../types";
const now=1_800_000_000_000, nonce='fixture-nonce', secret='synthetic-fixture-only';
const noFetch: typeof fetch = async () => { throw new Error("unexpected JWKS fetch"); };
const base={iss:'https://access.line.me',aud:'channel',sub:'U'+'a'.repeat(32),iat:now/1000,exp:now/1000+300,auth_time:now/1000,nonce};
function token(overrides: Record<string,unknown>={}){
  const h=Buffer.from(JSON.stringify({alg:'HS256'})).toString('base64url');
  const b=Buffer.from(JSON.stringify({...base,...overrides})).toString('base64url');
  return `${h}.${b}.${createHmac('sha256',secret).update(`${h}.${b}`).digest('base64url')}`;
}
test('S3ALINE-AUTH-1 matching signed fresh claims preserve legacy verifier contract',async()=>{
  const t=token();
  assert.equal(await verifyLoginToken(t,secret,'channel',lineHash(nonce),now,noFetch),base.sub);
  assert.deepEqual(await verifyFreshLoginToken(t,secret,'channel',lineHash(nonce),now,now,noFetch),{sub:base.sub,iat:base.iat,authTime:base.auth_time});
});
test('S3ALINE-AUTH-4 invalid auth_time, nonce, signature, issuer, audience and expired token refuse',async()=>{
  for(const overrides of [ {auth_time:undefined},{auth_time:'1800000000'},{auth_time:base.iat+0.5},{auth_time:base.iat-31},
    {auth_time:base.iat+31},{auth_time:base.iat-301},{iat:base.iat-40},{nonce:'other'},{iss:'other'},{aud:'other'},{exp:base.iat-31}])
    await assert.rejects(()=>verifyFreshLoginToken(token(overrides),secret,'channel',lineHash(nonce),now,now,noFetch));
  await assert.rejects(()=>verifyFreshLoginToken(token(),secret+'bad','channel',lineHash(nonce),now,now,noFetch));
  await assert.rejects(()=>verifyFreshLoginToken(token({auth_time:base.iat-301}),secret,'channel',lineHash(nonce),now-400000,now,noFetch));
});
test('S3ALINE-AUTH-4 canonical callback never derives from request host',()=>{
  assert.equal(canonicalCallback('https://sign.example.test'),'https://sign.example.test/api/esign/line/callback');
  for(const origin of [undefined,'http://sign.example.test','https://sign.example.test/','https://user:pass@sign.example.test','https://sign.example.test/path'])assert.throws(()=>canonicalCallback(origin));
});
test('S3ALINE-AUTH-6 each environment gate OFF refuses before transaction or input',async()=>{
  for(const off of ['ESIGN_LINE_ENABLED','ESIGN_ENABLED','LINE_PLATFORM_ENABLED']){
    const env={ESIGN_LINE_ENABLED:'true',ESIGN_ENABLED:'true',LINE_PLATFORM_ENABLED:'true',[off]:'false'};
    assert.equal(lineIdentityEnv(env),false);
    const flow=new LineIdentity({enabled:()=>lineIdentityEnv(env),run:async()=>{throw new Error('business called');}});
    const poison=new Proxy({},{get(){throw new Error('input read');}});
    assert.equal(await flow.available(poison as Session),false);
    await assert.rejects(flow.start(poison as Session,poison as never),/esign.line.unavailable/);
    await assert.rejects(flow.callback(poison as Session,poison as never),/esign.line.unavailable/);
  }
});
test('S3ALINE-AUTH-3 five public keys use existing generic copy only',()=>{
  assert.equal(LINE_ERROR_KEYS.length,5);
  assert.deepEqual(new Set(Object.values(LINE_ERROR_COPY)),new Set(['errors.generic']));
});

test('S3ALINE-AUTH-4 shared OAuth builder preserves legacy and fresh PKCE without unsupported prompts',()=>{
  const input={channelId:'synthetic',redirectUri:'https://sign.example.test/api/esign/line/callback',state:'state',nonce:'nonce',verifier:'verifier'};
  const legacy=new URL(lineAuthorizationUrl(input)),fresh=new URL(lineAuthorizationUrl({...input,fresh:true,disableAutoLogin:true}));
  assert.equal(legacy.searchParams.has('max_age'),false);
  assert.equal(fresh.searchParams.get('max_age'),'0');assert.equal(fresh.searchParams.get('disable_auto_login'),'true');
  for(const u of [legacy,fresh]){
    assert.equal(u.searchParams.get('scope'),'openid');assert.equal(u.searchParams.get('code_challenge_method'),'S256');
    assert.equal(u.searchParams.get('code_challenge'),Buffer.from(lineHash('verifier'),'hex').toString('base64url'));
    assert.equal(u.searchParams.has('prompt'),false);assert.equal(u.searchParams.has('bot_prompt'),false);
  }
});

test('S3ALINE-AUTH-3 rate limits return retry',()=>{
  const failure=lineIdentityFailure(new LineError(429,'rate_limited'));
  assert.equal(failure.key,'esign.line.retry');assert.equal(failure.reason,'retry');
});
