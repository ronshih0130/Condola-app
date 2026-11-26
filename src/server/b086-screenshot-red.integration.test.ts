import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { Client } from 'pg';
import { ORG_ID, ORG2_ID, USERS } from './ids';
import { resetAndSeed } from './seed';
import { cloneTestDatabase } from './test-database-clone';
import { disposableDbUrl } from './test-disposable-db';
// TEN-53-AC2/4/6/8/9; MGT-156-AC4/5/6; MGT-136-AC4. Synthetic disposable DB only.
disposableDbUrl(process.env.DATABASE_URL,process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>|undefined;
let db: Client;
const sid: Record<string,string>={};
const png=Buffer.from([137,80,78,71,13,10,26,10,0]);
const hash=createHash('sha256').update(png).digest('hex');
type Who=keyof typeof USERS;
type Answer=Record<string,unknown>;
const owned=new Set<Client>();
async function connection() { const c=new Client({connectionString:process.env.DATABASE_URL});await c.connect();owned.add(c);return c; }
async function close(c:Client) { try {await c.query('ROLLBACK');}finally{await c.end();owned.delete(c);} }
async function begin(who:Who='tenant',org=ORG_ID) {
 const c=await connection();await c.query('BEGIN');
 await c.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)",[USERS[who],org]);
 await c.query('SET LOCAL ROLE service_role');return c;
}
async function call(c:Client,name:string,args:unknown[],who:Who='tenant',org=ORG_ID):Promise<Answer|null> {
 const all=[org,org,'live',sid[who],...args];
 return (await c.query(`SELECT app.${name}(${all.map((_,n)=>'$'+(n+1)).join(',')}) r`,all)).rows[0].r;
}
async function gw(name:string,args:unknown[],who:Who='tenant',org=ORG_ID) {
 const c=await begin(who,org);try{const r=await call(c,name,args,who,org);await c.query('COMMIT');return r;}finally{await close(c);}
}
async function flags(on=true,org=ORG_ID) {
 await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('brand_v2',true,'brand_v3',true,'tenant_payment_screenshots',$2::boolean,'tenant_report_edit',true) WHERE id=$1",[org,on]);
 for(const k of ['tenant_payment_screenshots','tenant_report_edit']) await db.query("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text,$3::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",[k,ORG_ID,ORG2_ID]);
}
async function fixture() {
 const p=(await db.query("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic B086','TW','TWD','Asia/Taipei') RETURNING id",[ORG_ID])).rows[0].id as string;
 const u=(await db.query("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'Floor','by_room') RETURNING id",[ORG_ID,p])).rows[0].id;
 const room=(await db.query("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,'A') RETURNING id",[ORG_ID,u])).rows[0].id;
 const lease=(await db.query("INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$4,'active','imported','2090-01-01','2090-12-31','TWD',0) RETURNING id",[ORG_ID,p,u,room])).rows[0].id as string;
 for(const [who,role] of [['tenant','primary'],['tenant2','co_tenant']] as const) await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) SELECT $1,$2,id,$4::lease_party_role FROM contacts WHERE org_id=$1 AND user_id=$3 AND is_tenant",[ORG_ID,lease,USERS[who],role]);
 const invoice=(await db.query("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,'TWD','2090-04-05','2090-04-01','open') RETURNING id",[ORG_ID,p,lease,randomUUID()])).rows[0].id;
 await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic',100000,100000)",[ORG_ID,invoice]);
 return {lease,property:p,invoice};
}
async function prepare(lease:string,edit:string|null=null,request=randomUUID()) {const r=await gw('b086_prepare',[request,lease,edit,'image/png',png.length]);assert.equal(r?.status,'prepared');return r!.intentId as string;}
const verify=(i:string,h=hash)=>gw('b086_bytes',[i,h]);
const submit=(lease:string,i:string,amount=100)=>gw('b086_submit',[lease,i,amount,'2090-04-03','12345','']);
const read=(p:string,who:Who='tenant',view='own',statement:string|null=null,org=ORG_ID)=>gw('b086_read',[who==='tenant'||who==='tenant2'?'tenant':who==='owner'||who==='owner2'?'owner':'staff',p,view,statement],who,org);
async function attached() {const f=await fixture();const i=await prepare(f.lease);await verify(i);const r=await submit(f.lease,i);assert.equal(r?.status,'submitted');return {...f,i,p:r!.paymentId as string};}
test.before(async()=>{
 clone=await cloneTestDatabase();db=await connection();const demo=process.env.DEMO_MODE,key=process.env.ID_DOC_ENCRYPTION_KEY;
 try{process.env.DEMO_MODE='true';process.env.ID_DOC_ENCRYPTION_KEY=randomBytes(32).toString('hex');await resetAndSeed();}
 finally{if(demo===undefined)delete process.env.DEMO_MODE;else process.env.DEMO_MODE=demo;if(key===undefined)delete process.env.ID_DOC_ENCRYPTION_KEY;else process.env.ID_DOC_ENCRYPTION_KEY=key;}
 for(const [who,user] of Object.entries(USERS)){sid[who]=randomUUID();await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')",[sid[who],user,randomUUID()]);}
 await flags();await flags(true,ORG2_ID);
});
test.after(async()=>{try{for(const c of [...owned])await close(c);}finally{await clone?.cleanup();}});

// Loadable on base: only existing imports. Missing capability becomes the semantic assertion,
// never an undefined-function/import failure. The marker appears only in assertion text.
test('TEN-53-AC2 verified report screenshot is readable by its submitting tenant',async()=>{
 const capability=(await db.query("SELECT to_regprocedure('app.b086_read(uuid,uuid,text,uuid,text,uuid,text,uuid,boolean)') IS NOT NULL present")).rows[0].present;
 let readable=false;
 if(capability) {
  const f=await attached();const descriptor=await read(f.p);
  readable=descriptor?.sha256===hash && descriptor?.mime==='image/png' && descriptor?.size===png.length;
 }
 assert.equal(readable,true,'B086-RED: tenant cannot read an attached verified report screenshot');
});
