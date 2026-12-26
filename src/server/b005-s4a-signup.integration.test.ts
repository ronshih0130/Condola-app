import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { disposableDbUrl } from "./test-disposable-db";
import { guardSignupUser, lockSignupUser } from "./signup-admission";
import { resolveStaffOrg } from "./org-scope";
import { insertSandboxOrg } from "./sandbox";

// MGT-159 AC1–5/7, MGT-161 AC1; disposable migrated database only. No providers/mail.
disposableDbUrl(process.env.DATABASE_URL,process.env.CONDOLA_RLS_DISPOSABLE);
let db:Client;
test.before(async()=>{db=new Client({connectionString:process.env.DATABASE_URL});await db.connect();});
test.after(async()=>{await db?.end();});
async function fixture() {
  const user=randomUUID(),org=randomUUID(),sandbox=randomUUID();
  await db.query("INSERT INTO auth.users(id,email,encrypted_password,email_confirmed_at) VALUES($1,$2,crypt('Fresh1234',gen_salt('bf')),now())",[user,`${user}@example.test`]);
  await db.query("INSERT INTO organizations(id,name,country_code,default_currency,environment,firm_kind,created_by) VALUES($1,'S4 test','TW','TWD','live','firm',$2)",[org,user]);
  await db.query("INSERT INTO org_members(org_id,user_id,role,status,is_billing_owner) VALUES($1,$2,'admin','active',true)",[org,user]);
  await db.query("INSERT INTO organizations(id,name,country_code,default_currency,environment,live_org_id) VALUES($1,'S4 sandbox','TW','TWD','sandbox',$2)",[sandbox,org]);
  await db.query("INSERT INTO app.b005_signup_cohorts(user_id,live_org_id) VALUES($1,$2)",[user,org]);
  await db.query("INSERT INTO app.b005_firm_admissions(org_id,signup_user_id) VALUES($1,$2)",[org,user]);
  await db.query("INSERT INTO app.b005_firm_admission_events(org_id,request_id,to_status,executor,reason,authorization_ref) VALUES($1,$2,'pending',session_user,'signup','MGT-159')",[org,randomUUID()]);
  await db.query("UPDATE organizations SET signup_admission_state='pending' WHERE id=$1",[org]);
  return {user,org,sandbox};
}
async function rollback(fn:()=>Promise<void>) {await db.query("BEGIN");try{await fn();}finally{await db.query("ROLLBACK");}}
async function rejectsSql(sql:string,args:unknown[]=[]) {
  await db.query("SAVEPOINT expected_failure");
  await assert.rejects(db.query(sql,args));
  await db.query("ROLLBACK TO SAVEPOINT expected_failure");
}
const enable="SELECT app.b005_enable_firm($1,$2,$3,$4,$5,$6,$7) AS receipt";
const args=(org:string,request=randomUUID(),apply=true)=>[org,request,"pilot admission","Ron words receipt","AC7 receipt","a".repeat(40),apply];

test("MGT-161 AC1: pending blocks kept admin, live/sandbox, pricing/signup flags OFF/ON",async()=>rollback(async()=>{
  const f=await fixture();
  await db.query("SET CONSTRAINTS ALL IMMEDIATE");
  assert.equal((await db.query("SELECT signup_admission_state FROM organizations WHERE id=$1",[f.sandbox])).rows[0].signup_admission_state,null);
  for(const on of [false,true]) {
    await db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',$1::boolean,'allowed_org_ids',jsonb_build_array($2::text)) WHERE key IN ('pricing_trial','brand_v3_signup')",[on,f.org]);
    for(const org of [f.org,f.sandbox]) assert.equal((await db.query("SELECT app.b056_member_paused($1,$2) AS blocked",[org,f.user])).rows[0].blocked,true);
    assert.equal(await resolveStaffOrg(db,f.user,f.org,null),null);
  }
  // Metadata inaccessible to the gate: temporarily rename both provenance sources.
  await db.query("ALTER TABLE app.b005_firm_admissions RENAME TO b005_hidden_admissions");
  await db.query("ALTER TABLE app.b005_signup_cohorts RENAME TO b005_hidden_cohorts");
  assert.equal((await db.query("SELECT app.b056_member_paused($1,$2) AS blocked",[f.org,f.user])).rows[0].blocked,true);
}));

test("MGT-161: owner enable is dry-run by default, atomic and idempotent; no revert",async()=>rollback(async()=>{
  const f=await fixture(),request=randomUUID();
  assert.equal((await db.query(enable,args(f.org,request,false))).rows[0].receipt.dryRun,true);
  assert.equal((await db.query("SELECT signup_admission_state FROM organizations WHERE id=$1",[f.org])).rows[0].signup_admission_state,"pending");
  const first=(await db.query(enable,args(f.org,request))).rows[0].receipt;
  assert.equal(first.status,"enabled");
  assert.deepEqual((await db.query(enable,args(f.org,request))).rows[0].receipt,first);
  assert.equal((await db.query(enable,args(f.org))).rows[0].receipt.eventId,first.eventId);
  await db.query("SET CONSTRAINTS ALL IMMEDIATE");
  assert.equal((await db.query("SELECT count(*)::int AS n FROM app.b005_firm_admission_events WHERE org_id=$1",[f.org])).rows[0].n,2);
  await rejectsSql("UPDATE organizations SET signup_admission_state='pending' WHERE id=$1",[f.org]);
  await rejectsSql(enable,[f.org,request,"different","Ron words receipt","AC7 receipt","a".repeat(40),true]);
  for(const index of [2,3,4,5]) {const bad=args(f.org);bad[index]="";await rejectsSql(enable,bad);}
}));

test("MGT-159 AC2: service role cannot mutate admission column or invoke enable, events immutable",async()=>rollback(async()=>{
  const f=await fixture();
  for(const role of ["anon","authenticated","service_role"]) {
    assert.equal((await db.query("SELECT has_function_privilege($1,'app.b005_enable_firm(uuid,uuid,text,text,text,text,boolean)','EXECUTE') AS allowed",[role])).rows[0].allowed,false);
    await db.query("SAVEPOINT role_probe");
    await db.query(`SET LOCAL ROLE ${role}`);
    await assert.rejects(db.query(enable,args(f.org)));
    await db.query("ROLLBACK TO SAVEPOINT role_probe");
  }
  await db.query("SAVEPOINT column_probe");
  // Spec-Change: .s4-ref/S4A-AMENDMENTS.md code review fix. Reach the trigger, not the table ACL.
  await db.query("GRANT SELECT, UPDATE ON public.organizations TO service_role");
  await db.query("SET LOCAL ROLE service_role");
  await assert.rejects(db.query("UPDATE organizations SET signup_admission_state='enabled' WHERE id=$1",[f.org]), {code:"42501",message:"admission owner required"});
  await db.query("ROLLBACK TO SAVEPOINT column_probe");
  await rejectsSql("UPDATE app.b005_firm_admission_events SET reason='rewrite' WHERE org_id=$1",[f.org]);
  await rejectsSql("DELETE FROM app.b005_firm_admission_events WHERE org_id=$1",[f.org]);
}));

test("MGT-159 AC2: deferred pairing rejects missing live admission; sandbox state is not authority",async()=>rollback(async()=>{
  const f=await fixture();await db.query("SET CONSTRAINTS ALL IMMEDIATE");
  await rejectsSql("UPDATE app.b005_signup_cohorts SET live_org_id=NULL WHERE user_id=$1",[f.user]);
  await rejectsSql("DELETE FROM app.b005_signup_cohorts WHERE user_id=$1",[f.user]);
  const other=randomUUID();
  await db.query("INSERT INTO auth.users(id,email) VALUES($1,$2)",[other,`${other}@example.test`]);
  await rejectsSql("UPDATE app.b005_signup_cohorts SET user_id=$2 WHERE user_id=$1",[f.user,other]);
  await rejectsSql("UPDATE app.b005_firm_admissions SET signup_user_id=$2 WHERE org_id=$1",[f.org,other]);
  await db.query("UPDATE organizations SET signup_admission_state='pending' WHERE id=$1",[f.sandbox]);
  await rejectsSql("UPDATE organizations SET signup_admission_state=NULL WHERE id=$1",[f.org]);
}));

test("MGT-159 MAJOR-1: core legacy create rejects cohort on OFF, ON; v3 requires cohort",async()=>rollback(async()=>{
  const f=await fixture();
  for(const on of [false,true]) {
    await db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',$1::boolean) WHERE key='brand_v3_signup'",[on]);
    await assert.rejects(guardSignupUser(db,f.user,false));
  }
  assert.equal(await guardSignupUser(db,f.user,true),f.org);
}));

test("MGT-159 lock: enrollment and both creates serialize even without an existing cohort",async()=>{
  const user=randomUUID();const other=new Client({connectionString:process.env.DATABASE_URL});await other.connect();
  await db.query("BEGIN");await other.query("BEGIN");
  try {
    await lockSignupUser(db,user);
    // Exact shared key, independent of auth.users row existence.
    const result=await other.query("SELECT pg_try_advisory_xact_lock(hashtextextended('b005/signup-user/'||$1::uuid::text,0)) AS acquired",[user]);
    assert.equal(result.rows[0].acquired,false);
    await db.query("ROLLBACK");await lockSignupUser(other,user);
  } finally {await db.query("ROLLBACK");await other.query("ROLLBACK");await other.end();}
});

test("MGT-159 AC1/4: real core signup, wrong-password retry, 60m expiry, change-email invalidation and one pending firm",{timeout:180000},async()=>{
  const {startSignup,confirmSignupToken,createFirm,changeSignupEmail}=await import('./signup');
  const saved={SUPABASE_URL:process.env.SUPABASE_URL,NEXT_PUBLIC_SUPABASE_URL:process.env.NEXT_PUBLIC_SUPABASE_URL,CONDOLA_ENV:process.env.CONDOLA_ENV};
  delete process.env.SUPABASE_URL;delete process.env.NEXT_PUBLIC_SUPABASE_URL;delete process.env.CONDOLA_ENV;
  const previous=(await db.query("SELECT value FROM platform_settings WHERE key='brand_v3_signup'")).rows[0].value;
  try {
    await db.query("UPDATE platform_settings SET value='{\"enabled\":true}' WHERE key='brand_v3_signup'");
    const email=`s4-${randomUUID()}@example.test`,next=`s4-${randomUUID()}@example.test`;
    const input={email,password:'Fresh1234',confirm:'Fresh1234',partnerCode:'',origin:'http://127.0.0.1:43123',meta:{ip:'127.0.0.1',ua:'S4 integration'},consent:true,v3:true};
    const first=await startSignup(input);assert.ok(first.ok&&first.status==='verify'&&first.devToken);if(!first.ok||first.status!=='verify'||!first.devToken)throw Error('local token expected');
    const user=(await db.query("SELECT id::text FROM auth.users WHERE email=$1",[email])).rows[0].id;
    const ttl=(await db.query("SELECT extract(epoch FROM (expires_at-created_at))::int AS seconds FROM signup_verifications WHERE user_id=$1 AND used_at IS NULL",[user])).rows[0].seconds;
    assert.equal(ttl,3600);
    // Another password for a sign-up nobody confirmed yet: the page of a new address, and nothing of the account changes.
    const stored=async()=>(await db.query("SELECT encrypted_password FROM auth.users WHERE id=$1",[user])).rows[0].encrypted_password,before=await stored();
    const other=await startSignup({...input,password:'Wrong1234',confirm:'Wrong1234'});assert.ok(other.ok&&other.status==='verify');
    assert.equal(await stored(),before);
    assert.equal((await startSignup({...input,v3:false})).ok,false);
    const changed=await changeSignupEmail({currentEmail:email,nextEmail:next,password:'Fresh1234',origin:input.origin});assert.ok(changed.ok&&changed.devToken);if(!changed.ok||!changed.devToken)throw Error('changed token expected');
    assert.equal((await confirmSignupToken(first.devToken,input.meta,first.proof)).ok,false);
    assert.equal((await confirmSignupToken(changed.devToken,input.meta,first.proof)).ok,true);
    assert.equal((await confirmSignupToken(changed.devToken,input.meta,first.proof)).ok,false);
    const firm={userId:user,email:next,kind:'firm',name:`S4 ${randomUUID()}`,contactName:'Tester',phone:'0912345678',partnerCode:'',country:'TW',v3:true};
    assert.equal((await createFirm({...firm,kind:'self'})).ok,false);
    const result=await createFirm(firm);assert.ok(result.ok);if(!result.ok)throw Error('firm expected');
    const retry=await createFirm(firm);assert.ok(retry.ok);if(retry.ok)assert.equal(retry.orgId,result.orgId);
    const rows=(await db.query("SELECT id::text,signup_admission_state,feature_flags FROM organizations WHERE id=$1 OR live_org_id=$1",[result.orgId])).rows;
    assert.equal(rows.length,2);for(const row of rows){assert.equal(row.feature_flags.brand_v2,true);assert.equal(row.feature_flags.brand_v3,true);assert.equal(row.signup_admission_state,row.id===result.orgId?'pending':null);}
    await db.query("UPDATE platform_settings SET value='{\"enabled\":false}' WHERE key='brand_v3_signup'");
    assert.equal((await createFirm({...firm,v3:false})).ok,false);
  } finally {
    await db.query("UPDATE platform_settings SET value=$1::jsonb WHERE key='brand_v3_signup'",[JSON.stringify(previous)]);
    for(const [key,value] of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
  }
});

test("MGT-159 MAJOR-1: barrier-controlled legacy/enrollment race in both lock orders",{timeout:30000},async()=>{
  const previous=(await db.query("SELECT value FROM platform_settings WHERE key='brand_v3_signup'")).rows[0].value;
  const other=new Client({connectionString:process.env.DATABASE_URL});await other.connect();
  try {
    for(const first of ['legacy','enroll'] as const){
      const user=randomUUID();await db.query("INSERT INTO auth.users(id,email,email_confirmed_at) VALUES($1,$2,now())",[user,`${user}@example.test`]);
      await db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',$1::boolean) WHERE key='brand_v3_signup'",[first==='enroll']);
      await db.query("BEGIN");await other.query("BEGIN");
      await guardSignupUser(db,user,first==='enroll',first==='enroll');
      // Second connection signals that its lock attempt has started, then blocks on the shared key.
      let released=false;
      const waiting=lockSignupUser(other,user).then(()=>{released=true;});
      const blocked=await otherWaiter(db,other);
      assert.equal(blocked,true);assert.equal(released,false);
      if(first==='legacy'){
        const org=randomUUID();await db.query("INSERT INTO organizations(id,name,country_code,default_currency,created_by,environment) VALUES($1,'Legacy race','TW','TWD',$2,'live')",[org,user]);
        await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')",[org,user]);
      }
      await db.query("COMMIT");await waiting;
      await other.query("ROLLBACK");
      await db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',$1::boolean) WHERE key='brand_v3_signup'",[first==='legacy']);
      await other.query("BEGIN");
      await assert.rejects(guardSignupUser(other,user,first==='legacy',first==='legacy'));
      await other.query("ROLLBACK");
    }
  } finally {
    await db.query("ROLLBACK");await other.query("ROLLBACK");await other.end();
    await db.query("UPDATE platform_settings SET value=$1::jsonb WHERE key='brand_v3_signup'",[JSON.stringify(previous)]);
  }
});
async function otherWaiter(owner:Client,other:Client):Promise<boolean>{
  // pg connection backend PID is public metadata, not an authentication credential.
  const pid=(other as Client & {processID:number}).processID;
  for(let i=0;i<100;i++){
    const row=(await owner.query("SELECT wait_event_type='Lock' AS blocked FROM pg_stat_activity WHERE pid=$1",[pid])).rows[0];
    if(row?.blocked)return true;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  return false;
}

test("MGT-159 AC4: provider updated/mail failed, timeout/retry reconciliation, concurrent confirmation",{timeout:90000},async()=>{
  const {startSignup,changeSignupEmail,confirmSignupToken}=await import('./signup');
  const keys=['SUPABASE_URL','NEXT_PUBLIC_SUPABASE_URL','SUPABASE_SERVICE_ROLE_KEY','SUPABASE_ANON_KEY','SIGNUP_MAIL_VIA','CONDOLA_ENV'] as const;
  const saved=Object.fromEntries(keys.map(k=>[k,process.env[k]])),fetchBefore=globalThis.fetch;
  const previous=(await db.query("SELECT value FROM platform_settings WHERE key='brand_v3_signup'")).rows[0].value;
  try{
    await db.query("UPDATE platform_settings SET value='{\"enabled\":true}' WHERE key='brand_v3_signup'");
    for(const mode of ['mail-failed','timeout','confirmation-wins'] as const){
      for(const k of keys)delete process.env[k];
      const email=`s4-provider-${randomUUID()}@example.test`,next=`s4-next-${randomUUID()}@example.test`;
      const meta={ip:'127.0.0.1',ua:'S4 synthetic provider'};
      const started=await startSignup({email,password:'Fresh1234',confirm:'Fresh1234',partnerCode:'',origin:'http://127.0.0.1:43123',meta,consent:true,v3:true});
      assert.ok(started.ok&&started.status==='verify'&&started.devToken);if(!started.ok||started.status!=='verify'||!started.devToken)throw Error('local token expected');
      const user=(await db.query("SELECT id::text FROM auth.users WHERE email=$1",[email])).rows[0].id;
      process.env.SUPABASE_URL='https://example.invalid';process.env.SUPABASE_SERVICE_ROLE_KEY='synthetic';process.env.SUPABASE_ANON_KEY='synthetic';process.env.SIGNUP_MAIL_VIA='supabase';
      process.env.CONDOLA_ENV='production'; // Production has no address list. GoTrue is mocked.
      let puts=0,resends=0;
      globalThis.fetch=async(url,init)=>{
        const path=new URL(String(url)).pathname;
        if(path===`/auth/v1/admin/users/${user}`){
          if(init?.method==='PUT'){
            puts++;await db.query("UPDATE auth.users SET email=$2,email_confirmed_at=$3 WHERE id=$1",[user,next,mode==='confirmation-wins'?new Date():null]);
            if(mode==='timeout')throw Error('synthetic ambiguous outcome');
            return new Response('{}',{status:200});
          }
          const row=(await db.query("SELECT id::text,email,email_confirmed_at FROM auth.users WHERE id=$1",[user])).rows[0];
          return Response.json(row);
        }
        if(path==='/auth/v1/resend'){resends++;return new Response('{}',{status:503});}
        throw Error('unexpected synthetic provider request');
      };
      const input={currentEmail:email,nextEmail:next,password:'Fresh1234',origin:'http://127.0.0.1:43123'};
      const changed=await changeSignupEmail(input);
      assert.equal((await confirmSignupToken(started.devToken,meta)).ok,false);
      assert.equal(puts,1);
      if(mode==='confirmation-wins'){assert.equal(changed.ok,false);assert.equal(resends,0);}
      else{
        assert.ok(changed.ok&&changed.mail==='failed');
        const retried=await changeSignupEmail(input);
        assert.ok(retried.ok&&retried.mail==='failed');
        assert.equal(puts,1,'retry must reconcile current identity, not repeat the remote update');
        assert.equal(resends,mode==='timeout'?1:2,'unknown outcome never automatically resends');
      }
    }
  }finally{
    globalThis.fetch=fetchBefore;
    for(const k of keys){if(saved[k]===undefined)delete process.env[k];else process.env[k]=saved[k];}
    await db.query("UPDATE platform_settings SET value=$1::jsonb WHERE key='brand_v3_signup'",[JSON.stringify(previous)]);
  }
});

test("MGT-159 AC2: every staff role denied by shared SQL helpers; enable does not bypass trial",async()=>rollback(async()=>{
  const f=await fixture();
  for(const role of ['admin','manager','accountant','maintenance']){
    const user=randomUUID();await db.query("INSERT INTO auth.users(id,email) VALUES($1,$2)",[user,`${user}@example.test`]);
    for(const org of [f.org,f.sandbox]){
      await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3,'active')",[org,user,role]);
      await db.query("SELECT set_config('request.jwt.claim.sub',$1,true)",[user]);
      const denied=(await db.query("SELECT app.is_member($1) AS member,app.has_role($1,ARRAY[$2]::org_role[]) AS role",[org,role])).rows[0];
      assert.equal(denied.member,false);assert.equal(denied.role,false);
    }
  }
  await db.query("SELECT set_config('request.jwt.claim.sub','',true)");
  const config=(await db.query("SELECT proowner=(SELECT relowner FROM pg_class WHERE oid='public.organizations'::regclass) AS owned,prosecdef,proconfig FROM pg_proc WHERE oid='app.b005_enable_firm(uuid,uuid,text,text,text,text,boolean)'::regprocedure")).rows[0];
  assert.equal(config.owned,true);assert.equal(config.prosecdef,true);assert.deepEqual(config.proconfig,['search_path=pg_catalog, pg_temp']);
  await db.query("UPDATE platform_settings SET value='{\"enabled\":false}' WHERE key='pricing_trial'");
  await db.query(enable,args(f.org));
  assert.equal((await db.query("SELECT app.b056_member_paused($1,$2) AS blocked",[f.org,f.user])).rows[0].blocked,false);
  // Existing trial behavior is covered by b056-pause.integration.test.ts; no trial field is modified by enable.
  assert.equal((await db.query("SELECT count(*)::int AS n FROM app.b056_org_trials WHERE org_id=$1",[f.org])).rows[0].n,0);
}));

// Spec-Change: .s4-ref/S4A-AMENDMENTS.md, DB fix r1 (MGT-159 AC2).
test("MGT-159 AC2: legacy live/sandbox lifecycle ignores unrelated reset orphans, OFF and ON", async()=>rollback(async()=>{
  const stale=await fixture();
  await db.query("SET CONSTRAINTS ALL IMMEDIATE");
  // Reproduce the former seed wipe: public parents deleted with triggers disabled,
  // private provenance retained. This bypass is confined to a rolled-back fixture.
  await db.query("SET LOCAL session_replication_role=replica");
  await db.query("DELETE FROM organizations WHERE id=ANY($1::uuid[])",[[stale.sandbox,stale.org]]);
  await db.query("SET LOCAL session_replication_role=origin");
  for(const on of [false,true]) {
    await db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',$1::boolean) WHERE key='brand_v3_signup'",[on]);
    const user=randomUUID(),org=randomUUID();
    await db.query("INSERT INTO auth.users(id,email) VALUES($1,$2)",[user,`${user}@example.test`]);
    await db.query("INSERT INTO organizations(id,name,country_code,default_currency,environment,created_by) VALUES($1,'Legacy lifecycle','TW','TWD','live',$2)",[org,user]);
    await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active') ON CONFLICT(org_id,user_id) DO NOTHING",[org,user]);
    const sandbox=await insertSandboxOrg(db,org,user);
    await db.query("UPDATE organizations SET name=name || ' updated' WHERE id=ANY($1::uuid[])",[[org,sandbox]]);
    const rows=(await db.query("SELECT signup_admission_state FROM organizations WHERE id=ANY($1::uuid[])",[[org,sandbox]])).rows;
    assert.equal(rows.length,2);assert.ok(rows.every(row=>row.signup_admission_state===null));
    assert.ok(await resolveStaffOrg(db,user,org,'live'));
    assert.equal((await resolveStaffOrg(db,user,org,'sandbox'))?.orgId,sandbox);
    await db.query("DELETE FROM org_members WHERE org_id=ANY($1::uuid[])",[[org,sandbox]]);
    await db.query("DELETE FROM organizations WHERE id=$1",[sandbox]);
    await db.query("DELETE FROM organizations WHERE id=$1",[org]);
    await db.query("SET CONSTRAINTS ALL IMMEDIATE");
  }
}));


test("MGT-159 AC2: INSERT admission guard rejects non-owner pending and direct enabled",async()=>rollback(async()=>{
  await db.query("SAVEPOINT insert_probe");
  await db.query("GRANT INSERT ON public.organizations TO service_role");
  await db.query("SET LOCAL ROLE service_role");
  await assert.rejects(db.query("INSERT INTO organizations(id,name,country_code,default_currency,signup_admission_state) VALUES($1,'probe','TW','TWD','pending')",[randomUUID()]),{code:"42501",message:"admission owner required"});
  await db.query("ROLLBACK TO SAVEPOINT insert_probe");
  await assert.rejects(db.query("INSERT INTO organizations(id,name,country_code,default_currency,signup_admission_state) VALUES($1,'probe','TW','TWD','enabled')",[randomUUID()]),{code:"23514",message:"invalid admission transition"});
}));

test("MGT-159 AC2: tenant, removed, malformed and pending cookies preserve another active firm",async()=>rollback(async()=>{
  const f=await fixture(),active=randomUUID(),tenant=randomUUID(),removed=randomUUID();
  for(const id of [active,tenant,removed])await db.query("INSERT INTO organizations(id,name,country_code,default_currency) VALUES($1,'other','TW','TWD')",[id]);
  await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')",[active,f.user]);
  // Tenant-only portal membership has no org_members row; removed membership has no eligible row either.
  for(const on of [false,true]) {
    await db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',$1::boolean) WHERE key='brand_v3_signup'",[on]);
    for(const cookie of [tenant,removed,'not-a-uuid',f.org,active,null]) {
      assert.equal((await resolveStaffOrg(db,f.user,cookie,null))?.orgId,active);
    }
    assert.equal((await db.query("SELECT app.b056_member_paused($1,$2) AS blocked",[f.org,f.user])).rows[0].blocked,true);
  }
}));

// Spec-Change: .s4-ref/S4A-AMENDMENTS.md, Deferred trigger fix.
for (const operation of ['INSERT', 'UPDATE', 'DELETE'] as const) {
  test(`MGT-159 AC2: legacy ${operation} does not queue admission events before organizations DDL`,async()=>rollback(async()=>{
    const org=randomUUID();
    await db.query("INSERT INTO public.organizations(id,name,country_code,default_currency) VALUES($1,'Legacy DDL','TW','TWD')",[org]);
    if(operation!=='INSERT') {
      // Flush setup only, then restore deferred mode before the write under test.
      await db.query("SET CONSTRAINTS ALL IMMEDIATE");
      await db.query("SET CONSTRAINTS ALL DEFERRED");
      if(operation==='UPDATE') await db.query("UPDATE public.organizations SET name='Legacy updated' WHERE id=$1",[org]);
      else await db.query("DELETE FROM public.organizations WHERE id=$1",[org]);
    }
    await db.query("ALTER TABLE public.organizations ADD COLUMN b005_legacy_ddl_probe boolean");
    // rollback() removes both fixture and column; no constraint flush before DDL.
  }));
}

test("MGT-159 AC2: admitted org update still queues a deferred event and rejects inconsistent COMMIT",async()=>rollback(async()=>{
  const f=await fixture();
  await db.query("SET CONSTRAINTS ALL IMMEDIATE");
  await db.query("SET CONSTRAINTS ALL DEFERRED");
  await db.query("UPDATE public.organizations SET name='Admitted updated' WHERE id=$1",[f.org]);
  await db.query("SAVEPOINT admitted_ddl");
  await assert.rejects(db.query("ALTER TABLE public.organizations ADD COLUMN b005_admitted_ddl_probe boolean"),{
    code:"55006",message:'cannot ALTER TABLE "organizations" because it has pending trigger events',
  });
  await db.query("ROLLBACK TO SAVEPOINT admitted_ddl");
  // The owner transition guard permits this write; only deferred provenance
  // validation rejects the missing enable event at the actual COMMIT boundary.
  await db.query("UPDATE public.organizations SET signup_admission_state='enabled' WHERE id=$1",[f.org]);
  await assert.rejects(db.query("COMMIT"),{code:"23514",message:"inconsistent signup admission"});
}));
