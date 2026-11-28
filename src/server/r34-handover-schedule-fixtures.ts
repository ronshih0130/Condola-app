import { randomBytes, randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { ORG_ID, USERS } from './ids';
import { resetAndSeed } from './seed';
import { cloneTestDatabase } from './test-database-clone';
import { disposableDbUrl } from './test-disposable-db';
export { ORG_ID, USERS };
export type Who = keyof typeof USERS;
export type View = {status:string;expectedRevision:number;contextFingerprint:string;intentRevision:number;noticeRevision:number;[key:string]:unknown};
export async function scheduleHarness() {
 disposableDbUrl(process.env.DATABASE_URL,process.env.CONDOLA_RLS_DISPOSABLE);
 const clone=await cloneTestDatabase();
 const connections=new Set<Client>();
 async function connect() { const c=new Client({connectionString:process.env.DATABASE_URL}); await c.connect();connections.add(c);return c; }
 const db=await connect();const sessions={} as Record<Who,string>;
 const demo=process.env.DEMO_MODE,key=process.env.ID_DOC_ENCRYPTION_KEY;
 try {process.env.DEMO_MODE='true';process.env.ID_DOC_ENCRYPTION_KEY=randomBytes(32).toString('hex');await resetAndSeed();}
 finally {if(demo===undefined)delete process.env.DEMO_MODE;else process.env.DEMO_MODE=demo;if(key===undefined)delete process.env.ID_DOC_ENCRYPTION_KEY;else process.env.ID_DOC_ENCRYPTION_KEY=key;}
 for(const who of Object.keys(USERS) as Who[]) {
  sessions[who]=randomUUID();
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')",[sessions[who],USERS[who],randomUUID()]);
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,now(),'2026-10-22','2026-10-22','portal')",[USERS[who]]);
 }
 await db.query("UPDATE organizations SET feature_flags=feature_flags||'{\"brand_v2\":true,\"brand_v3\":true,\"handover_records\":true,\"handover_schedule\":true,\"tenant_intent\":true,\"move_out_notice\":true}'::jsonb WHERE id=$1",[ORG_ID]);
 for(const key of ['handover_records','handover_schedule','tenant_intent','move_out_notice'])
  await db.query("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",[key,ORG_ID]);
 async function begin(who:Who='admin',read=false) {
  const c=await connect();await c.query(read?'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY':'BEGIN');
  await c.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)",[USERS[who],ORG_ID]);
  await c.query(read?'SET LOCAL ROLE authenticated':'SET LOCAL ROLE service_role');return c;
 }
 async function close(c:Client) {try {await c.query('ROLLBACK');}finally {await c.end();connections.delete(c);}}
 async function call(c:Client,name:string,args:unknown[],who:Who='admin') {
  const values=[ORG_ID,ORG_ID,'live',sessions[who],...args];
  return (await c.query(`SELECT app.${name}(${values.map((_,i)=>'$'+(i+1)).join(',')}) r`,values)).rows[0].r as View;
 }
 async function read(lease:string,who:Who='admin',cursor:number|null=null) {
  const c=await begin(who,true);try{return await call(c,'r34_read_handover_schedule',[lease,cursor,false],who);}finally{await close(c);}
 }
 const args=(lease:string,v:View,date='2026-12-01',time:string|null=null,note='',request=randomUUID())=>[lease,request,v.expectedRevision,v.contextFingerprint,v.intentRevision,v.noticeRevision,date,time,note,false];
 async function save(lease:string,v:View,date='2026-12-01',time:string|null=null,note='',who:Who='admin',request=randomUUID()) {
  const c=await begin(who);try {const r=await call(c,'r34_save_handover_schedule',args(lease,v,date,time,note,request),who);await c.query('COMMIT');return r;}finally{await close(c);}
 }
 async function fixture(zone='America/Los_Angeles') {
  const p=(await db.query("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'R34 synthetic','TW','TWD',$2) RETURNING id",[ORG_ID,zone])).rows[0].id;
  const u=(await db.query("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'A','whole_unit') RETURNING id",[ORG_ID,p])).rows[0].id;
  const l=(await db.query("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported',current_date-30,current_date+30,'TWD',10000) RETURNING id",[ORG_ID,p,u])).rows[0].id as string;
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) SELECT $1,$2,id,'primary' FROM contacts WHERE org_id=$1 AND user_id=$3 AND is_tenant",[ORG_ID,l,USERS.tenant]);
  return l;
 }
 return {db,sessions,begin,call,read,args,save,fixture,close,async cleanup(){try{for(const c of [...connections])await close(c);}finally{await clone.cleanup();}}};
}
