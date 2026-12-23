import assert from "node:assert/strict";
import test from "node:test";
import {readFileSync} from "node:fs";
import {rejectReport} from "./b169-reject";
import {brandPayConfirm} from "./b057-pay-confirm";
import {approveMatch,confirmPayment,recordPayment} from "./domain";
import {recordingQuestion} from "./recording-question";
import {decideBankMatch,importBankFile} from "./bank-matching";
import type {Session} from "./types";
import {randomUUID} from "node:crypto";
import {Client} from "pg";
import {USERS} from "./ids";
import {cloneTestDatabase} from "./test-database-clone";
import {disposableDbUrl} from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL,process.env.CONDOLA_RLS_DISPOSABLE);
let clone:Awaited<ReturnType<typeof cloneTestDatabase>>;
let db:Client;
test.before(async()=>{clone=await cloneTestDatabase();db=new Client({connectionString:clone.url});await db.connect();});
test.after(async()=>{try{await db?.end();}finally{await clone?.cleanup();}});
const id=()=>randomUUID();
const denied=(error:unknown)=>(error as {code?:string}).code==="42501";
const immutable=(error:unknown)=>(error as {code?:string}).code==="55000";
const flagKey="mgt176_payee_s1";

// Standalone base proof: use the existing payee gateway as the observable result.
 // The only conditional is the presence of the new settings writer. On base it
 // cannot write a setting, so the same unpaid bill still uses company payee.
test("MGT-176 unpaid bill follows the current owner account",async()=>{
 await db.query("BEGIN");
 const org=id(),property=id(),unit=id(),lease=id(),owner=id(),tenant=id(),company=id(),account=id(),adminSession=id(),tenantSession=id();
 const q=(sql:string,args:unknown[]=[])=>db.query(sql,args);
 try{
   await q("INSERT INTO organizations(id,name,country_code,default_currency,environment,feature_flags) VALUES($1,'Red proof fixture','TW','TWD','live',jsonb_build_object('payee_details',true,'mgt176_payee_s1',true))",[org]);
   await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')",[org,USERS.admin]);
   await q("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour'),($4,$5,$6,clock_timestamp()+interval '1 hour')",[adminSession,USERS.admin,id(),tenantSession,USERS.tenant,id()]);
   await q("INSERT INTO contacts(id,org_id,user_id,display_name,is_owner,is_tenant) VALUES($1,$3,$4,'Synthetic owner',true,false),($2,$3,$5,'Synthetic tenant',false,true)",[owner,tenant,org,USERS.owner,USERS.tenant]);
   await q("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Synthetic property','TW','TWD','Asia/Taipei')",[property,org]);
   await q("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'Synthetic unit')",[unit,org,property]);
   await q("INSERT INTO property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary,effective_from) VALUES($1,$2,$3,10000,true,current_date-365)",[org,property,owner]);
   await q("INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$4,$4,'active',current_date-60,current_date+365,'TWD',100000)",[lease,org,property,unit]);
   await q("INSERT INTO lease_parties(org_id,lease_id,contact_id) VALUES($1,$2,$3)",[org,lease,tenant]);
   await q("INSERT INTO bank_accounts(id,org_id,nickname,holder_name,bank_name,bank_code,branch_code,country_code,currency,is_default_payee,owner_contact_id) VALUES($1,$3,'Synthetic company','Synthetic company','Synthetic bank','013','1234','TW','TWD',true,NULL),($2,$3,'Synthetic owner','Synthetic owner','Synthetic bank','013','1234','TW','TWD',false,$4)",[company,account,org,owner]);
   await q("INSERT INTO payee_account_numbers(org_id,bank_account_id,account_number) VALUES($1,$2,'0000011111'),($1,$3,'0000054321')",[org,company,account]);
   for(const key of ["payee_details",flagKey])await q("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text),'expires_at','2027-02-01T07:59:59Z')) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",[key,org]);
   const m=(await q("SELECT (date_trunc('month',clock_timestamp() AT TIME ZONE 'Asia/Taipei')+interval '1 month')::date::text m")).rows[0].m;
   const invoice=(await q("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,issue_date,due_date,period_start,status) VALUES($1,$2,$3,$4,'TWD',$5::date,$5::date+4,$5::date,'open') RETURNING id",[org,property,lease,id(),m])).rows[0].id;
   await q("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',100000,100000)",[org,invoice]);
   const present=(await q("SELECT to_regprocedure('app.m176_gateway(uuid,uuid,text,uuid,text,text,text,uuid,jsonb)') IS NOT NULL ok")).rows[0].ok;
   let saved;
   if(present){
     await q("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)",[USERS.admin,org]);
     saved=(await q("SELECT app.m176_gateway($1,$1,'live',$2,'staff','save','owner',$3,$4::jsonb) result",[org,adminSession,owner,JSON.stringify({mode:"owner",accountId:account,version:null,confirmed:true})])).rows[0].result;
   }
   const payee=(await q("SELECT app.payee_gateway($1,$2,$3,'live',$4,'tenant',$5,'{}') result",[tenantSession,USERS.tenant,org,id(),lease])).rows[0].result;
   assert.equal(payee.data?.account?.id,account,"MGT-176 unpaid bill follows the current owner account");
   assert.equal(saved?.status,"ok");
   assert.equal(payee.data.account.owner_contact_id,"owner");
 }finally{await q("ROLLBACK");}
});

test("MGT-176 AC1–AC10: disposable DB current account, tenant scope, role admission, co-owned selection, immutable history and flag OFF",async t=>{
 await db.query("BEGIN");
 const org=id(), property=id(), unit=id(), lease=id(), ownerA=id(),ownerB=id(), tenant=id(), companyAccount=id();
 const sessions=new Map<string,string>();
 const q=(sql:string,args:unknown[]=[])=>db.query(sql,args);
 const flag=async(on:boolean,expiry="2027-02-01T07:59:59Z")=>{
   await q("UPDATE platform_settings SET value=$2::jsonb WHERE key=$1",[flagKey,JSON.stringify({enabled:on,allowed_org_ids:on?[org]:[],expires_at:expiry})]);
   await q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1",[org,flagKey,on]);
 };
 async function gateway(user:string,persona:string,op:string,kind:string,target:string|null,body:object={},asOrg=org,pin=asOrg){
   await q("SAVEPOINT m176_command");
   try{
     await q("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)",[user,pin]);
     await q("SET LOCAL ROLE service_role");
     const r=(await q("SELECT app.m176_gateway($1,$1,'live',$2,$3,$4,$5,$6,$7::jsonb) AS result",[asOrg,sessions.get(user),persona,op,kind,target,JSON.stringify(body)])).rows[0].result;
     await q("RESET ROLE");await q("RELEASE SAVEPOINT m176_command");return r;
   }catch(error){await q("ROLLBACK TO SAVEPOINT m176_command");await q("RELEASE SAVEPOINT m176_command");throw error;}
 }
 async function rejected(sql:string,args:unknown[],check:(e:unknown)=>boolean,role?: "authenticated"|"anon"|"service_role"){
   await q("SAVEPOINT m176_denial");
   try{
     if(role)await q("SET LOCAL ROLE "+role);
     await assert.rejects(q(sql,args),check,role ? `${role}: ${sql}` : sql);
   }finally{await q("ROLLBACK TO SAVEPOINT m176_denial");await q("RELEASE SAVEPOINT m176_denial");}
 }
 async function scoped(name:string,run:()=>Promise<void>){
   await t.test(name,async()=>{
     await q("SAVEPOINT m176_subtest");
     try {await run();await q("RELEASE SAVEPOINT m176_subtest");}
     catch(error){await q("ROLLBACK TO SAVEPOINT m176_subtest");await q("RELEASE SAVEPOINT m176_subtest");throw error;}
   });
 }
 const bankGate=async(user:string=USERS.tenant,target:string=lease)=>(await q("SELECT app.payee_gateway($1,$2,$3,'live',$4,'tenant',$5,'{}') result",[sessions.get(user),user,org,id(),target])).rows[0].result;
 const payeeFlag=async(on:boolean)=>{
   await q("UPDATE platform_settings SET value=jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='payee_details'",[org,on]);
   await q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('payee_details',$2::boolean) WHERE id=$1",[org,on]);
 };
 async function fingerprint(){
   const tables=(await q("SELECT format('%I.%I',n.nspname,c.relname) name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='r' AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg\\_%' ORDER BY 1")).rows;
   const out=new Map<string,string>();
   for(const {name} of tables){const r=(await q('SELECT count(*)::int n,md5(string_agg(x::text,chr(10) ORDER BY x::text)) h FROM ONLY '+name+' x')).rows[0];out.set(name,r.n+":"+r.h);}
   return out;
 }
 const diff=(before:Map<string,string>,after:Map<string,string>)=>[...after.keys()].filter(k=>before.get(k)!==after.get(k));
 const noticeCount=async()=>(await q("SELECT count(*)::int n FROM app.b028_center_events WHERE org_id=$1 AND kind='m176_payee_changed'",[org])).rows[0].n;
 const add=(user:string,persona:string,target:string,n:string)=>gateway(user,persona,"add","owner",target,{holderName:"Synthetic fixture",bankName:"Synthetic bank",bankCode:"013",branchCode:"1234",accountNumber:n});
 const save=(user:string,persona:string,kind:string,target:string,mode:string,accountId:string|null,version:number|null,confirmed=false)=>gateway(user,persona,"save",kind,target,{mode,accountId,version,confirmed});
 const read=(kind:string,target:string,user=USERS.admin)=>gateway(user,"staff","read",kind,target);
 const portal=(user:string)=>gateway(user,"owner","portal","",null);
 const counts=async()=>(await q("SELECT count(*)::int n FROM app.m176_selections WHERE org_id=$1",[org])).rows[0].n;
 const month=async(offset:number)=>(await q("SELECT (date_trunc('month',clock_timestamp() AT TIME ZONE 'Asia/Taipei')+$1::int*interval '1 month')::date::text AS month",[offset])).rows[0].month;
 async function bill(offset:number,leaseId:string=lease,propertyId:string=property){
   const m=await month(offset);
   const inv=(await q("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,issue_date,due_date,period_start,status) VALUES($1,$2,$3,$4,'TWD',$5::date,$5::date+4,$5::date,'open') RETURNING id",[org,propertyId,leaseId,id(),m])).rows[0].id;
   await q("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',100000,100000)",[org,inv]);
   return inv;
 }
 async function report(leaseId:string=lease,propertyId:string=property){
   return (await q("INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by) VALUES($1,$2,$3,$4,'TWD',1000,current_date,'bank_transfer','submitted','tenant_portal',$5) RETURNING id",[org,propertyId,leaseId,tenant,USERS.tenant])).rows[0].id;
 }
 try{
   await q("INSERT INTO organizations(id,name,country_code,default_currency,environment,feature_flags) VALUES($1,'Synthetic M176','TW','TWD','live','{}')",[org]);
   for(const [user,role] of [[USERS.admin,"admin"],[USERS.manager,"manager"],[USERS.accountant,"accountant"],[USERS.maintenance,"maintenance"]]){
     await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3::org_role,'active')",[org,user,role]);
   }
   for(const user of [USERS.admin,USERS.manager,USERS.accountant,USERS.maintenance,USERS.owner,USERS.owner2,USERS.tenant,USERS.tenant2,USERS.coastAdmin]){
     const sid=id();sessions.set(user,sid);await q("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')",[sid,user,id()]);
   }
   await q("INSERT INTO contacts(id,org_id,user_id,display_name,is_owner,is_tenant) VALUES($1,$4,$5,'Synthetic A',true,false),($2,$4,$6,'Synthetic B',true,false),($3,$4,$7,'Synthetic tenant',false,true)",[ownerA,ownerB,tenant,org,USERS.owner,USERS.owner2,USERS.tenant]);
   await q("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Synthetic property','TW','TWD','Asia/Taipei')",[property,org]);
   await q("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'Synthetic unit')",[unit,org,property]);
   await q("INSERT INTO property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary,effective_from) VALUES($1,$2,$3,10000,true,current_date-365)",[org,property,ownerA]);
   await q("INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$4,$4,'active',current_date-30,current_date+365,'TWD',100000)",[lease,org,property,unit]);
   await q("INSERT INTO lease_parties(org_id,lease_id,contact_id) VALUES($1,$2,$3)",[org,lease,tenant]);
   await q("INSERT INTO bank_accounts(id,org_id,nickname,holder_name,bank_name,bank_code,branch_code,country_code,currency,is_default_payee,created_at) VALUES($1,$2,'Synthetic company','Synthetic company','Synthetic bank','013','1234','TW','TWD',true,clock_timestamp()-interval '1 day')",[companyAccount,org]);
   await q("INSERT INTO payee_account_numbers(org_id,bank_account_id,account_number) VALUES($1,$2,'0000011111')",[org,companyAccount]);

   let accountA:string, accountA2:string, accountB:string, oldPayment:string, confirmedPayment:string, nextPayment:string;
   let priorConfirmation:unknown;
   await scoped("AC5/flag OFF: save refused, no M176 writes, original collector path unchanged",async()=>{
     await flag(false);await bill(0);oldPayment=await report();
     confirmedPayment=(await q("INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source,confirmed_by,confirmed_at) VALUES($1,$2,$3,'TWD',100000,current_date,'bank_transfer','confirmed','manager_entry',$4,clock_timestamp()) RETURNING id",[org,property,lease,USERS.admin])).rows[0].id;
     await q("INSERT INTO app.b010_payment_confirmations(org_id,payment_id,actor_user_id,confirmed_via,source,from_status,to_status) VALUES($1,$2,$3,'management','staff_ui','submitted','confirmed')",[org,confirmedPayment,USERS.admin]);
     priorConfirmation=(await q("SELECT to_jsonb(c) AS row FROM app.b010_payment_confirmations c WHERE org_id=$1 AND payment_id=$2",[org,confirmedPayment])).rows[0].row;
     const offBefore=await fingerprint();
     assert.equal((await save(USERS.admin,"staff","owner",ownerA,"company",null,null,true)).status,"disabled");
     assert.deepEqual(diff(offBefore,await fingerprint()),[],"flag OFF save writes nothing");
     assert.equal((await gateway(USERS.admin,"staff","read","owner",ownerA)).status,"disabled");
     assert.equal((await q("SELECT count(*)::int n FROM app.m176_lease_collector($1,$2)",[org,lease])).rows[0].n,0,"no legacy collector row, as on main");
     assert.equal(await counts(),0);
     await q("INSERT INTO app.b010_lease_collectors(org_id,lease_id,collector,owner_contact_id) VALUES($1,$2,'owner',$3)",[org,lease,ownerA]);
     assert.deepEqual((await q("SELECT * FROM app.m176_lease_collector($1,$2)",[org,lease])).rows,[{collector:"owner",owner_contact_id:ownerA}]);
     await q("SAVEPOINT flag_off_collector");
     try{
       await q("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='payment_results_v2'",[org]);
       await q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('payment_results_v2',true) WHERE id=$1",[org]);
       await q("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)",[USERS.admin,org]);
       await q("SET LOCAL ROLE authenticated");
       assert.equal((await q("SELECT app.b010_lock_payment_context($1,$1,'live',$2,$3,'admin') ok",[org,sessions.get(USERS.admin),lease])).rows[0].ok,true);
       assert.deepEqual((await q("SELECT * FROM app.b010_payment_collector($1)",[oldPayment])).rows,[{collector:"owner",owner_contact_id:ownerA}]);
     }finally{await q("ROLLBACK TO SAVEPOINT flag_off_collector");await q("RELEASE SAVEPOINT flag_off_collector");}
     await payeeFlag(true);
     const main=await bankGate();assert.equal(main.ok,true);assert.equal(main.data.account.id,companyAccount);
     await payeeFlag(false);
     const mainMasked=await bankGate();assert.deepEqual(mainMasked.data,{enabled:false,last5:main.data.account.account_last5,account:null});
     await flag(true);
     assert.deepEqual(await bankGate(),mainMasked,"M176 ON masks the current company default before any override");
     await payeeFlag(true);
     assert.deepEqual(await bankGate(),main,"before a change, ON uses the current main payee payload");
     await q("DELETE FROM app.b010_lease_collectors WHERE org_id=$1 AND lease_id=$2",[org,lease]);
     await flag(true,"2000-01-01T00:00:00Z");assert.equal((await gateway(USERS.admin,"staff","read","owner",ownerA)).status,"disabled");
     await flag(true,"invalid");assert.equal((await gateway(USERS.admin,"staff","read","owner",ownerA)).status,"disabled");
     await flag(true);
   });
   await scoped("AC2/4/7/10: no-account state, role-specific masked read, add and required staff confirmation",async()=>{
     const initial=await read("owner",ownerA);assert.deepEqual(initial.accounts,[]);
     assert.equal((await save(USERS.admin,"staff","owner",ownerA,"owner",null,null,true)).status,"forbidden");
     accountA=(await add(USERS.owner,"owner",ownerA,"0000054321")).accountId;
     accountA2=(await add(USERS.owner,"owner",ownerA,"0000020087")).accountId;
     accountB=(await add(USERS.owner2,"owner",ownerB,"0000066120")).accountId;
     assert.ok(accountA&&accountA2&&accountB);
     const accountsBefore=(await q("SELECT count(*)::int n FROM bank_accounts WHERE org_id=$1",[org])).rows[0].n;
     for(const field of ["holderName","bankName"]){
       const body={holderName:"Synthetic fixture",bankName:"Synthetic bank",bankCode:"013",branchCode:"1234",accountNumber:"0000098765",
         [field]:"Synthetic 00000-98765"};
       assert.equal((await gateway(USERS.owner,"owner","add","owner",ownerA,body)).status,"invalid","account numbers are not accepted in ordinary metadata");
     }
     assert.equal((await q("SELECT count(*)::int n FROM bank_accounts WHERE org_id=$1",[org])).rows[0].n,accountsBefore);
     // Independent regression: no owner-level choice has ever been saved.
     await q("SAVEPOINT property_inherit_default");
     try{
       const initialProperty=await read("property",property);
       assert.equal(initialProperty.mode,"inherit");
       assert.equal(initialProperty.version,null);
       assert.equal((await save(USERS.admin,"staff","property",property,"owner",accountA,initialProperty.version,true)).status,"ok");
       assert.equal((await q("SELECT payee_bank_account_id FROM leases WHERE id=$1",[lease])).rows[0].payee_bank_account_id,accountA);
       assert.equal((await bankGate()).data.account.id,accountA);
       const overridden=await read("property",property);
       assert.equal(overridden.resolvedMode,"owner");
       await payeeFlag(false);
       assert.deepEqual((await bankGate()).data,{enabled:false,last5:"54321",account:null},"M176 ON masks only the current lease account");
       await flag(false);
       assert.deepEqual((await bankGate()).data,{enabled:false,last5:"11111",account:null},"M176 OFF preserves the main property-wide mask");
       await flag(true);await payeeFlag(true);
       assert.equal((await save(USERS.admin,"staff","property",property,"inherit",null,overridden.version,true)).status,"ok");
       const inherited=await read("property",property);
       assert.equal(inherited.mode,"inherit");assert.equal(inherited.resolvedMode,"company");
       assert.equal(inherited.previous.id,companyAccount);
       assert.ok(inherited.version>overridden.version,"inherit decision keeps a fresh optimistic version");
       assert.equal((await q("SELECT payee_bank_account_id FROM leases WHERE id=$1",[lease])).rows[0].payee_bank_account_id,null,"main represents company default by a NULL pointer");
       assert.equal((await bankGate()).data.account.id,companyAccount);
       assert.deepEqual((await q("SELECT * FROM app.m176_lease_collector($1,$2)",[org,lease])).rows,[{collector:"management",owner_contact_id:null}]);
       assert.equal((await q("SELECT count(*)::int n FROM app.m176_selections WHERE org_id=$1 AND kind='owner'",[org])).rows[0].n,0);
     }finally{await q("ROLLBACK TO SAVEPOINT property_inherit_default");await q("RELEASE SAVEPOINT property_inherit_default");}

     for(const user of [USERS.manager,USERS.accountant]){
       const r=await read("owner",ownerA,user as typeof USERS.admin);assert.equal(r.status,"ok");assert.equal(r.canEdit,false);
       assert.ok(r.accounts.every((a:{account_number:unknown})=>a.account_number===null));
       assert.equal((await save(user,"staff","owner",ownerA,"owner",accountA,null,true)).status,"forbidden");
     }
     assert.equal((await read("owner",ownerA,USERS.maintenance as typeof USERS.admin)).status,"forbidden");
     assert.equal((await save(USERS.maintenance,"staff","owner",ownerA,"owner",accountA,null,true)).status,"forbidden");
     assert.equal((await save(USERS.admin,"staff","owner",ownerA,"owner",accountA,null)).status,"confirmation_required");
     assert.equal(await counts(),0);
     const sendKeys=readFileSync("ops/flags.yaml","utf8").split(/\n(?=  [a-z0-9_]+:\n)/).slice(1)
       .filter(b=>/line|mail|sms|push|deliver|notif|remind|bell|handoff|invite|send/i.test(b.split("\n")[0])||/\b(LINE|Email|email|SMS|push|deliver(y|ies)|provider delivery|network sender)\b/.test(b.replace(/0 outbound|no outbound|No outbound|zero outbound/g,"")))
       .map(b=>b.match(/^ {2}([a-z0-9_]+):/)![1]).filter(k=>k!==flagKey);
     const baselineFlags=(await q("SELECT feature_flags FROM organizations WHERE id=$1",[org])).rows[0].feature_flags;
     const noticeFlags=[...new Set([...sendKeys,"notification_center_v2","payment_results_v2","brand_v2","brand_v3"])];
     for(const key of noticeFlags){
       await q("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text),'expires_at','2099-01-01T00:00:00Z')) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",[key,org]);
     }
     // Brand v3 requires v2 in the same org row, including during teardown.
     await q("UPDATE organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1",[org,JSON.stringify(Object.fromEntries(noticeFlags.map(key=>[key,true])))]);
     await flag(true);
     const before=await fingerprint();
     assert.equal((await save(USERS.admin,"staff","owner",ownerA,"owner",accountA,null,true)).status,"ok");
     const changed=diff(before,await fingerprint());
     assert.deepEqual(changed.filter(k=>!["app.m176_selections","app.m176_lease_changes","public.leases","public.audit_log","app.b028_center_events","app.b028_center_recipients"].includes(k)),[],"every queue/delivery/outbound and unrelated table unchanged with send flags ON");
     assert.equal(await noticeCount(),1);
     assert.deepEqual((await q("SELECT r.persona,r.principal_user_id,r.contact_id FROM app.b028_center_recipients r JOIN app.b028_center_events e ON e.org_id=r.org_id AND e.id=r.event_id WHERE r.org_id=$1 AND e.kind='m176_payee_changed'",[org])).rows,[{persona:"owner",principal_user_id:USERS.owner,contact_id:ownerA}]);
     await q("SET CONSTRAINTS app.b028_center_source_valid IMMEDIATE");await q("SET CONSTRAINTS app.b028_center_source_valid DEFERRED");
     const center=async(user:string,mark:string|null)=>(await q("SELECT recipient_id,kind,read_at,dest_kind FROM app.b064_center_session($1,$1,'live',$2,'owner',NULL,$3,NULL)",[org,sessions.get(user),mark])).rows;
     await q("SELECT set_config('request.jwt.claim.sub',$1,true)",[USERS.owner]);
     const unread=(await center(USERS.owner,null)).find(r=>r.kind==='m176_payee_changed');assert.ok(unread);assert.equal(unread.read_at,null);
     const opened=(await center(USERS.owner,unread.recipient_id))[0];assert.equal(opened.dest_kind,"payee");assert.ok(opened.read_at);
     await q("SET CONSTRAINTS app.b028_center_mark_commit IMMEDIATE");await q("SET CONSTRAINTS app.b028_center_mark_commit DEFERRED");
     await q("SELECT set_config('request.jwt.claim.sub',$1,true)",[USERS.owner2]);
     assert.deepEqual(await center(USERS.owner2,unread.recipient_id),[]);
     // Restore the entire org flag snapshot atomically. Keep the platform
     // fixtures for later explicit payment_results_v2 org-flag scenarios.
     await q("UPDATE organizations SET feature_flags=$2::jsonb WHERE id=$1",[org,JSON.stringify(baselineFlags)]);
     await payeeFlag(true);
     const r=await read("owner",ownerA);assert.match(r.latest,/管理員.*於 \d{4}-\d{2}-\d{2} \d{2}:\d{2} 修改了匯款帳戶（末碼 11111 → 54321）/);
     assert.equal((await portal(USERS.owner)).logs[0].staff,true);
     assert.deepEqual((await q("SELECT to_jsonb(c) AS row FROM app.b010_payment_confirmations c WHERE org_id=$1 AND payment_id=$2",[org,confirmedPayment])).rows[0].row,priorConfirmation);
     assert.equal((await q("SELECT count(*)::int n FROM audit_log WHERE org_id=$1 AND event_type='m176_payee_change'",[org])).rows[0].n,1);
   });
   await scoped("AC1/5/6/8 current owner account, tenant scope and denial",async()=>{
     const next=await bill(1); assert.ok(next);
     nextPayment=await report();
     assert.deepEqual((await q("SELECT * FROM app.m176_lease_collector($1,$2)",[org,lease])).rows,[{collector:"owner",owner_contact_id:ownerA}]);
     await q("SAVEPOINT m176_bank_view");
     await q("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)",[USERS.tenant,org]);
     await q("SET LOCAL ROLE authenticated");
     const visible=(await q("SELECT id FROM bank_accounts WHERE org_id=$1",[org])).rows.map((r:{id:string})=>r.id);
     assert.deepEqual(visible,[accountA]);
     await q("ROLLBACK TO SAVEPOINT m176_bank_view");await q("RELEASE SAVEPOINT m176_bank_view");
     const tenantView=(await bankGate()).data;
     assert.equal(tenantView.account.id,accountA);assert.equal(tenantView.account.owner_contact_id,"owner");assert.equal(tenantView.noticeMonth,Number((await month(0)).slice(5,7)),"change notice is current month regardless of bill month");
     const otherUnit=id(),otherLease=id(),otherTenant=id();
     await q("INSERT INTO contacts(id,org_id,user_id,display_name,is_tenant) VALUES($1,$2,$3,'Synthetic different tenant',true)",[otherTenant,org,USERS.tenant2]);
     await q("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'Other tenant unit')",[otherUnit,org,property]);
     await q("INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$4,$4,'active',current_date-60,current_date+365,'TWD',100000)",[otherLease,org,property,otherUnit]);
     await q("INSERT INTO lease_parties(org_id,lease_id,contact_id) VALUES($1,$2,$3)",[org,otherLease,otherTenant]);
     assert.equal((await bankGate(USERS.tenant2,otherLease)).data.account.id,accountA,"new lease inherits current owner selection");
     assert.equal((await bankGate(USERS.tenant2,lease)).ok,false,"real same-org tenant cannot read another lease");
     assert.equal((await gateway(USERS.tenant2,"tenant","tenant","",lease)).status,"forbidden");
     assert.equal((await bankGate(USERS.coastAdmin,lease)).ok,false,"non-member denied separately");
     assert.equal((await gateway(USERS.coastAdmin,"tenant","tenant","",lease)).status,"forbidden");
     await payeeFlag(false);
     assert.equal((await gateway(USERS.tenant,"tenant","tenant","",lease)).status,"disabled");
     assert.deepEqual((await bankGate()).data,{enabled:false,last5:"54321",account:null},"payee_details OFF masks only this lease account under M176");
     await payeeFlag(true);
     // Spec-Change: MGT-176 (CoS 2026-12-22): this lease has an open bill, so it keeps its account after it has ended.
     await q("SAVEPOINT m176_ended_open_bill");
     try{
       await q("UPDATE leases SET status='ended' WHERE id=$1",[lease]);
       assert.equal((await bankGate()).data.account.id,accountA,"ended with an open bill");
       assert.equal((await gateway(USERS.tenant,"tenant","tenant","",lease)).account.id,accountA);
     }finally{await q("ROLLBACK TO SAVEPOINT m176_ended_open_bill");await q("RELEASE SAVEPOINT m176_ended_open_bill");}
     for(const status of ["pending_signature","ended"]){
       await q("SAVEPOINT m176_lease_status");
       try{
         await q("UPDATE leases SET status=$2::lease_status WHERE id=$1",[lease,status]);
         if(status==="ended") await q("UPDATE invoices SET status='paid',paid_minor=total_minor WHERE lease_id=$1 AND status IN ('open','partially_paid')",[lease]);
         assert.equal((await bankGate()).ok,false,status);
         assert.equal((await gateway(USERS.tenant,"tenant","tenant","",lease)).status,"forbidden",status);
       }finally{await q("ROLLBACK TO SAVEPOINT m176_lease_status");await q("RELEASE SAVEPOINT m176_lease_status");}
     }
     await q("SAVEPOINT m176_date_window");
     try{
       await q("UPDATE leases SET end_date=current_date-1 WHERE id=$1",[lease]);
       // Spec-Change: MGT-176 (CoS 2026-12-22): an active lease shows the account after its last day too.
       assert.equal((await bankGate()).data.account.id,accountA,"active after its last day");
     }finally{await q("ROLLBACK TO SAVEPOINT m176_date_window");await q("RELEASE SAVEPOINT m176_date_window");}

   });
   await scoped("AC6 notice appears in the change month only, including advance bills",async()=>{
     await q("SAVEPOINT notice_month_scenario");
     try{
       assert.equal((await bankGate()).data.noticeMonth,Number((await month(0)).slice(5,7)));
       await bill(2);
       assert.equal((await bankGate()).data.noticeMonth,Number((await month(0)).slice(5,7)),"advance bill does not change the notice month");
       await q("UPDATE app.m176_lease_changes SET changed_at=clock_timestamp()-interval '1 month' WHERE org_id=$1 AND lease_id=$2",[org,lease]);
       const later=(await bankGate()).data;
       assert.equal(later.account.id,accountA);
       assert.equal(later.noticeMonth??null,null,"a prior-month change has no notice");
     }finally{await q("ROLLBACK TO SAVEPOINT notice_month_scenario");await q("RELEASE SAVEPOINT notice_month_scenario");}
   });
   await scoped("B3 owner pick remains dormant when P-ADM changes inherited mode to company",async()=>{
     await q("SAVEPOINT mode_scenario");
     try{
       const row=(await portal(USERS.owner)).rows.find((r:{id:string})=>r.id===property);
       const before=await noticeCount();
       const saved=await save(USERS.owner,"owner","property",property,"owner",accountA2,row.version);
       assert.equal(saved.status,"ok");
       assert.deepEqual(saved,{status:"ok"});
       assert.equal(await noticeCount(),before,"owner does not send an in-app notice");
       const pick=await read("property",property);assert.equal(pick.mode,"inherit");assert.equal(pick.accountId,accountA2);
       const ownerSetting=await read("owner",ownerA);
       assert.equal((await save(USERS.admin,"staff","owner",ownerA,"company",null,ownerSetting.version,true)).status,"ok");
       const current=await read("property",property);assert.equal(current.mode,"inherit");assert.equal(current.resolvedMode,"company");assert.equal(current.previous.id,companyAccount);
       assert.equal((await portal(USERS.owner)).rows.length,0);
       assert.deepEqual((await q("SELECT * FROM app.m176_lease_collector($1,$2)",[org,lease])).rows,[{collector:"management",owner_contact_id:null}]);
       assert.equal((await q("SELECT count(*)::int n FROM app.m176_selections WHERE org_id=$1 AND actor_role='owner' AND account_id=$2",[org,accountA2])).rows[0].n,1,"pick is retained");
     }finally{await q("ROLLBACK TO SAVEPOINT mode_scenario");await q("RELEASE SAVEPOINT mode_scenario");}
   });
   await scoped("AC3/9: co-owned property requires override, only chosen owner sees and may change it",async()=>{
     await q("INSERT INTO property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary,effective_from) VALUES($1,$2,$3,1,false,current_date-1)",[org,property,ownerB]);
     const unset=await read("property",property);assert.equal(unset.coowned,true);assert.equal(unset.missing,true);assert.ok(unset.accounts.some((a:{id:string})=>a.id===accountB));
     assert.equal((await save(USERS.admin,"staff","property",property,"inherit",null,null,true)).status,"invalid");
     await q("SAVEPOINT coowned_legacy");
     try{
       const u=id(),l=id();
       await q("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'Co-owned legacy unit')",[u,org,property]);
       await q("INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$4,$4,'active',current_date-60,current_date+365,'TWD',100000)",[l,org,property,u]);
       await q("INSERT INTO lease_parties(org_id,lease_id,contact_id) VALUES($1,$2,$3)",[org,l,tenant]);
       const billId=await bill(0,l);
       assert.equal((await q("SELECT status FROM invoices WHERE id=$1",[billId])).rows[0].status,"open");
       const actual=await bankGate(USERS.tenant,l);
       await flag(false);const legacy=await bankGate(USERS.tenant,l);await flag(true);
       assert.deepEqual(actual,legacy,"unconfigured co-owned bill retains exactly main's payee");
       assert.deepEqual((await q("SELECT * FROM app.m176_lease_collector($1,$2)",[org,l])).rows,[{collector:"management",owner_contact_id:null}]);
     }finally{await q("ROLLBACK TO SAVEPOINT coowned_legacy");await q("RELEASE SAVEPOINT coowned_legacy");}
     const coownedBill=await bill(2);
     assert.equal((await q("SELECT status FROM invoices WHERE id=$1",[coownedBill])).rows[0].status,"open");

     assert.equal((await save(USERS.admin,"staff","property",property,"owner",accountA,null,true)).status,"ok");
     await q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('payment_results_v2',true) WHERE id=$1",[org]);
     const own=await portal(USERS.owner), other=await portal(USERS.owner2);

     await q("SAVEPOINT m176_other_owner");
     try{
       await q("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)",[USERS.owner2,org]);
       await rejected("SELECT app.b010_authorize_owner_payment_confirm($1,$2,'live',$3)",[nextPayment,org,sessions.get(USERS.owner2)],denied,"authenticated");
     }finally{await q("ROLLBACK TO SAVEPOINT m176_other_owner");await q("RELEASE SAVEPOINT m176_other_owner");}
     await q("SAVEPOINT chosen_owner");
     try{
       await q("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)",[USERS.owner,org]);
       await q("SET LOCAL ROLE authenticated");
       assert.equal((await q("SELECT app.b010_authorize_owner_payment_confirm($1,$2,'live',$3) id",[nextPayment,org,sessions.get(USERS.owner)])).rows[0].id,lease);
     }finally{await q("ROLLBACK TO SAVEPOINT chosen_owner");await q("RELEASE SAVEPOINT chosen_owner");}
     await q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('payment_results_v2',false) WHERE id=$1",[org]);
     const row=own.rows.find((r:{id:string})=>r.id===property);assert.ok(row);assert.ok(!other.rows.some((r:{id:string})=>r.id===property));
     const before=await counts();
     const accountsBefore=(await q("SELECT count(*)::int n FROM bank_accounts WHERE org_id=$1",[org])).rows[0].n;
     assert.equal((await save(USERS.owner2,"owner","property",property,"owner",accountB,row.version)).status,"forbidden");
     assert.equal((await save(USERS.owner,"owner","property",property,"owner",accountB,row.version)).status,"forbidden");
     assert.equal((await save(USERS.owner,"owner","property",property,"company",null,row.version)).status,"forbidden");
     assert.equal((await add(USERS.owner2,"owner",ownerA,"0000033333")).status,"forbidden");
     assert.equal((await gateway(USERS.owner2,"owner","read","owner",ownerA)).status,"forbidden");
     assert.equal((await gateway(USERS.tenant,"tenant","portal","",null)).status,"forbidden");
     assert.equal((await save(USERS.tenant,"tenant","property",property,"owner",accountA,row.version,true)).status,"forbidden");
     assert.equal((await add(USERS.tenant,"tenant",ownerA,"0000033333")).status,"forbidden");
     assert.equal(await counts(),before);
     assert.equal((await q("SELECT count(*)::int n FROM bank_accounts WHERE org_id=$1",[org])).rows[0].n,accountsBefore);
     const notices=await noticeCount();
     assert.equal((await save(USERS.owner,"owner","property",property,"owner",accountA2,row.version)).status,"ok");
     assert.equal(await noticeCount(),notices);
     assert.equal((await portal(USERS.owner)).logs[0].staff,false);
     assert.equal((await bankGate()).data.account.id,accountA2,"all unpaid bills follow the owner change immediately");
   });
   await scoped("B1/F21 replaced B-010/B-014/payee functions have pinned catalog paths",async()=>{
     // Spec-Change: docs/privacy/f21-account-read.md — the F21 gateway uses only qualified relations and a narrower search path.
     const expected:Record<string,string>={b010_payment_collector:"pg_catalog, public, app",b010_record_confirmation:"pg_catalog, public, app",b010_f1_panel_owner:"pg_catalog, pg_temp",b010_owner_collected_payments:"pg_catalog, public, app",b010_confirmation_audit:"pg_catalog, public, app",b014_payment_collectors:"pg_catalog, public, app",b010_authorize_owner_payment_confirm:"pg_catalog, public, app",b010_lock_owner_payment_context:"pg_catalog, public, app",b010_lock_payment_context:"pg_catalog, public",payee_gateway:"pg_catalog, pg_temp"};
     const rows=(await q("SELECT proname,proconfig FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname=ANY($1::text[]) AND NOT (proname='b010_confirmation_audit' AND pronargs=1)",[Object.keys(expected)])).rows;
     assert.equal(rows.length,Object.keys(expected).length);
     for(const row of rows)assert.deepEqual(row.proconfig,["search_path="+expected[row.proname]],row.proname);
   });
   await scoped("AC7/10: private data and permanent log cannot be changed or read directly by app roles",async()=>{
     // Create a real history/audit row independently of earlier subtests.
     // A row-level guard is not exercised by an UPDATE/DELETE of zero rows.
     const logOwner=id();
     await q("INSERT INTO contacts(id,org_id,display_name,is_owner) VALUES($1,$2,'Synthetic log owner',true)",[logOwner,org]);
     const logAccount=await add(USERS.admin,"staff",logOwner,"0000076543");
     assert.equal(logAccount.status,"ok");assert.ok(logAccount.accountId);
     assert.deepEqual(await save(USERS.admin,"staff","owner",logOwner,"owner",logAccount.accountId,null,true),{status:"ok"});
     const logRows=(await q("SELECT id::text FROM app.m176_selections WHERE org_id=$1 AND kind='owner' AND target_id=$2",[org,logOwner])).rows;
     assert.equal(logRows.length,1,"immutable selection fixture must exist");
     assert.equal((await q("SELECT count(*)::int n FROM audit_log WHERE org_id=$1 AND event_type='m176_payee_change' AND row_id=$2",[org,logRows[0].id])).rows[0].n,1,"immutable audit fixture must exist");
     await rejected("UPDATE app.m176_selections SET log_line='changed' WHERE org_id=$1",[org],immutable);
     await rejected("DELETE FROM app.m176_selections WHERE org_id=$1",[org],immutable);
     // PostgreSQL refuses TRUNCATE before BEFORE TRUNCATE triggers run when the table is referenced: a plain
     // TRUNCATE fails the attribution FK check (0A000), and CASCADE reaches b028_center_events, which has pending
     // trigger events (55006). Both must be refused; the no-truncate triggers are then proven by the catalog.
     const truncRefused=(e:unknown)=>["0A000","55000","55006"].includes((e as {code?:string}).code ?? "");
     await rejected("TRUNCATE app.m176_selections",[],truncRefused);
     await rejected("TRUNCATE app.m176_selections CASCADE",[],truncRefused);
     assert.deepEqual((await q(`SELECT c.relname::text AS rel,t.tgname::text AS name,t.tgenabled::text AS enabled,p.proname::text AS fn
       FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_proc p ON p.oid=t.tgfoid
       WHERE n.nspname='app' AND c.relname IN ('m176_selections','m176_payment_attributions') AND (t.tgtype & 32)<>0 ORDER BY 1`)).rows,
       [{rel:"m176_payment_attributions",name:"m176_attribution_no_truncate",enabled:"O",fn:"m176_immutable"},
        {rel:"m176_selections",name:"m176_log_no_truncate",enabled:"O",fn:"m176_immutable"}],"both permanent tables keep an enabled no-truncate trigger");
     // CoS 12/09: the guard must also hold inside SECURITY DEFINER code. A definer function owned by the
     // migration role, executable by the app role, still cannot change or delete the permanent log.
     await q(`CREATE FUNCTION public.m176_definer_probe(p_org uuid,p_op text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
       SET search_path=pg_catalog,pg_temp AS $probe$
       BEGIN
        IF p_op='delete' THEN DELETE FROM app.m176_selections WHERE org_id=p_org;
        ELSIF p_op='update' THEN UPDATE app.m176_selections SET log_line='changed' WHERE org_id=p_org;
        ELSE UPDATE public.audit_log SET reason='changed' WHERE org_id=p_org AND event_type='m176_payee_change'; END IF;
       END $probe$`);
     await q("GRANT EXECUTE ON FUNCTION public.m176_definer_probe(uuid,text) TO authenticated");
     for(const op of ["delete","update","audit"])await rejected("SELECT public.m176_definer_probe($1,$2)",[org,op],immutable,"authenticated");
     await q("DROP FUNCTION public.m176_definer_probe(uuid,text)");
     await rejected("UPDATE audit_log SET reason='changed' WHERE org_id=$1 AND event_type='m176_payee_change'",[org],immutable);
     for(const role of ["authenticated","anon","service_role"] as const){
       await rejected("SELECT changed_at FROM app.m176_lease_changes WHERE org_id=$1",[org],denied,role);
       await rejected("SELECT collector FROM app.m176_payment_attributions WHERE org_id=$1",[org],denied,role);
       await rejected("SELECT account_number FROM payee_account_numbers WHERE org_id=$1",[org],denied,role);
       await rejected("DELETE FROM app.m176_selections WHERE org_id=$1",[org],denied,role);
     }
     for(const role of ["authenticated","anon"] as const)await rejected("SELECT app.m176_gateway($1,$1,'live',$2,'owner','portal','',NULL,'{}')",[org,sessions.get(USERS.owner)],denied,role);
     const otherOrg=id(),foreignOwner=id();
     await q("INSERT INTO organizations(id,name,country_code,default_currency,environment) VALUES($1,'Synthetic foreign','TW','TWD','live')",[otherOrg]);
     await q("INSERT INTO contacts(id,org_id,display_name,is_owner) VALUES($1,$2,'Synthetic foreign owner',true)",[foreignOwner,otherOrg]);
     await q("UPDATE platform_settings SET value=jsonb_set(value,'{allowed_org_ids}',jsonb_build_array($1::text,$2::text)) WHERE key=$3",[org,otherOrg,flagKey]);
     await q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1",[otherOrg,flagKey]);
     await q("UPDATE contacts SET user_id=$2 WHERE id=$1",[foreignOwner,USERS.owner]);
     assert.equal((await gateway(USERS.owner,"owner","portal","",null,{},otherOrg)).status,"ok","foreign org is ON and this actor has a valid contact there");
     const before=await counts();
     assert.equal((await gateway(USERS.owner,"owner","portal","",null,{},otherOrg,org)).status,"forbidden","active org pin refuses a different enabled org");
     assert.equal((await gateway(USERS.tenant,"tenant","tenant","",lease,{},otherOrg,org)).status,"forbidden","tenant cannot cross into the other enabled org");
     const foreignBefore=(await q("SELECT count(*)::int n FROM bank_accounts WHERE org_id=$1",[otherOrg])).rows[0].n;
     assert.equal((await gateway(USERS.owner,"owner","add","owner",foreignOwner,{holderName:"Synthetic foreign",bankCode:"013",branchCode:"1234",accountNumber:"0000033333"},otherOrg,org)).status,"forbidden");
     assert.equal((await q("SELECT count(*)::int n FROM bank_accounts WHERE org_id=$1",[otherOrg])).rows[0].n,foreignBefore);
     assert.equal((await read("owner",foreignOwner)).status,"forbidden");
     assert.equal((await save(USERS.admin,"staff","owner",foreignOwner,"owner",accountA,null,true)).status,"forbidden");
     assert.equal(await counts(),before);
     assert.equal((await q("SELECT count(*)::int n FROM notifications WHERE org_id=$1",[org])).rows[0].n,0,"no legacy/send notice rows");
   });
 }finally{await q("ROLLBACK");}
});

// AC5 revised 12/09: these committed synthetic fixtures are confined to the
// cloned disposable DB so confirmPayment can run its real atomic transaction.
test("MGT-176 AC5 immediate: actual confirmation/rejection, no period binding, per-lease contention", async t => {
 const org=id(),ownerA=id(),ownerB=id(),tenant=id(),accountA=id(),accountB=id(),sessionId=id(),tenantSession=id();
 const q=(sql:string,args:unknown[]=[])=>db.query(sql,args);
 const admin:Session={kind:"staff",role:"admin",userId:USERS.admin,orgId:org,liveOrgId:org,sessionId,environment:"live",locale:"en",calendar:"gregorian",leaseId:null,email:"synthetic@example.test",name:"Synthetic"};
 const flag=async(on:boolean,expiry="2027-02-01T07:59:59Z")=>{
   await q("UPDATE platform_settings SET value=jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($1::text),'expires_at',$4::text) WHERE key=$3",[org,on,flagKey,expiry]);
   await q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1",[org,flagKey,on]);
 };
 await q("INSERT INTO organizations(id,name,country_code,default_currency,environment,feature_flags) VALUES($1,'Synthetic fix2','TW','TWD','live',jsonb_build_object('payment_results_v2',true,'payee_details',true,'owner_net_ledger',true))",[org]);
 await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')",[org,USERS.admin]);
 await q("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour'),($4,$5,$6,clock_timestamp()+interval '1 hour')",[sessionId,USERS.admin,id(),tenantSession,USERS.tenant,id()]);
 await q("INSERT INTO contacts(id,org_id,user_id,display_name,is_owner,is_tenant) VALUES($1,$4,$5,'Synthetic A',true,false),($2,$4,$6,'Synthetic B',true,false),($3,$4,$7,'Synthetic tenant',false,true)",[ownerA,ownerB,tenant,org,USERS.owner,USERS.owner2,USERS.tenant]);
 await q("INSERT INTO bank_accounts(id,org_id,nickname,holder_name,bank_name,bank_code,branch_code,country_code,currency,is_default_payee,owner_contact_id) VALUES($1,$3,'Synthetic company','Synthetic company','Synthetic bank','013','1234','TW','TWD',true,NULL),($2,$3,'Synthetic owner','Synthetic owner','Synthetic bank','013','1234','TW','TWD',false,$4)",[accountA,accountB,org,ownerA]);
 await q("INSERT INTO payee_account_numbers(org_id,bank_account_id,account_number) VALUES($1,$2,'0000054321'),($1,$3,'0000011111')",[org,accountA,accountB]);
 for(const key of ["payment_results_v2","payee_details","owner_net_ledger"]) await q("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key=$2",[org,key]);
 const property=async(coowned=false)=>{
   const p=id();
   await q("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Synthetic property','TW','TWD','Asia/Taipei')",[p,org]);
   await q("INSERT INTO property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary,effective_from) VALUES($1,$2,$3,$4,true,'2026-01-01')",[org,p,ownerA,coowned?5000:10000]);
   if(coowned)await q("INSERT INTO property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary,effective_from) VALUES($1,$2,$3,5000,false,'2026-01-01')",[org,p,ownerB]);
   return p;
 };
 const lease=async(p:string,bank:string|null=null)=>{
   const u=id(),l=id();
   await q("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,$4)",[u,org,p,`Synthetic unit ${u}`]);
   await q("INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,start_date,end_date,currency,rent_amount_minor,payee_bank_account_id) VALUES($1,$2,$3,$4,$4,'active',current_date-120,current_date+365,'TWD',100000,$5)",[l,org,p,u,bank]);
   await q("INSERT INTO lease_parties(org_id,lease_id,contact_id) VALUES($1,$2,$3)",[org,l,tenant]);
   return l;
 };
 async function bill(p:string,l:string,month:string,c:Client=db){
   const inv=(await c.query("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,issue_date,due_date,period_start,status) VALUES($1,$2,$3,$4,'TWD',$5::date,$5::date+4,$5::date,'open') RETURNING id",[org,p,l,id(),month])).rows[0].id;
   await c.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',100000,100000)",[org,inv]);
   return inv as string;
 }
 async function report(p:string,l:string,amount:number,c:Client=db){
   return (await c.query("INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by) VALUES($1,$2,$3,$4,'TWD',$5,current_date,'bank_transfer','submitted','tenant_portal',$6) RETURNING id",[org,p,l,tenant,amount,USERS.tenant])).rows[0].id as string;
 }
 const allocations=async(pay:string)=>(await q("SELECT invoice_id,amount_minor::text FROM payment_allocations WHERE org_id=$1 AND payment_id=$2 ORDER BY invoice_id",[org,pay])).rows;
 const confirmation=async(pay:string)=>(await q("SELECT confirmed_via,on_behalf_of_owner_contact_id FROM app.b010_payment_confirmations WHERE org_id=$1 AND payment_id=$2",[org,pay])).rows;
 const paymentHistory=async(pay:string)=>(await q(`SELECT to_jsonb(p) payment,
   (SELECT to_jsonb(c) FROM app.b010_payment_confirmations c WHERE c.org_id=p.org_id AND c.payment_id=p.id) confirmation
   FROM public.payments p WHERE p.org_id=$1 AND p.id=$2`,[org,pay])).rows[0];
 const recordedAttribution=async(pay:string)=>(await q("SELECT collector,owner_contact_id FROM app.m176_payment_attributions WHERE org_id=$1 AND payment_id=$2",[org,pay])).rows;
 // Read the actual B-010, Round 45, B-014, money-list and audit projections
 // with the same staff session/context used by the application.
 async function attribution(pay:string,l:string){
   await q("BEGIN");
   try{
     await q("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)",[USERS.admin,org]);
     assert.equal((await q("SELECT app.b010_lock_payment_context($1,$1,'live',$2,$3,'admin') ok",[org,sessionId,l])).rows[0].ok,true);
     const collector=(await q("SELECT * FROM app.b010_payment_collector($1)",[pay])).rows;
     const ownerNet=(await q("SELECT collector FROM app.b014_payment_collectors($1,ARRAY[$2::uuid])",[org,pay])).rows;
     const list=(await q("SELECT id::text FROM app.b010_owner_collected_payments($1,ARRAY[$2::uuid]) AS id",[org,pay])).rows;
     const audit=(await q("SELECT * FROM app.b010_confirmation_audit($1,$2,'live')",[pay,org])).rows;
     const money=(await q("SELECT * FROM app.b010_f1_proxy_audit($1,'live',ARRAY[$2::uuid],'2027-01-01',$3) WHERE payment_id=$3",[org,l,pay])).rows;
     return {collector,ownerNet,list,audit,money,panel:await brandPayConfirm(admin,pay)};
   }finally{await q("ROLLBACK");}
 }
 const tenantView=async(l:string)=>(await q("SELECT app.payee_gateway($1,$2,$3,'live',$4,'tenant',$5,'{}') result",[tenantSession,USERS.tenant,org,id(),l])).rows[0].result;
 const proxy={proxyOwnerConfirmed:true,proxyOwnerContactId:ownerA,confirmPanel:true,source:"staff_ui"};
 const save=async(p:string,mode:"owner"|"company",version:number|null,c:Client=db)=>{
   await c.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)",[USERS.admin,org]);
   return (await c.query("SELECT app.m176_gateway($1,$1,'live',$2,'staff','save','property',$3,$4::jsonb) result",[org,sessionId,p,JSON.stringify({mode,accountId:mode==="owner"?accountB:null,version,confirmed:true})])).rows[0].result;
 };
 const saveCommitted=async(p:string,mode:"owner"|"company",version:number|null)=>{
   await q("BEGIN");
   try{const result=await save(p,mode,version);await q("COMMIT");return result;}
   catch(e){await q("ROLLBACK");throw e;}
 };
 await flag(false);
 await t.test("AC5 recorded company attribution is immutable; pre-activation payments retain legacy answers",async()=>{
   const p=await property(),l=await lease(p),managerSession=id();
   await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'manager','active')",[org,USERS.manager]);
   await q("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')",[managerSession,USERS.manager,id()]);
   const manager:Session={...admin,role:"manager",userId:USERS.manager,sessionId:managerSession};
   await bill(p,l,"2027-01-01");
   const input={leaseId:l,amountMajor:10,paidOn:"2026-11-01",last5:"12345",reference:"",requestId:id()};
   // Confirm these legacy reports before M176 has ever been enabled for
   // this org; no historical evidence is invented by the migration.
   // A report confirmed before B-010 v2 has no confirmation receipt either.
   const old=await report(p,l,1000);
   const legacyProperty=await property(),legacyLease=await lease(legacyProperty);
   await bill(legacyProperty,legacyLease,"2027-01-01");
   const legacyOwner=await report(legacyProperty,legacyLease,1000);
   await q("INSERT INTO app.b010_lease_collectors(org_id,lease_id,collector,owner_contact_id) VALUES($1,$2,'owner',$3)",[org,legacyLease,ownerA]);
   await q("UPDATE organizations SET feature_flags=feature_flags||'{\"payment_results_v2\":false}'::jsonb WHERE id=$1",[org]);
   try{
     assert.equal((await confirmPayment(manager,old)).status,"confirmed");
     assert.equal((await confirmPayment(manager,legacyOwner)).status,"confirmed");
   }finally{await q("UPDATE organizations SET feature_flags=feature_flags||'{\"payment_results_v2\":true}'::jsonb WHERE id=$1",[org]);}
   assert.deepEqual(await confirmation(old),[]);
   assert.deepEqual(await confirmation(legacyOwner),[]);
   assert.deepEqual(await recordedAttribution(old),[]);
   assert.deepEqual(await recordedAttribution(legacyOwner),[]);
   const oldMain=await attribution(old,l),ownerMain=await attribution(legacyOwner,legacyLease);
   assert.deepEqual(oldMain.collector,[{collector:"management",owner_contact_id:null}]);
   assert.deepEqual(ownerMain.collector,[{collector:"owner",owner_contact_id:ownerA}]);
   assert.deepEqual(oldMain.ownerNet,[{collector:"company"}]);
   assert.deepEqual(ownerMain.ownerNet,[{collector:"owner_direct"}]);
   // Main B-010 and B-014 intentionally differ when an old confirmation
   // receipt contradicts the legacy lease collector: main B-010 uses the
   // lease row, B-014 uses receipt precedence. Preserve both exact answers.
   const receiptProperty=await property(),receiptLease=await lease(receiptProperty);
   await bill(receiptProperty,receiptLease,"2027-01-01");
   const legacyReceipt=await report(receiptProperty,receiptLease,1000);
   assert.equal((await confirmPayment(admin,legacyReceipt)).status,"confirmed");
   assert.deepEqual(await recordedAttribution(legacyReceipt),[]);
   await q("INSERT INTO app.b010_lease_collectors(org_id,lease_id,collector,owner_contact_id) VALUES($1,$2,'owner',$3)",[org,receiptLease,ownerA]);
   const receiptMain=await attribution(legacyReceipt,receiptLease);
   assert.deepEqual(receiptMain.collector,[{collector:"owner",owner_contact_id:ownerA}]);
   assert.deepEqual(receiptMain.ownerNet,[{collector:"company"}]);
   const oldRow=await paymentHistory(old);
   await flag(true);
   assert.deepEqual(await attribution(legacyReceipt,receiptLease),receiptMain);
   const recorded=await recordPayment(manager,input);
   assert.equal(recorded.status,"confirmed");
   assert.deepEqual(await confirmation(recorded.paymentId),[],"staff entries have no B-010 confirmation row");
   assert.deepEqual(await recordedAttribution(recorded.paymentId),[{collector:"management",owner_contact_id:null}]);
   const recordedBefore=await attribution(recorded.paymentId,l);
   assert.deepEqual(recordedBefore.collector,[{collector:"management",owner_contact_id:null}]);
   assert.deepEqual(recordedBefore.ownerNet,[{collector:"company"}]);
   assert.deepEqual(recordedBefore.list,[]);
   assert.deepEqual(recordedBefore.panel,{state:"not_found"},"Round 45 only opens tenant reports, not manager-entry rows");
   // Receipt-bearing company row exercises the actual Round 45 display.
   // Each its own amount: equal ones on one lease would be asked about (MGT-226).
   const staffConfirmed=await report(p,l,1100);
   assert.equal((await confirmPayment(admin,staffConfirmed)).status,"confirmed");
   const staffBefore=await attribution(staffConfirmed,l);
   assert.equal(staffBefore.panel.state,"ready");
   if(staffBefore.panel.state==="ready")assert.equal(staffBefore.panel.proxyOwnerContactId,undefined);
   // M176 capture is independent of B-010 result receipts and contexts.
   const noReceipt=await report(p,l,1200);
   await q("UPDATE organizations SET feature_flags=feature_flags||'{\"payment_results_v2\":false}'::jsonb WHERE id=$1",[org]);
   try{assert.equal((await confirmPayment(admin,noReceipt)).status,"confirmed");}
   finally{await q("UPDATE organizations SET feature_flags=feature_flags||'{\"payment_results_v2\":true}'::jsonb WHERE id=$1",[org]);}
   assert.deepEqual(await confirmation(noReceipt),[]);
   assert.deepEqual(await recordedAttribution(noReceipt),[{collector:"management",owner_contact_id:null}]);
   const noReceiptBefore=await attribution(noReceipt,l);
   const allocationsBefore=await allocations(recorded.paymentId);
   assert.deepEqual(await saveCommitted(p,"owner",null),{status:"ok"});
   assert.equal((await tenantView(l)).data.account.id,accountB);
   assert.equal((await tenantView(legacyLease)).data.account.id,accountA);
   await q("BEGIN");
   try{
     await q("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)",[USERS.admin,org]);
     assert.equal((await q("SELECT app.b010_lock_payment_context($1,$1,'live',$2,$3,'admin') ok",[org,sessionId,l])).rows[0].ok,true);
     for(const paymentId of [recorded.paymentId,old])assert.deepEqual((await q("SELECT * FROM app.b010_payment_collector($1)",[paymentId])).rows,[{collector:"management",owner_contact_id:null}]);
     assert.equal((await q("SELECT app.b010_lock_payment_context($1,$1,'live',$2,$3,'admin') ok",[org,sessionId,legacyLease])).rows[0].ok,true);
     assert.deepEqual((await q("SELECT * FROM app.b010_payment_collector($1)",[legacyOwner])).rows,[{collector:"owner",owner_contact_id:ownerA}],"an explicit legacy owner remains owner even when the current account is company");

   }finally{await q("ROLLBACK");}
   assert.deepEqual(await attribution(old,l),oldMain,"legacy company reads are byte-identical across activation");
   assert.deepEqual(await attribution(legacyOwner,legacyLease),ownerMain,"legacy owner reads are byte-identical across activation");
   // Even a divergent legacy collector cannot override a recorded company
   // payment. Check the real read paths, then restore the legacy fixture.
   await q("INSERT INTO app.b010_lease_collectors(org_id,lease_id,collector,owner_contact_id) VALUES($1,$2,'owner',$3)",[org,l,ownerA]);
   assert.deepEqual(await attribution(recorded.paymentId,l),recordedBefore);
   assert.deepEqual(await attribution(staffConfirmed,l),staffBefore);
   assert.deepEqual(await attribution(noReceipt,l),noReceiptBefore);
   try{
     await flag(false);
     assert.deepEqual(await attribution(recorded.paymentId,l),recordedBefore);
     assert.deepEqual(await attribution(staffConfirmed,l),staffBefore);
     assert.deepEqual(await attribution(noReceipt,l),noReceiptBefore);
     await flag(true,"2000-01-01T00:00:00Z");
     assert.deepEqual(await attribution(recorded.paymentId,l),recordedBefore);
     assert.deepEqual(await attribution(staffConfirmed,l),staffBefore);
     assert.deepEqual(await attribution(noReceipt,l),noReceiptBefore);
   }finally{await flag(true);}
   await q("DELETE FROM app.b010_lease_collectors WHERE org_id=$1 AND lease_id=$2",[org,l]);
   assert.deepEqual(await paymentHistory(old),oldRow);
   const panel=await brandPayConfirm(admin,old);
   assert.equal(panel.state,"ready");if(panel.state==="ready")assert.equal(panel.proxyOwnerContactId,undefined);
   // The new receipt must not weaken the admission of NEW staff entries;
   // a rejected entry rolls back its payment AND attribution.
   const entryCount=async()=>(await q("SELECT count(*)::int n FROM app.m176_payment_attributions WHERE org_id=$1",[org])).rows[0].n;
   const entriesBefore=await entryCount();
   // MGT-226-AC12: the same amount and day as the entry above, so it says that this is another payment.
   const recordedShown=(await recordingQuestion(manager,input,"zh-TW"))?.shown;
   await assert.rejects(recordPayment(manager,{...input,recordedShown,requestId:id()}),e=>(e as {key?:string}).key==="errors.proxyOwnerConfirmRequired");
   assert.equal(await entryCount(),entriesBefore);
   // A fresh owner-collected manager entry must not skip this admission when
   // the independent B-010 result flag is off; the trigger maps to same error.
   await q("UPDATE organizations SET feature_flags=feature_flags||'{\"payment_results_v2\":false}'::jsonb WHERE id=$1",[org]);
   try{
     await assert.rejects(recordPayment(manager,{...input,recordedShown,requestId:id()}),e=>(e as {key?:string}).key==="errors.proxyOwnerConfirmRequired");
     assert.equal(await entryCount(),entriesBefore);
   }finally{await q("UPDATE organizations SET feature_flags=feature_flags||'{\"payment_results_v2\":true}'::jsonb WHERE id=$1",[org]);}
   await q("UPDATE organizations SET feature_flags=feature_flags||'{\"bank_matching\":true}'::jsonb WHERE id=$1",[org]);
   await q("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='bank_matching'",[org]);
   try{
     const imported=await importBankFile(admin,accountA,Buffer.from("date,description,amount\n2027-01-01,Synthetic confirmed transfer,10.00\n"),"utf-8");
     assert.ok(imported);
     const bank=(await q("SELECT id FROM bank_transactions WHERE org_id=$1 AND import_id=$2",[org,imported.importId])).rows[0];
     assert.ok(bank);
     assert.equal(await decideBankMatch(admin,{bankId:bank.id,paymentId:recorded.paymentId,decision:"match",reason:"confirmed_amount",requestId:id()}),true);
     assert.deepEqual((await q("SELECT status,bank_transaction_id FROM payments WHERE id=$1",[recorded.paymentId])).rows,[{status:"confirmed",bank_transaction_id:bank.id}]);
     assert.deepEqual(await allocations(recorded.paymentId),allocationsBefore,"matching an already recorded receipt does not allocate again");
     assert.deepEqual(await confirmation(recorded.paymentId),[]);
     assert.deepEqual(await recordedAttribution(recorded.paymentId),[{collector:"management",owner_contact_id:null}]);
     assert.deepEqual(await attribution(recorded.paymentId,l),recordedBefore);
     // The private append-only record is protected even from maintenance
     // SQL; all ordinary application roles lack direct table access.
     await q("BEGIN");
     try{
       for(const [statement,args] of [
         ["UPDATE app.m176_payment_attributions SET collector='owner',owner_contact_id=$2 WHERE payment_id=$1",[recorded.paymentId,ownerA]],
         ["UPDATE app.m176_payment_attributions SET collector=collector WHERE payment_id=$1",[recorded.paymentId]],
         ["DELETE FROM app.m176_payment_attributions WHERE payment_id=$1",[recorded.paymentId]],
         ["TRUNCATE app.m176_payment_attributions",[]],
       ] as const){
         await q("SAVEPOINT attribution_immutable");
         try{await assert.rejects(q(statement,[...args]),immutable);}
         finally{await q("ROLLBACK TO SAVEPOINT attribution_immutable");await q("RELEASE SAVEPOINT attribution_immutable");}
       }
       // CoS 12/09: the same holds inside SECURITY DEFINER code called by an app role.
       await q(`CREATE FUNCTION public.m176_attr_definer_probe(p_payment uuid,p_op text) RETURNS void LANGUAGE plpgsql SECURITY DEFINER
         SET search_path=pg_catalog,pg_temp AS $probe$
         BEGIN
          IF p_op='delete' THEN DELETE FROM app.m176_payment_attributions WHERE payment_id=p_payment;
          ELSE UPDATE app.m176_payment_attributions SET collector=collector WHERE payment_id=p_payment; END IF;
         END $probe$`);
       await q("GRANT EXECUTE ON FUNCTION public.m176_attr_definer_probe(uuid,text) TO authenticated");
       for(const op of ["delete","update"]){
         await q("SAVEPOINT attribution_definer");
         try{await q("SET LOCAL ROLE authenticated");await assert.rejects(q("SELECT public.m176_attr_definer_probe($1,$2)",[recorded.paymentId,op]),immutable,`definer ${op}`);}
         finally{await q("ROLLBACK TO SAVEPOINT attribution_definer");await q("RELEASE SAVEPOINT attribution_definer");}
       }
     }finally{await q("ROLLBACK");}
   }finally{
     await q("UPDATE organizations SET feature_flags=feature_flags||'{\"bank_matching\":false}'::jsonb WHERE id=$1",[org]);
   }
 });
 await t.test("AC5 both bank match confirmation paths capture before later payee changes",async()=>{
   const p=await property(),l=await lease(p);
   await bill(p,l,"2027-01-01");
   const matched=await report(p,l,4100),legacy=await report(p,l,4200);
   assert.deepEqual(await recordedAttribution(matched),[]);
   assert.deepEqual(await recordedAttribution(legacy),[]);
   const bankFlag=async(on:boolean)=>{
     await q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('bank_matching',$2::boolean) WHERE id=$1",[org,on]);
     await q("UPDATE platform_settings SET value=jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='bank_matching'",[org,on]);
   };
   await bankFlag(true);
   try{
     const imported=await importBankFile(admin,accountA,Buffer.from("date,description,amount\n2027-01-01,Synthetic match,41.00\n2027-01-01,Synthetic legacy match,42.00\n"),"utf-8");
     assert.ok(imported);
     const bank=(await q("SELECT id FROM bank_transactions WHERE org_id=$1 AND import_id=$2 AND amount_minor=4100",[org,imported.importId])).rows[0];
     assert.ok(bank);
     assert.equal(await decideBankMatch(admin,{bankId:bank.id,paymentId:matched,decision:"match",reason:"confirmed_amount",requestId:id()}),true);
     const suggestion=(await q("SELECT id FROM bank_match_suggestions WHERE org_id=$1 AND payment_id=$2",[org,legacy])).rows[0];
     assert.ok(suggestion);
     await bankFlag(false);
     await approveMatch(admin,suggestion.id);
     const snapshots=[];
     for(const [pay,source] of [[matched,"bank_match"],[legacy,"legacy_match"]]){
       assert.deepEqual(await recordedAttribution(pay),[{collector:"management",owner_contact_id:null}]);
       const observed=await attribution(pay,l);
       assert.equal(observed.audit[0].source,source);
       assert.deepEqual(observed.ownerNet,[{collector:"company"}]);
       snapshots.push(observed);
     }
     assert.deepEqual(await saveCommitted(p,"owner",null),{status:"ok"});
     assert.deepEqual(await attribution(matched,l),snapshots[0]);
     assert.deepEqual(await attribution(legacy,l),snapshots[1]);
   }finally{await bankFlag(false);}
 });
 const p=await property(),l=await lease(p),other=await lease(p),rejectLease=await lease(p);
 const jan=await bill(p,l,"2027-01-01"),feb=await bill(p,l,"2027-02-01");
 await bill(p,other,"2027-01-01");await bill(p,rejectLease,"2027-01-01");
 const oldBill=await bill(p,l,"2026-12-01");
 const earlier=await report(p,l,100000);
 assert.equal((await confirmPayment(admin,earlier)).status,"confirmed");
 assert.deepEqual(await allocations(earlier),[{invoice_id:oldBill,amount_minor:"100000"}]);
 const earlierRow=await paymentHistory(earlier);
 const earlierAllocation=await allocations(earlier);
 assert.deepEqual(earlierRow.confirmation.confirmed_via,"management");
 const preChange=await report(p,other,1000),preReject=await report(p,rejectLease,1000);
 assert.equal((await tenantView(l)).data.account.id,accountA);
 await t.test("AC5 immediate: unpaid January and February both use B; new report confirms with Round 45 owner proxy",async()=>{
   await q("BEGIN");
   try{assert.deepEqual(await save(p,"owner",null),{status:"ok"});await q("COMMIT");}
   catch(e){await q("ROLLBACK");throw e;}
   const current=(await tenantView(l)).data;
   assert.equal(current.account.id,accountB);assert.equal(current.account.owner_contact_id,"owner");
   assert.deepEqual((await q("SELECT id,status FROM invoices WHERE id=ANY($1::uuid[]) ORDER BY id",[[jan,feb]])).rows.map(r=>r.status),["open","open"]);
   assert.equal((await q("SELECT payee_bank_account_id FROM leases WHERE id=$1",[l])).rows[0].payee_bank_account_id,accountB);
   const after=await report(p,l,200000);
   const panel=await brandPayConfirm(admin,after);
   assert.equal(panel.state,"ready");
   if(panel.state==="ready")assert.equal(panel.proxyOwnerContactId,ownerA);
   const historical=await brandPayConfirm(admin,earlier);
   assert.equal(historical.state,"ready");
   if(historical.state==="ready")assert.equal(historical.proxyOwnerContactId,undefined,"confirmed company payment is not relabelled as owner proxy");
   assert.equal((await confirmPayment(admin,after,proxy)).status,"confirmed");
   assert.deepEqual((await allocations(after)).map(r=>r.invoice_id).sort(),[jan,feb].sort());
   assert.deepEqual(await confirmation(after),[{confirmed_via:"staff_proxy",on_behalf_of_owner_contact_id:ownerA}]);
   const captured=await recordedAttribution(after);
   assert.deepEqual(captured,[{collector:"owner",owner_contact_id:ownerA}]);
   const ownerConfirmed=await attribution(after,l);
   assert.deepEqual(ownerConfirmed.collector,captured);
   assert.deepEqual(ownerConfirmed.ownerNet,[{collector:"owner_direct"}]);
   assert.deepEqual(ownerConfirmed.list,[{id:after}]);
   assert.equal(ownerConfirmed.money.length,1,"money list records the exact proxy receipt");
   assert.equal(ownerConfirmed.money[0].owner_name,"Synthetic A");
   assert.equal(ownerConfirmed.panel.state,"ready");
   if(ownerConfirmed.panel.state==="ready")assert.equal(ownerConfirmed.panel.proxyOwnerContactId,ownerA);
   try{
     await flag(false);
     assert.deepEqual(await attribution(after,l),ownerConfirmed,"OFF cannot relabel a staff proxy receipt");
     await flag(true,"2000-01-01T00:00:00Z");
     assert.equal((await q("SELECT app.m176_enabled($1) ok",[org])).rows[0].ok,false);
     assert.deepEqual(await attribution(after,l),ownerConfirmed,"elapsed expires_at cannot relabel a staff proxy receipt");
   }finally{await flag(true);}

   assert.deepEqual(await paymentHistory(earlier),earlierRow,"earlier confirmed payment and B-010 row are immutable");
   assert.deepEqual(await allocations(earlier),earlierAllocation);
   assert.equal((await q("SELECT count(*)::int n FROM invoices WHERE id=ANY($1::uuid[]) AND status='paid'",[[jan,feb]])).rows[0].n,2);
 });
 await t.test("AC5 pre-change report confirms through the current collector, or can be rejected normally",async()=>{
   assert.equal((await confirmPayment(admin,preChange,proxy)).status,"confirmed");
   assert.deepEqual(await confirmation(preChange),[{confirmed_via:"staff_proxy",on_behalf_of_owner_contact_id:ownerA}]);
   // MGT-169 quiet rejection is available under its existing payment_results_v2 OFF gate.
   // M176 remains ON; no special handling based on the report's creation date.
   await q("UPDATE organizations SET feature_flags=feature_flags||'{\"payment_results_v2\":false}'::jsonb WHERE id=$1",[org]);
   try{
     assert.deepEqual(await rejectReport(admin,{paymentId:preReject,reason:"Synthetic correction"},{bell:false}),{ok:true});
     assert.equal((await q("SELECT status FROM payments WHERE id=$1",[preReject])).rows[0].status,"rejected");
   }finally{await q("UPDATE organizations SET feature_flags=feature_flags||'{\"payment_results_v2\":true}'::jsonb WHERE id=$1",[org]);}
 });
 await t.test("AC5 owner-direct attribution uses the confirming account contact, not another contact of the same user",async()=>{
   const p=await property(),l=await lease(p),ownerSession=id(),archivedContact=id();
   await q("INSERT INTO contacts(id,org_id,user_id,display_name,is_owner,archived_at) VALUES($1,$2,$3,'Synthetic archived owner',true,clock_timestamp())",[archivedContact,org,USERS.owner]);
   await q("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')",[ownerSession,USERS.owner,id()]);
   const owner:Session={...admin,kind:"owner",role:null,userId:USERS.owner,sessionId:ownerSession,leaseId:l};
   assert.deepEqual(await saveCommitted(p,"owner",null),{status:"ok"});
   await bill(p,l,"2027-01-01");
   const payment=await report(p,l,1000);
   assert.equal((await confirmPayment(owner,payment)).status,"confirmed");
   assert.deepEqual(await confirmation(payment),[{confirmed_via:"owner_direct",on_behalf_of_owner_contact_id:null}]);
   assert.deepEqual((await q("SELECT direct_owner_contact_id FROM app.b010_payment_confirmations WHERE org_id=$1 AND payment_id=$2",[org,payment])).rows,[{direct_owner_contact_id:ownerA}]);
   assert.deepEqual(await recordedAttribution(payment),[{collector:"owner",owner_contact_id:ownerA}]);
   const before=await attribution(payment,l);
   assert.deepEqual(before.ownerNet,[{collector:"owner_direct"}]);
   async function ownerAudit(user:string){
     await q("BEGIN");
     try{
       await q("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)",[user,org]);
       return (await q("SELECT * FROM app.b010_confirmation_audit($1,$2,'live')",[payment,org])).rows;
     }finally{await q("ROLLBACK");}
   }
   assert.deepEqual(await ownerAudit(USERS.owner),before.audit);
   for(const otherActor of [USERS.owner2,USERS.tenant,USERS.coastAdmin])assert.deepEqual(await ownerAudit(otherActor),[]);
   const otherOwnerSession=id();
   await q("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')",[otherOwnerSession,USERS.owner2,id()]);
   // A valid owner context for the lease must not expose a different owner's
   // recorded attribution (even when the legacy collector is that new owner).
   async function checkOtherOwnerScope(){
     await q("BEGIN");
     try{
       await q("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)",[USERS.owner2,org]);
       assert.equal((await q("SELECT app.b010_lock_owner_payment_context($1,'live',$2,$3) ok",[org,otherOwnerSession,l])).rows[0].ok,true);
       await assert.rejects(q("SELECT * FROM app.b010_payment_collector($1)",[payment]),denied);
     }finally{await q("ROLLBACK");}
   }
   const version=(await q("SELECT id FROM app.m176_selections WHERE org_id=$1 AND kind='property' AND target_id=$2 ORDER BY id DESC LIMIT 1",[org,p])).rows[0].id;
   assert.deepEqual(await saveCommitted(p,"company",version),{status:"ok"});
   assert.deepEqual(await attribution(payment,l),before);
   await q("INSERT INTO app.b010_lease_collectors(org_id,lease_id,collector,owner_contact_id) VALUES($1,$2,'owner',$3)",[org,l,ownerB]);
   try{
     await flag(false);
     assert.deepEqual(await attribution(payment,l),before);
     assert.deepEqual(await ownerAudit(USERS.owner),before.audit);
     assert.deepEqual(await ownerAudit(USERS.owner2),[]);
     await checkOtherOwnerScope();
     await flag(true,"2000-01-01T00:00:00Z");
     assert.deepEqual(await attribution(payment,l),before);
     assert.deepEqual(await ownerAudit(USERS.owner),before.audit);
     assert.deepEqual(await ownerAudit(USERS.owner2),[]);
   }finally{
     await flag(true);
     await q("DELETE FROM app.b010_lease_collectors WHERE org_id=$1 AND lease_id=$2",[org,l]);
   }
   assert.equal((await tenantView(l)).data.account.id,accountA);
   await q("BEGIN");
   try{
     await q("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)",[USERS.admin,org]);
     assert.equal((await q("SELECT app.b010_lock_payment_context($1,$1,'live',$2,$3,'admin') ok",[org,sessionId,l])).rows[0].ok,true);
     assert.deepEqual((await q("SELECT * FROM app.b010_payment_collector($1)",[payment])).rows,[{collector:"owner",owner_contact_id:ownerA}]);
     assert.deepEqual((await q("SELECT * FROM app.b010_f1_panel_owner($1,'live',$2)",[org,payment])).rows,[{owner_name:"Synthetic A",owner_contact_id:ownerA}]);
   }finally{await q("ROLLBACK");}
 });
 await t.test("new lease insert shares settings admission only while M176 ON",async()=>{
   const p=await property(),u=id(),offUnit=id(),earlyUnit=id(),newLease=id(),offLease=id(),earlyLease=id();
   await q("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$4,$5,'Synthetic ON insert'),($2,$4,$5,'Synthetic OFF insert'),($3,$4,$5,'Synthetic insert first')",[u,offUnit,earlyUnit,org,p]);
   const a=new Client({connectionString:clone.url}),b=new Client({connectionString:clone.url});
   const insert=(c:Client,l:string,unit:string)=>c.query("INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$4,$4,'active',current_date-30,current_date+365,'TWD',100000)",[l,org,p,unit]);
   await Promise.all([a.connect(),b.connect()]);
   try{
     await a.query("BEGIN");await a.query("SELECT app.m176_lock($1,NULL)",[org]);
     await b.query("BEGIN");await b.query("SET LOCAL statement_timeout='5s'");
     const started=Date.now();
     await assert.rejects(insert(b,newLease,u),e=>(e as {code?:string}).code==="55P03");
     assert.ok(Date.now()-started>=1700&&Date.now()-started<5000,"new lease admission has a ~2s budget");
     await b.query("ROLLBACK");await a.query("COMMIT");
     assert.equal((await q("SELECT count(*)::int n FROM leases WHERE id=$1",[newLease])).rows[0].n,0);
     // A short real save hold is followed by a fresh selection read on insert.
     await a.query("BEGIN");assert.deepEqual(await save(p,"owner",null,a),{status:"ok"});
     await b.query("BEGIN");await b.query("SET LOCAL statement_timeout='5s'");
     const pending=insert(b,newLease,u).then(()=>({ok:true}),error=>({error}));
     await new Promise(resolve=>setTimeout(resolve,150));await a.query("COMMIT");
     assert.deepEqual(await pending,{ok:true});await b.query("COMMIT");
     assert.equal((await q("SELECT payee_bank_account_id FROM leases WHERE id=$1",[newLease])).rows[0].payee_bank_account_id,accountB);
     // Conversely, an insert that starts first holds the shared key until
     // commit. The save must enumerate the newly committed lease as well.
     const version=(await q("SELECT id FROM app.m176_selections WHERE org_id=$1 AND kind='property' AND target_id=$2 ORDER BY id DESC LIMIT 1",[org,p])).rows[0].id;
     await b.query("BEGIN");await insert(b,earlyLease,earlyUnit);
     await a.query("BEGIN");await a.query("SET LOCAL statement_timeout='5s'");
     const savePending=save(p,"company",version,a).then(value=>({value}),error=>({error}));
     await new Promise(resolve=>setTimeout(resolve,150));await b.query("COMMIT");
     assert.deepEqual(await savePending,{value:{status:"ok"}});await a.query("COMMIT");
     assert.equal((await q("SELECT payee_bank_account_id FROM leases WHERE id=$1",[earlyLease])).rows[0].payee_bank_account_id,null);
     const companyVersion=(await q("SELECT id FROM app.m176_selections WHERE org_id=$1 AND kind='property' AND target_id=$2 ORDER BY id DESC LIMIT 1",[org,p])).rows[0].id;
     assert.deepEqual(await saveCommitted(p,"owner",companyVersion),{status:"ok"});
     await flag(false);
     await a.query("BEGIN");await a.query("SELECT app.m176_lock($1,NULL)",[org]);
     await b.query("BEGIN");await b.query("SET LOCAL statement_timeout='1s'");
     await insert(b,offLease,offUnit);await b.query("COMMIT");
     await a.query("COMMIT");
     assert.equal((await q("SELECT payee_bank_account_id FROM leases WHERE id=$1",[offLease])).rows[0].payee_bank_account_id,null,"OFF ignores settings admission and selection");
   }finally{
     await Promise.all([a.query("ROLLBACK").catch(()=>{}),b.query("ROLLBACK").catch(()=>{})]);
     await Promise.all([a.end(),b.end()]);await flag(true);
   }
 });
 await t.test("only same-lease confirmation contends with a save; OFF ignores M176 keys",async()=>{
   const a=new Client({connectionString:clone.url}),b=new Client({connectionString:clone.url});
   const lockProperty=await property(),l2=await lease(lockProperty),l3=await lease(p);
   await bill(lockProperty,l2,"2027-01-01");await bill(p,l3,"2027-01-01");
   const pay=await report(lockProperty,l2,1000),different=await report(p,l3,1000);
   const context=async(c:Client,lid:string)=>{
     await c.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)",[USERS.admin,org]);
     return (await c.query("SELECT app.b010_lock_payment_context($1,$1,'live',$2,$3,'admin') ok",[org,sessionId,lid])).rows[0].ok;
   };
   await Promise.all([a.connect(),b.connect()]);
   try{
     await a.query("BEGIN");
     assert.deepEqual(await save(lockProperty,"owner",null,a),{status:"ok"});
     // The real save holds this lease's key. A different lease's confirmation
     // still succeeds, even while the settings transaction remains open.
     assert.equal((await confirmPayment(admin,different,proxy)).status,"confirmed");
     // Short same-lease hold retries, rather than queueing or failing immediately.
     await b.query("BEGIN");await b.query("SET LOCAL statement_timeout='5s'");
     const pending=context(b,l2).then(value=>({value}),error=>({error}));
     await new Promise(resolve=>setTimeout(resolve,150));
     await a.query("COMMIT");
     assert.deepEqual(await pending,{value:true});
     await b.query("COMMIT");
     assert.equal((await tenantView(l2)).data.account.id,accountB);
     // Invoice/report writers do not take the advisory key, even for this lease.
     await a.query("BEGIN");await a.query("SELECT app.m176_lock($1,$2)",[org,l2]);
     await bill(lockProperty,l2,"2027-02-01");await report(lockProperty,l2,1000);
     await a.query("COMMIT");
     // Sustained hold: bounded 55P03 at the context, before any confirmation write.
     await a.query("BEGIN");await a.query("SELECT app.m176_lock($1,$2)",[org,l2]);
     await b.query("BEGIN");await b.query("SET LOCAL statement_timeout='5s'");
     const started=Date.now();
     await assert.rejects(context(b,l2),e=>(e as {code?:string}).code==="55P03");
     assert.ok(Date.now()-started>=1700&&Date.now()-started<5000,"lease contention has a ~2s budget");
     await b.query("ROLLBACK");await a.query("COMMIT");
     await flag(false);
     await a.query("BEGIN");await a.query("SELECT app.m176_lock($1,$2)",[org,l2]);
     assert.equal((await confirmPayment(admin,pay)).status,"confirmed","flag OFF confirmation ignores M176 key");
     await a.query("COMMIT");
   }finally{
     await Promise.all([a.query("ROLLBACK").catch(()=>{}),b.query("ROLLBACK").catch(()=>{})]);
     await Promise.all([a.end(),b.end()]);
   }
 });
});
