// Red-on-base: imports only pre-existing modules. Synthetic base widens only the flow kind CHECK;
// the old schema lacks esign_* columns, so the forgery uses its existing verified_hash fields.
import assert from 'node:assert/strict';
import test from 'node:test';
import { withClient } from '../db';
import { disposableDbUrl } from '../test-disposable-db';
disposableDbUrl(process.env.DATABASE_URL,process.env.CONDOLA_RLS_DISPOSABLE);
/** Synthetic disposable-DB setup only; no provider network or outbound. */
import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { PDFDocument } from "pdf-lib";
import { buildStoredConsent } from "../consent";
import { seedSampleCheck } from "../id-docs";
import { ORG_ID, USERS } from "../ids";
import { insertTestAuthSession } from "../test-auth-session";
import type { Session } from "../types";
import { providerUserHash } from "../line/webhook";
import { EsignFlowV3 } from "./v3";
import type { TransactionRunner } from "./repo";
const LINE_TEST_PEPPER='synthetic-line-pepper';
async function lineFixture(c:Client, coTenant=false) {
  const run:TransactionRunner=async(actor,work)=>{
    await c.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)",[actor,ORG_ID]);
    return work(c);
  };
  const v3=new EsignFlowV3({enabled:()=>true,run});
  await c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"esign":true,"brand_v2":true,"brand_v3":true,"line_platform":true,"line_tenant_portal":true,"line_owner_portal":true,"esign_line_identity":true}'::jsonb WHERE id=$1`,[ORG_ID]);
  for(const key of ['line_platform','line_tenant_portal','line_owner_portal','esign_line_identity'])await c.query(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,[key,ORG_ID]);
  const channel=(await c.query(`INSERT INTO line_channels(org_id,mode,display_name,line_provider_id,messaging_channel_id,
    messaging_channel_secret_ref,messaging_access_token_ref,login_channel_id,login_channel_secret_ref,liff_id_tenant,liff_id_owner)
    VALUES($1,'org_owned','Synthetic LINE','synthetic-provider',$2,'synthetic-ref','synthetic-ref','synthetic-login-channel','synthetic-ref','test-tenant','test-owner') RETURNING id`,[ORG_ID,randomUUID()])).rows[0].id as string;
  await c.query('SELECT app.b033_channel_verify($1)',[channel]);
  await c.query('UPDATE organizations SET line_channel_id=$1 WHERE id=$2',[channel,ORG_ID]);
  const property=randomUUID(),unit=randomUUID(),lease=randomUUID();
  await c.query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Synthetic LINE','TW','TWD','Asia/Taipei')`,[property,ORG_ID]);
  await c.query(`INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'Synthetic LINE')`,[unit,ORG_ID,property]);
  await c.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,start_date,end_date,currency,rent_amount_minor,deposit_amount_minor)
    VALUES($1,$2,$3,$4,$4,'2032-01-01','2033-01-31','TWD',0,0)`,[lease,ORG_ID,property,unit]);
  const session=async(userId:string,kind:Session['kind'],role:Session['role']=null):Promise<Session>=>{
    const consent=buildStoredConsent('reconsent');
    await c.query(`INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)`,[userId,consent.accepted_at,consent.terms_version,consent.privacy_version,consent.source]);
    return {userId,sessionId:await insertTestAuthSession(c,userId),orgId:ORG_ID,liveOrgId:ORG_ID,environment:'live',kind,role,
      email:'synthetic@example.com',name:'Synthetic',locale:'zh-TW',calendar:'gregorian',leaseId:lease,consent};
  };
  const parties:Session[]=[];
  const identities:string[]=[];
  for(const [index,kind] of (coTenant?['owner','tenant','tenant']:['owner','tenant']).entries()){
    const user=randomUUID(),contact=randomUUID();
    await c.query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,last_sign_in_at,role,aud) VALUES($1,$2,'{}',now(),now(),'authenticated','authenticated')`,[user,`${user}@example.test`]);
    await c.query(`INSERT INTO contacts(id,org_id,display_name,email,user_id,is_owner,is_tenant) VALUES($1,$2,'Synthetic',$3,$4,$5,$6)`,[contact,ORG_ID,`${user}@example.test`,user,kind==='owner',kind==='tenant']);
    if(kind==='owner')await c.query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2026-01-01')`,[ORG_ID,property,contact]);
    else await c.query(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4::lease_party_role)`,[ORG_ID,lease,contact,index===1?'primary':'co_tenant']);
    if (index === 1) await seedSampleCheck(c, { orgId: ORG_ID, leaseId: lease, contactId: contact, createdBy: user });
    const subject='U'+String(index+1).repeat(32);
    identities.push((await c.query(`INSERT INTO app.b033_line_identities(line_channel_id,provider_user_hash,user_id,persona)
      VALUES($1,$2,$3,$4) RETURNING id`,[channel,providerUserHash('synthetic-provider',subject,LINE_TEST_PEPPER),user,kind])).rows[0].id);
    parties.push(await session(user,kind as 'owner'|'tenant'));
  }
  const admin=await session(USERS.admin,'staff','admin');
  const pdf=await PDFDocument.create();pdf.addPage();
  const sent=await v3.send(admin,{leaseId:lease,pair:'owner_tenant',pdf:new Uint8Array(await pdf.save()),foreign:[]});
  for(const s of parties)await v3.step(s,{type:'consent',caseId:sent.caseId,versionId:sent.versionId});
  return {c,run,v3,admin,session,parties,identities,channel,lease,...sent};
}

async function rolled(work:(f:Awaited<ReturnType<typeof lineFixture>>)=>Promise<void>){
 await withClient(async c=>{await c.query('BEGIN');try{await work(await lineFixture(c));}finally{await c.query('ROLLBACK');}});
}
test('S3ALINE-RED-NO-EVIDENCE: ordinary runtime and service-role LINE completion without OAuth refuses',async()=>rolled(async f=>{
 for(const role of [null,'service_role']){
  await f.c.query('SAVEPOINT red_attack');let error:unknown;
  try{
   if(role)await f.c.query('SET LOCAL ROLE service_role');
   await f.c.query(`WITH moment AS (SELECT clock_timestamp() t) UPDATE esign_signers SET
    identity_method='line',email_step_state='completed',email_step_at=moment.t,
    state=state || jsonb_build_object('status','pending_review','identity',jsonb_build_object('method','line','result','completed','attempts',1,'at',moment.t))
    FROM moment WHERE version_id=$1 AND id=$2`,[f.versionId,f.parties[1].userId]);
   await f.c.query('SET CONSTRAINTS ALL IMMEDIATE');
  }catch(e){error=e;}finally{await f.c.query('ROLLBACK TO SAVEPOINT red_attack');}
  assert.ok(error,`S3ALINE-RED-NO-EVIDENCE: ${role??'runtime'} completed LINE without evidence`);
 }
}));
test('S3ALINE-RED-FORGED-DML: baseline full flow DML can forge verified provenance',async()=>rolled(async f=>{
 const head=(await f.c.query("SELECT EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='app.b033_line_flows'::regclass AND attname='esign_session_id') yes")).rows[0].yes;
 if(!head){
  await f.c.query('ALTER TABLE app.b033_line_flows DROP CONSTRAINT b033_line_flows_kind_check');
  await f.c.query("ALTER TABLE app.b033_line_flows ADD CONSTRAINT b033_line_flows_kind_check CHECK(kind IN ('login','bind','invite','unlink','esign_identity'))");
 }
 for(const role of [null,'service_role']){
  await f.c.query('SAVEPOINT forge');let error:unknown;
  try{
   if(role)await f.c.query('SET LOCAL ROLE service_role');
   await f.c.query(`INSERT INTO app.b033_line_flows(flow_hash,kind,line_channel_id,persona,state_hash,nonce_hash,expires_at,
     org_id,user_id,browser_hash,csrf_hash,pkce_hash,oauth_started_at,verified_hash,verified_at,return_path)
     VALUES($1,'esign_identity',$2,'tenant',$1,$1,now()+interval '5 minutes',$3,$4,$1,$1,$1,now(),$5,now(),'/t/lease')`,
     ['e'.repeat(64),f.channel,f.parties[1].orgId,f.parties[1].userId,providerUserHash('synthetic-provider','U'+'2'.repeat(32),LINE_TEST_PEPPER)]);
  }catch(e){error=e;}finally{await f.c.query('ROLLBACK TO SAVEPOINT forge');}
  assert.ok(error,`S3ALINE-RED-FORGED-DML: ${role??'runtime'} forged verified flow by plain INSERT`);
  assert.equal((error as {code:string}).code,'42501','must be provenance/ACL refusal, not a missing column or shape failure');
 }
}));
