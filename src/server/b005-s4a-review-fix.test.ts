import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import ts from "typescript";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { signupV3Copy } from "../i18n/lanes/brand-v3-signup";
import * as enterKey from "../components/enter-key";
const read = (p: string) => readFileSync(p, "utf8");
function compile(path: string, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(read(path), {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.React,esModuleInterop:true}}).outputText;
  const exports: Record<string, (...args: any[]) => any> = {}; // eslint-disable-line @typescript-eslint/no-explicit-any
  new Function('require','exports','React',code)((name:string)=>mocks[name] ?? {},exports,React);
  return exports;
}
test('MGT-159 AC2: org preference is text ordering only over active live unpaused memberships',async()=>{
  const {resolveStaffOrg}=compile('src/server/org-scope.ts',{'./b017-admission':{assertCustomRoleAdmission:()=>{}}});
  for(const cookie of ['tenant-B','removed-B','not-a-uuid','pending-B',null]) {
    const sql={query:async(query:string,params:unknown[])=>{
      assert.deepEqual(params,['user',cookie]);
      const [where,order]=query.split('WHERE m.user_id')[1].split('ORDER BY');
      assert.doesNotMatch(where,/\$2/);
      assert.match(where,/m.status = 'active'.*o.environment = 'live'/);
      assert.match(where,/NOT app.b056_member_paused/);
      assert.match(order,/m.org_id::text = \$2/);
      assert.doesNotMatch(query,/\$2::uuid/);
      return {rows:[{org_id:'active-A',role:'admin',live_enabled:true}]};
    }};
    assert.equal((await resolveStaffOrg(sql,'user',cookie,null)).orgId,'active-A');
  }
});
test('MGT-161 AC1: no src caller may enable admission',()=>{
  for(const entry of readdirSync('src',{recursive:true,withFileTypes:true})) {
    if(!entry.isFile())continue;
    const path=`${entry.parentPath}/${entry.name}`;
    // Test fixtures/probes mention the function but cannot be production callers.
    if(/\.test\.[cm]?[jt]sx?$/.test(path))continue;
    const source=read(path);
    assert.doesNotMatch(source,/b005_enable_firm/,path);
    assert.doesNotMatch(source,/signup_admission_state\s*(?:=|:)\s*['"`]enabled['"`]/i,path);
  }
});
test('MGT-159 AC1: legacy local confirmation audits once, never on replay',async()=>{
  let used=false;const audits:unknown[][]=[];
  const client={query:async(sql:string)=>({rows:sql.startsWith('SELECT user_id')?[{user_id:'u'}]:sql.startsWith('UPDATE signup_verifications')?(used?[]:(used=true,[{user_id:'u',email:'u@example.test'}])):[]})};
  const {confirmSignupToken}=compile('src/server/signup.ts',{
    'node:crypto':{createHash:()=>({update:()=>({digest:()=> 'hash'})})},
    './db':{withClient:async(fn:(c:unknown)=>unknown)=>fn(client)},
    './signup-admission':{lockSignupUser:async()=>{}}, './signup-proof':{settlePasswordOn:async()=>null},
    './funnel':{recordFunnel:async()=>{}}, './audit':{writeAudit:async(...args:unknown[])=>audits.push(args)},
    './auth':{signInChallenge:async()=>null,createSession:async()=> 'session'},
  });
  assert.equal((await confirmSignupToken('token',{})).ok,true);
  assert.deepEqual(audits,[[null,'u','email_confirmed',{email:'u@example.test'},client]]);
  assert.equal((await confirmSignupToken('token',{})).ok,false);
  assert.equal(audits.length,1);
});
function actions(enabled:boolean, result:unknown) {
  return compile('src/server/signup-v3.ts',{
    './signup-admission':{brandV3SignupEnabled:async()=>enabled},
    'next/navigation':{notFound:()=>{throw Error('404');}},
    'next/headers':{headers:async()=>new Headers()},
    './signup':{changeSignupEmail:async()=>result},
  });
}
test('MGT-159 AC4: proven change-email throttle survives wrapper',async()=>{
  assert.equal(await actions(true,{ok:true,mail:'wait'}).changeSignupEmailV3('',new FormData()),'wait');
  assert.equal(await actions(true,{ok:false,error:'duplicate'}).changeSignupEmailV3('',new FormData()),'save');
});
test('MGT-159 AC4: stale v3 tab returns load failure before input',async()=>{
  const poison=new Proxy({}, {get:()=>{throw Error('input read');}});
  for(const name of ['resendSignupV3','changeSignupEmailV3'])assert.equal(await actions(false,{} )[name]('',poison),'load');
});
test('MGT-159 AC4: verify renders throttle and GS-02 retry copy',()=>{
  const formEnter=compile('src/components/form-enter.tsx',{'./enter-key':enterKey});
  for(const [resent,failure,expected] of [['','wait',signupV3Copy.throttle],['load','',signupV3Copy.loadFailed],['','load',signupV3Copy.loadFailed]]) {
    let action=0,state=0;
    const react={...React,useState:()=>[state++===0?'':true,()=>{}],useActionState:()=>[action++===0?resent:failure,()=>{},false]};
    const {VerifyV3}=compile('src/components/v3/signup/verify.tsx',{'react':react,'@/i18n/lanes/brand-v3-signup':{signupV3Copy},'@/components/form-enter':formEnter,'./signup-shell':{SignupShell:({children}:{children:React.ReactNode})=>children}});
    const html=renderToStaticMarkup(React.createElement(VerifyV3,{email:'u@example.test'}));
    assert.ok(html.includes(expected),html);
    if(resent==='load'||failure==='load') {assert.ok(html.includes(signupV3Copy.retry));assert.ok(!html.includes(signupV3Copy.acknowledgement));}
  }
});
test('MGT-161 AC1: getSession waiting redirect is page-only and valid sessions bypass status',async()=>{
  for(const scenario of [{path:'/m',pending:true},{path:'/auth/continue',pending:true},{path:'/api/data',pending:true},{path:'/m',pending:true,action:true},{path:'/m',pending:false},{path:'/m',pending:true,valid:true}]) {
    let admissionReads=0;
    const h=new Headers({'x-pathname':scenario.path,...(scenario.action?{'next-action':'x'}:{})});
    const valid={kind:'tenant',orgId:'A'};
    const {getSession}=compile('src/server/staff-entry-session.ts',{
      './session':{readSession:async()=>scenario.valid?valid:null},'next/headers':{headers:async()=>h},
      'next/navigation':{redirect:(path:string)=>{throw Error(path);}},
      './org-scope':{readEnvChoice:async()=>({preferred:'pending-B'})},
      './signup':{readSignupIdentity:async()=>({user_id:'u',confirmed:new Date()})},
      './signup-admission':{readOwnSignupAdmission:async()=>{admissionReads++;return {status:scenario.pending?'pending':'enabled'};}},
    });
    if(scenario.valid){assert.equal(await getSession(),valid);assert.equal(admissionReads,0);}
    else await assert.rejects(getSession(),{message:scenario.pending&&!scenario.action&&scenario.path!=='/api/data'?'/signup/waiting':'/login'});
    if(scenario.action||scenario.path==='/api/data')assert.equal(admissionReads,0);
  }
});

test('MGT-159 AC2: INSERT guard treats missing OLD as NULL and rejects unknown transitions',()=>{
  const sql=read('supabase/migrations/20261127180000_b005_s4a_signup.sql');
  assert.match(sql,/b005_protect_admission BEFORE INSERT OR UPDATE ON/);
  const guard=sql.split('CREATE FUNCTION app.b005_protect_admission()')[1].split('END $$;')[0];
  assert.match(guard,/IF TG_OP = 'UPDATE' THEN v_old := OLD.signup_admission_state/);
  assert.match(guard,/IS NOT TRUE THEN/);
});

test('MGT-161 AC1 / Reads fix: staff-entry never probes resolved roles or non-entry paths',async()=>{
  for(const kind of ['staff','tenant','owner','vendor']) {
    const session={kind,orgId:'A'};
    const {getSession}=compile('src/server/staff-entry-session.ts',{
      './session':{readSession:async()=>session},
      'next/headers':{headers:()=>{throw Error('extra headers');}},
      './signup':{readSignupIdentity:()=>{throw Error('extra identity');}},
      './signup-admission':{readOwnSignupAdmission:()=>{throw Error('extra admission');}},
    });
    assert.equal(await getSession(),session);
  }
  for(const path of ['/t/pay','/o','/v/token','/vendor-account','/missing','/mischief','/api/data','/m']) {
    let reads=0;
    const {getSession}=compile('src/server/staff-entry-session.ts',{
      './session':{readSession:async()=>null},
      'next/headers':{headers:async()=>new Headers({'x-pathname':path})},
      'next/navigation':{redirect:(to:string)=>{throw Error(to);}},
      './org-scope':{readEnvChoice:async()=>null},
      './signup':{readSignupIdentity:async()=>({user_id:'u',confirmed:null})},
      './signup-admission':{readOwnSignupAdmission:async()=>{reads++;return {status:'pending'};}},
    });
    await assert.rejects(getSession(),{message:'/login'});
    assert.equal(reads,0,path);
  }
});

test('MGT-161 AC1 / Reads fix: waiting resolves access before admission, confirmed pending only',async()=>{
  for(const kind of ['staff','tenant','owner',null]) {
    let reads=0;
    const page=compile('src/app/signup/waiting/page.tsx',{
      '@/lib/cookie-names':await import('../lib/cookie-names'),
      'next/navigation':{redirect:(to:string)=>{throw Error(to);},notFound:()=>{throw Error('404');}},
      'next/headers':{cookies:async()=>({get:()=>undefined})},
      '@/server/signup':{readSignupIdentity:async()=>({user_id:'u',confirmed:new Date()})},
      '@/server/org-scope':{readEnvChoice:async()=>null},
      '@/server/session':{requestPrefs:async()=>({leaseId:null})},
      '@/server/db':{withClient:async(fn:(c:unknown)=>unknown)=>fn({})},
      '@/server/identity':{resolveIdentity:async()=>kind?{kind}:null},
      '@/server/signup-admission':{readOwnSignupAdmission:async()=>{reads++;return {status:'pending',name:'Firm',email:'u***@example.test'};}},
      '@/components/v3/signup/waiting':{WaitingV3:()=>null},
    });
    if(kind) await assert.rejects(page.default(),{message:kind==='staff'?'/m':kind==='owner'?'/o':'/t'});
    else assert.ok(await page.default());
    assert.equal(reads,kind?0:1);
  }
});

// Spec-Change: .s4-ref/S4A-AMENDMENTS.md, Firm page fix (Ron 2026-11-28).
test('MGT-159 AC2 / Firm page fix: portal users render firm forms without extra identity resolution',async()=>{
  for(const kind of ['tenant','owner','vendor']) for(const enabled of [false,true]) {
    let cohorts=0;
    const page=compile('src/app/signup/firm/page.tsx',{
      'next/navigation':{redirect:(to:string)=>{throw Error(to);}},
      'next/headers':{cookies:()=>{throw Error('extra cookies');}},
      '@/server/signup':{readSignupIdentity:async()=>({user_id:kind,confirmed:new Date(),org_id:null})},
      '@/server/org-scope':{readEnvChoice:()=>{throw Error('extra env choice');}},
      '@/server/session':{requestPrefs:async()=>({locale:'en',leaseId:null})},
      '@/server/identity':{resolveIdentity:()=>{throw Error('extra identity resolution');}},
      '@/server/signup-admission':{
        signupCohort:async()=>{cohorts++;return enabled?{}:null;},
        brandV3SignupEnabled:async()=>enabled,
        readOwnSignupAdmission:()=>{throw Error('extra admission');},
      },
      '@/server/signup-v3-policy':await import('./signup-v3-policy'),
      '@/server/consent':{readConsent:async()=>({}),consentCoversCurrent:()=>true},
      '@/server/partner-consent':{signupPartnerDocuments:async()=>[]},
      '@/i18n':{makeT:()=>()=> 'Brand'},
      '@/server/brand-v2':{brandV2Enabled:()=>false},
      '@/components/brand':{AuthBrand:()=>null},
      '@/components/firm-steps':{FirmSteps:()=>React.createElement('form',{'data-firm':'legacy'})},
      '@/components/v3/signup/firm':{FirmV3:()=>React.createElement('form',{'data-firm':'v3'})},
    });
    const html=renderToStaticMarkup(await page.default({searchParams:Promise.resolve({})}));
    assert.match(html,new RegExp(`data-firm="${enabled?'v3':'legacy'}"`),kind);
    assert.equal(cohorts,1);
  }
});
test('MGT-161 AC1 / Firm page fix: active staff retain home and pending waiting routing',async()=>{
  for(const pending of [false,true]) {
    const page=compile('src/app/signup/firm/page.tsx',{
      'next/navigation':{redirect:(to:string)=>{throw Error(to);}},
      '@/server/signup':{readSignupIdentity:async()=>({user_id:'staff',confirmed:new Date(),org_id:'firm'})},
      '@/server/session':{requestPrefs:async()=>({})},
      '@/server/signup-admission':{
        signupCohort:async()=>pending?{}:null,
        readOwnSignupAdmission:async()=>({status:'pending'}),
      },
    });
    await assert.rejects(page.default({searchParams:Promise.resolve({})}),{message:pending?'/signup/waiting':'/m'});
  }
});
