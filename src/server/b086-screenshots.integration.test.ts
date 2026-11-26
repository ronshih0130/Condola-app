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

test('TEN-53/MGT-156 own read, confirm roles and MGT-136 accountant history exclusion',async()=>{
 const f=await attached();assert.equal((await read(f.p))?.sha256,hash);
 assert.equal(await read(f.p,'tenant2'),null);
 for(const role of ['admin','manager','accountant'] as const) assert.equal((await read(f.p,role,'confirm'))?.sha256,hash);
 for(const role of ['admin','manager'] as const) assert.equal((await read(f.p,role,'history'))?.sha256,hash);
 for(const role of ['accountant','maintenance','tenant2','owner','owner2'] as const) assert.equal(await read(f.p,role,'history'),null);
 assert.equal(await read(f.p,'maintenance','confirm'),null);assert.equal(await read(f.p,'owner','owner',randomUUID()),null);
 assert.equal(await read(f.p,'coastAdmin','confirm',null,ORG2_ID),null);
 await assert.rejects(gw('b086_bytes',[f.i,null],'tenant2'));
 await assert.rejects(gw('b086_prepare',[randomUUID(),f.lease,null,'image/png',png.length],'admin'));
 await assert.rejects(gw('b086_prepare',[randomUUID(),f.lease,null,'image/png',png.length],'tenant',ORG2_ID));
 // Live role and session revocation are checked at each read.
 await db.query("UPDATE org_members SET status='suspended' WHERE org_id=$1 AND user_id=$2",[ORG_ID,USERS.manager]);
 try{assert.equal(await read(f.p,'manager','confirm'),null);}finally{await db.query("UPDATE org_members SET status='active' WHERE org_id=$1 AND user_id=$2",[ORG_ID,USERS.manager]);}
 await db.query('UPDATE auth_sessions SET revoked_at=clock_timestamp() WHERE id=$1',[sid.tenant]);
 try{await assert.rejects(read(f.p));}finally{await db.query('UPDATE auth_sessions SET revoked_at=NULL WHERE id=$1',[sid.tenant]);}
});

test('TEN-53-AC2/6 retry, first hash wins, attached upload refused, cross-lease and atomic rollback',async()=>{
 const f=await fixture(),other=await fixture(),req=randomUUID();const i=await prepare(f.lease,null,req);
 assert.equal(await prepare(f.lease,null,req),i);
 await assert.rejects(gw('b086_prepare',[req,f.lease,null,'image/jpeg',png.length]));
 await assert.rejects(submit(f.lease,i));
 assert.equal((await db.query('SELECT count(*)::int n FROM payments WHERE lease_id=$1',[f.lease])).rows[0].n,0);
 await verify(i);await verify(i);await assert.rejects(verify(i,'b'.repeat(64)));
 await assert.rejects(submit(other.lease,i));
 const a=await submit(f.lease,i);const b=await submit(f.lease,i);assert.equal(a?.paymentId,b?.paymentId);assert.equal(b?.replayed,true);
 await assert.rejects(submit(f.lease,i,101));await assert.rejects(verify(i));await assert.rejects(gw('b086_discard',[i]));
 assert.equal((await db.query('SELECT count(*)::int n FROM app.b086_report_screenshots WHERE intent_id=$1',[i])).rows[0].n,1);
 const ii=await prepare(f.lease);await verify(ii);await assert.rejects(submit(f.lease,ii,100000));
 assert.equal((await db.query('SELECT status FROM app.b086_upload_intents WHERE id=$1',[ii])).rows[0].status,'verified');
});

const edit=(p:string,i:string|null=null,req=randomUUID())=>gw('b117_change_report',[req,p,'edit',101,'2090-04-04','54321','',false,i]);
test('TEN-53-AC8/9 edits retain or replace immutable assets; withdrawn tenant has no action',async()=>{
 const f=await attached();const e=await edit(f.p);assert.equal(e?.status,'changed');const p=e!.newPaymentId as string;
 assert.equal((await read(p))?.sha256,hash);assert.equal((await read(f.p))?.sha256,hash);
 assert.equal(await read(f.p,'accountant','confirm'),null);assert.equal(await read(f.p,'accountant','history'),null);
 const i=await prepare(f.lease,p);await verify(i,'c'.repeat(64));const req=randomUUID();const newer=await edit(p,i,req);
 assert.equal((await edit(p,i,req))?.newPaymentId,newer?.newPaymentId);
 assert.equal((await edit(p,null,req))?.status,'conflict');
 assert.equal((await read(newer!.newPaymentId as string))?.sha256,'c'.repeat(64));
 assert.equal((await read(p,'admin','history'))?.sha256,hash);
 await gw('b117_change_report',[randomUUID(),newer!.newPaymentId,'withdraw',null,null,null,null,false,null]);
 assert.equal(await read(newer!.newPaymentId as string),null);
 assert.equal((await read(newer!.newPaymentId as string,'manager','history'))?.sha256,'c'.repeat(64));
 for(const table of ['b086_report_screenshots','b086_report_screenshot_links']) {
  await assert.rejects(db.query(`UPDATE app.${table} SET org_id=org_id`));
  await assert.rejects(db.query(`DELETE FROM app.${table}`));
  await assert.rejects(db.query(`TRUNCATE app.${table} CASCADE`));
 }
});

async function waitForBlockedWriter() {
 for(let n=0;n<200;n++) {
  if((await db.query("SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).rows[0].n>0) return;
  await new Promise(resolve=>setTimeout(resolve,10));
 }
 assert.fail('concurrent writer never reached the held intent lock');
}
test('TEN-53-AC2 cleanup wins attach race and attach wins cleanup race',async()=>{
 const f=await fixture(),i=await prepare(f.lease);await verify(i);
 const c=await begin();try{
  await call(c,'b086_discard',[i]);
  const waiting=submit(f.lease,i);const rejection=assert.rejects(waiting);
  await waitForBlockedWriter();await c.query('COMMIT');await rejection;
 }finally{await close(c);}
 assert.equal((await db.query('SELECT count(*)::int n FROM payments WHERE lease_id=$1',[f.lease])).rows[0].n,0);
 assert.equal((await db.query("SELECT count(*)::int n FROM app.handover_gc_tombstones WHERE storage_path LIKE $1",['%/'+i+'/sealed'])).rows[0].n,1);
 await gw('b086_discard',[i]);await assert.rejects(verify(i));
 const ii=await prepare(f.lease);await verify(ii);const d=await begin();try{
  const r=await call(d,'b086_submit',[f.lease,ii,100,'2090-04-03','12345','']);assert.equal(r?.status,'submitted');
  const waiting=gw('b086_discard',[ii]);const rejection=assert.rejects(waiting);
  await waitForBlockedWriter();await d.query('COMMIT');await rejection;
 }finally{await close(d);}
 assert.equal((await db.query("SELECT count(*)::int n FROM app.handover_gc_tombstones WHERE storage_path LIKE $1",['%/'+ii+'/sealed'])).rows[0].n,0);
});

test('flag-OFF DB gateways fail closed with no writes; private tables and helpers deny raw access',async()=>{
 const f=await attached();await flags(false);
 try{
  const before=(await db.query('SELECT count(*)::int n FROM app.b086_upload_intents')).rows[0].n;
  for(const [fn,args] of [['b086_prepare',[randomUUID(),f.lease,null,'image/png',9]],['b086_bytes',[f.i,null]],['b086_submit',[f.lease,f.i,100,'2090-04-03','12345','']],['b086_discard',[f.i]]] as const)
   assert.equal((await gw(fn,[...args]))?.status,'disabled');
  assert.equal(await read(f.p),null);assert.equal((await db.query('SELECT count(*)::int n FROM app.b086_upload_intents')).rows[0].n,before);
 }finally{await flags();}
 for(const table of ['b086_upload_intents','b086_report_screenshots','b086_report_screenshot_links']) {
  assert.equal((await db.query('SELECT relrowsecurity r FROM pg_class WHERE oid=$1::regclass',['app.'+table])).rows[0].r,true);
  for(const role of ['anon','authenticated','service_role']) assert.equal((await db.query("SELECT has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') p",[role,'app.'+table])).rows[0].p,false);
 }
 for(const fn of ['app.b086_attach(uuid,uuid,uuid,uuid,uuid,text)','app.b086_admit(uuid,uuid,text,uuid)','app.b086_tenant(uuid,uuid,uuid)'])
  for(const role of ['anon','authenticated','service_role']) assert.equal((await db.query("SELECT has_function_privilege($1,$2,'EXECUTE') p",[role,fn])).rows[0].p,false);
});

test('MGT-156-AC5 owner only through complete confirmed issued-statement provenance',async()=>{
 const {confirmPayment}=await import('./domain');
 const f=await attached();
 const owner=(await db.query('SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_owner',[ORG_ID,USERS.owner])).rows[0].id;
 await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')",[ORG_ID,f.property,owner]);
 const staff={userId:USERS.admin,sessionId:sid.admin,email:'',name:'Synthetic',kind:'staff',role:'admin',orgId:ORG_ID,liveOrgId:ORG_ID,environment:'live',locale:'en',calendar:'gregorian',leaseId:null} as const;
 await confirmPayment(staff,f.p);
 const transaction=(await db.query('SELECT ledger_transaction_id FROM payments WHERE id=$1',[f.p])).rows[0].ledger_transaction_id;
 const statement=(await db.query("INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,rent_received_minor,closing_balance_minor,issued_at) VALUES($1,$2,'TWD','2090-04-01','2090-04-30','issued',100,100,clock_timestamp()) RETURNING id",[ORG_ID,owner])).rows[0].id;
 await db.query("INSERT INTO owner_statement_lines(org_id,statement_id,property_id,line_type,description,amount_minor,ledger_transaction_id) VALUES($1,$2,$3,'rent','Synthetic',100,$4)",[ORG_ID,statement,f.property,transaction]);
 assert.equal((await read(f.p,'owner','owner',statement))?.sha256,hash);
 assert.equal(await read(f.p,'owner2','owner',statement),null);
 assert.equal(await read(f.p,'owner','owner',randomUUID()),null);
 assert.equal(await read(f.p,'accountant','confirm'),null);
 assert.equal(await read(f.p,'accountant','history'),null);
 await db.query('UPDATE owner_statement_lines SET ledger_transaction_id=NULL WHERE statement_id=$1',[statement]);
 assert.equal(await read(f.p,'owner','owner',statement),null);
 await db.query('UPDATE owner_statement_lines SET ledger_transaction_id=$2 WHERE statement_id=$1',[statement,transaction]);
 await db.query("UPDATE property_owners SET effective_to=current_date WHERE property_id=$1",[f.property]);
 assert.equal(await read(f.p,'owner','owner',statement),null);
});

test('expiry enrolls only unbound objects; discarded keys cannot resurrect',async()=>{
 const f=await fixture(),i=await prepare(f.lease);await verify(i);
 // Operator fixture time travel only: not an application mutation capability.
 await db.query('ALTER TABLE app.b086_upload_intents DISABLE TRIGGER USER');
 try{await db.query("UPDATE app.b086_upload_intents SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[i]);}
 finally{await db.query('ALTER TABLE app.b086_upload_intents ENABLE TRIGGER USER');}
 await assert.rejects(submit(f.lease,i));await assert.rejects(verify(i));
 await db.query('SELECT app.b086_expire(100)');
 assert.equal((await db.query('SELECT status FROM app.b086_upload_intents WHERE id=$1',[i])).rows[0].status,'discarded');
 assert.equal((await db.query("SELECT count(*)::int n FROM app.handover_gc_tombstones WHERE storage_path LIKE $1",['%/'+i+'/sealed'])).rows[0].n,1);
});


test('TEN-53/MGT-156 real DB adapter roundtrip and revocation after byte read',async()=>{
 const {prepareScreenshot,uploadScreenshot,openScreenshot}=await import('./b086-screenshots');
 const {recordPayment}=await import('./domain');
 const f=await fixture();
 const session={userId:USERS.tenant,sessionId:sid.tenant,email:'',name:'Synthetic',kind:'tenant',role:null,orgId:ORG_ID,liveOrgId:ORG_ID,environment:'live',locale:'en',calendar:'gregorian',leaseId:f.lease} as const;
 const prepared=await prepareScreenshot(session,{requestId:randomUUID(),leaseId:f.lease,mime:'image/png',size:png.length});
 const intent=prepared.intentId as string;
 let stored:Uint8Array|undefined;
 const seal=async(_path:string,b:Uint8Array)=>{stored=new Uint8Array(b);};
 await uploadScreenshot(session,intent,async()=>png,{seal});
 const result=await recordPayment(session,{leaseId:f.lease,screenshotIntentId:intent,amountMajor:1,paidOn:'2090-04-03',last5:'12345',reference:''});
 assert.equal((await recordPayment(session,{leaseId:f.lease,screenshotIntentId:intent,amountMajor:1,paidOn:'2090-04-03',last5:'12345',reference:''})).paymentId,result.paymentId);
 assert.deepEqual((await openScreenshot(session,{paymentId:result.paymentId,view:'own'},{read:async()=>stored!}))?.bytes,new Uint8Array(png));
 try {
  await assert.rejects(openScreenshot(session,{paymentId:result.paymentId,view:'own'},{read:async()=>{
   await db.query('UPDATE auth_sessions SET revoked_at=clock_timestamp() WHERE id=$1',[sid.tenant]);return stored!;
  }}));
 }finally{await db.query('UPDATE auth_sessions SET revoked_at=NULL WHERE id=$1',[sid.tenant]);}
});

test('MGT-156-AC6 rejected evidence persists and is absent from accountant history',async()=>{
 const {rejectPayment}=await import('./domain');const f=await attached();
 const staff={userId:USERS.admin,sessionId:sid.admin,email:'',name:'Synthetic',kind:'staff',role:'admin',orgId:ORG_ID,liveOrgId:ORG_ID,environment:'live',locale:'en',calendar:'gregorian',leaseId:null} as const;
 await rejectPayment(staff,f.p,'Synthetic test rejection');
 assert.equal((await read(f.p))?.sha256,hash);assert.equal((await read(f.p,'manager','history'))?.sha256,hash);
 assert.equal(await read(f.p,'accountant','history'),null);assert.equal(await read(f.p,'accountant','confirm'),null);
 assert.equal((await db.query('SELECT app.b086_gc_safe($1) safe',[`org/${ORG_ID}/payment-reports/${f.i}/sealed`])).rows[0].safe,false);
});

test('malformed and missing flags fail closed, and expired sessions cannot read',async()=>{
 const f=await attached();
 for(const value of [{enabled:'true',allowed_org_ids:[ORG_ID]},{enabled:true,allowed_org_ids:{}},{enabled:true,allowed_org_ids:[]}]) {
  await db.query("UPDATE platform_settings SET value=$1::jsonb WHERE key='tenant_payment_screenshots'",[JSON.stringify(value)]);
  assert.equal(await read(f.p),null);
 }
 await db.query("DELETE FROM platform_settings WHERE key='tenant_payment_screenshots'");assert.equal(await read(f.p),null);await flags();
 await db.query("UPDATE auth_sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",[sid.tenant]);
 try{await assert.rejects(read(f.p));}finally{await db.query("UPDATE auth_sessions SET expires_at=clock_timestamp()+interval '2 hours' WHERE id=$1",[sid.tenant]);}
});
