/** Synthetic disposable-DB setup only; no provider network or outbound. */
import { createHmac, randomUUID } from "node:crypto";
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
export const LINE_TEST_SECRET='synthetic-line-secret', LINE_TEST_PEPPER='synthetic-line-pepper';
export const LINE_TEST_SUB='U'+'a'.repeat(32);
export function signedLineToken(nonce:string, extra:Record<string,unknown>={}) {
  const h=Buffer.from(JSON.stringify({alg:'HS256'})).toString('base64url');
  const now=Math.floor(Date.now()/1000);
  const b=Buffer.from(JSON.stringify({iss:'https://access.line.me',aud:'synthetic-login-channel',sub:LINE_TEST_SUB,
    iat:now,exp:now+300,auth_time:now,nonce,...extra})).toString('base64url');
  return `${h}.${b}.${createHmac('sha256',LINE_TEST_SECRET).update(`${h}.${b}`).digest('base64url')}`;
}
export async function lineFixture(c:Client, coTenant=false, expiredRetention=false) {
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
    VALUES($1,$2,$3,$4,$4,$5,$6,'TWD',0,0)`,[lease,ORG_ID,property,unit,'2032-01-01','2033-01-31']);
  if(expiredRetention)await c.query("UPDATE leases SET start_date='1990-01-01',end_date='1991-01-01' WHERE id=$1",[lease]);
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
    await c.query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,role,aud) VALUES($1,$2,'{}',now(),'authenticated','authenticated')`,[user,`${user}@example.test`]);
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
