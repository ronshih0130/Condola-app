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
 for(const fn of ['app.b086_attach(uuid,uuid,uuid,uuid,uuid,text,boolean)','app.b086_admit(uuid,uuid,text,uuid)','app.b086_tenant(uuid,uuid,uuid)'])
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
 // MGT-156-AC5: the owner-facing metadata reader uses the same gateway and statement pin.
 const {screenshotListed}=await import('./b086-screenshots');
 const session={userId:USERS.owner,sessionId:sid.owner,email:'',name:'Synthetic',kind:'owner',role:null,orgId:ORG_ID,liveOrgId:ORG_ID,environment:'live',locale:'en',calendar:'gregorian',leaseId:null} as const;
 assert.equal(await screenshotListed(session,f.p,{},statement),true);
 assert.equal(await screenshotListed(session,f.p),false);
 const otherStatement=(await db.query("INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,issued_at) SELECT org_id,id,'TWD','2090-04-01','2090-04-30','issued',clock_timestamp() FROM contacts WHERE user_id=$1 AND org_id=$2 AND is_owner RETURNING id",[USERS.owner2,ORG_ID])).rows[0];
 assert.ok(otherStatement);
 assert.equal(await screenshotListed(session,f.p,{},otherStatement.id),false);
 const unrelated=(await db.query("SELECT id FROM owner_statements WHERE owner_contact_id=$1 AND status='issued' AND id<>$2 ORDER BY id LIMIT 1",[owner,statement])).rows[0];
 assert.ok(unrelated);
 assert.equal(await screenshotListed(session,f.p,{},unrelated.id),false);
 const {recordPayment}=await import('./domain');
 const tenant={userId:USERS.tenant,sessionId:sid.tenant,email:'',name:'Synthetic',kind:'tenant',role:null,orgId:ORG_ID,liveOrgId:ORG_ID,environment:'live',locale:'en',calendar:'gregorian',leaseId:f.lease} as const;
 const bare=await recordPayment(tenant,{leaseId:f.lease,amountMajor:2,paidOn:'2026-05-04',last5:'12345',reference:''});
 await confirmPayment(staff,bare.paymentId);
 const bareLedger=(await db.query("SELECT ledger_transaction_id FROM payments WHERE id=$1",[bare.paymentId])).rows[0].ledger_transaction_id;
 const bareStatement=(await db.query("INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,rent_received_minor,closing_balance_minor,issued_at) VALUES($1,$2,'TWD','2026-05-01','2026-05-31','issued',200,200,clock_timestamp()) RETURNING id",[ORG_ID,owner])).rows[0].id;
 await db.query("INSERT INTO owner_statement_lines(org_id,statement_id,property_id,line_type,description,amount_minor,ledger_transaction_id) VALUES($1,$2,$3,'rent','Synthetic',200,$4)",[ORG_ID,bareStatement,f.property,bareLedger]);
 const {ownerStatementRentPayments}=await import('./owner-rent-payments');
 assert.deepEqual(await ownerStatementRentPayments(session,bareStatement),[{paymentId:bare.paymentId,date:'2026-05-04',amountMinor:'200',currency:'TWD',fromTenantReport:true}]);
 assert.equal(await screenshotListed(session,bare.paymentId,{},bareStatement),false);
 assert.equal(await screenshotListed(session,f.p,{},bareStatement),false);


 // TEN-53/MGT-156 trial pause must not remove tenant or owner evidence.
 const paused=await connection();
 try{
  await paused.query('BEGIN');
  await paused.query("UPDATE organizations SET feature_flags=feature_flags||'{\"pricing_trial\":true}'::jsonb WHERE id=$1",[ORG_ID]);
  await paused.query("INSERT INTO platform_settings(key,value) VALUES('pricing_trial',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",[ORG_ID]);
  await paused.query("INSERT INTO app.b056_org_trials(org_id,trial_plan,trial_source,trial_ends_at) VALUES($1,'standard','legacy',clock_timestamp()-interval '1 day') ON CONFLICT(org_id) DO UPDATE SET trial_plan='standard',trial_source='legacy',trial_started_at=NULL,trial_ends_at=EXCLUDED.trial_ends_at,paid_plan=NULL,paid_activated_at=NULL,paid_apply_request_id=NULL,paid_request_created_at=NULL,kept_member_id=NULL",[ORG_ID]);
  for(const who of ['tenant','owner','manager'] as const) assert.equal((await paused.query('SELECT app.b056_member_paused($1,$2) paused',[ORG_ID,USERS[who]])).rows[0].paused,true);
  for(const who of ['tenant','owner'] as const) {
   await paused.query("SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),set_config('app.env','live',true)",[USERS[who],ORG_ID]);
   await paused.query('SET LOCAL ROLE service_role');
   assert.equal((await call(paused,'b086_read',[who,f.p,who==='tenant'?'own':'owner',who==='owner'?statement:null],who))?.sha256,hash);
   await paused.query('RESET ROLE');
  }
  await paused.query("SELECT set_config('request.jwt.claim.sub',$1,true)",[USERS.manager]);await paused.query('SET LOCAL ROLE service_role');
  await assert.rejects(call(paused,'b086_read',['staff',f.p,'history',null],'manager'),/errors.forbidden/);
 }finally{await close(paused);}


 // Organization calendar boundary remains correct even when the DB session date differs.
 const calendar=await begin('owner');
 try{
  await calendar.query('RESET ROLE');
  await calendar.query("UPDATE organizations SET timezone='Asia/Taipei' WHERE id=$1",[ORG_ID]);
  await calendar.query("SELECT set_config('TimeZone',CASE WHEN (clock_timestamp() AT TIME ZONE 'Etc/GMT+12')::date <> (clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date THEN 'Etc/GMT+12' ELSE 'Etc/GMT-14' END,true)");
  assert.equal((await calendar.query("SELECT current_date <> (clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date different")).rows[0].different,true);
  await calendar.query("UPDATE property_owners SET effective_from=(clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date,effective_to=(clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date+1 WHERE property_id=$1",[f.property]);
  await calendar.query('SET LOCAL ROLE service_role');
  assert.equal((await call(calendar,'b086_read',['owner',f.p,'owner',statement],'owner'))?.sha256,hash);
  await calendar.query('RESET ROLE');
  await calendar.query("UPDATE property_owners SET effective_from=(clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date-1,effective_to=(clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date WHERE property_id=$1",[f.property]);
  await calendar.query('SET LOCAL ROLE service_role');
  assert.equal(await call(calendar,'b086_read',['owner',f.p,'owner',statement],'owner'),null);
 }finally{await close(calendar);}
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

test('MGT-156-AC5 / MGT-27: equal-money correction replaces confirmed screenshot sources',async()=>{
 const {confirmPayment,generateStatement}=await import('./domain');
 const {statementPreview}=await import('./statement-preview');
 const {recordStatementVersion}=await import('./owner-net-ledger');
 const {ownerStatementRentPayments}=await import('./owner-rent-payments');
 const {screenshotListed}=await import('./b086-screenshots');
 const staff={userId:USERS.admin,sessionId:sid.admin,email:'',name:'Synthetic',kind:'staff',role:'admin',orgId:ORG_ID,liveOrgId:ORG_ID,environment:'live',locale:'en',calendar:'gregorian',leaseId:null} as const;
 const reader={...staff,kind:'owner',role:null,userId:randomUUID(),sessionId:randomUUID()} as const;
 await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')",[reader.userId,reader.userId+'@example.invalid']);
 await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')",[reader.sessionId,reader.userId,randomUUID()]);
 const owner=(await db.query("INSERT INTO contacts(org_id,user_id,is_owner,display_name) VALUES($1,$2,true,'Synthetic owner') RETURNING id",[ORG_ID,reader.userId])).rows[0].id;
 const mandate=(property:string)=>db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')",[ORG_ID,property,owner]);
 const first=await attached();
 await mandate(first.property);
 await confirmPayment(staff,first.p);
 const month='2090-04';
 // MGT-197: under 3.0 a report needs the owner's management fee.
 const fee=(await db.query("INSERT INTO fee_rules(org_id,name,purpose,kind,currency,fixed_amount_minor) VALUES($1,'Synthetic','management_fee','fixed','TWD',0) RETURNING id",[ORG_ID])).rows[0].id;
 await db.query("INSERT INTO management_agreements(org_id,owner_contact_id,fee_rule_id,effective_from) VALUES($1,$2,$3,'2020-01-01')",[ORG_ID,owner,fee]);
 const preview=await statementPreview(staff,owner,month);
 const {statementId:id}=await generateStatement(staff,{ownerContactId:owner,month,previewFingerprint:preview?.fingerprint});
 const visible=(p:string)=>screenshotListed(reader,p,{},id);
 assert.equal(await visible(first.p),true);
 const next=await attached();
 // Confirmed before the property had an owner, so it stays in its own month. With an owner whose report is issued it would count in the next one (MGT-200).
 await confirmPayment(staff,next.p);
 await mandate(next.property);
 // Forgotten until April's report was issued: it counts in May, and correcting April for another reason doesn't pull it in (MGT-200).
 const forgotten=await attached();
 await mandate(forgotten.property);
 await confirmPayment(staff,forgotten.p);
 // Still authorized today for BOTH properties. Only the second is in the corrected period.
 await db.query("UPDATE property_owners SET effective_to='2089-12-31' WHERE property_id=$1",[first.property]);
 assert.equal(await visible(first.p),true);
 assert.equal(await visible(next.p),false);
 // Only the write requires B014. Both screenshot checks exercise ledger OFF.
 const prior=(await db.query("SELECT value::text FROM platform_settings WHERE key='owner_net_ledger'")).rows[0];
 let correction;
 try {
  await db.query(`INSERT INTO platform_settings(key,value) VALUES('owner_net_ledger',jsonb_build_object('enabled',true,
    'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`,[ORG_ID]);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags || '{"owner_net_ledger":true}'::jsonb WHERE id=$1`,[ORG_ID]);
  correction=await recordStatementVersion(staff,{statementId:id,requestId:randomUUID(),reason:'Correct mandate dates'});
 } finally {
  await db.query("UPDATE organizations SET feature_flags=feature_flags-'owner_net_ledger' WHERE id=$1",[ORG_ID]);
  if(prior) await db.query("UPDATE platform_settings SET value=$1::jsonb WHERE key='owner_net_ledger'",[prior.value]);
  else await db.query("DELETE FROM platform_settings WHERE key='owner_net_ledger'");
 }
 assert.equal(correction.state,'recorded');
 assert.equal((await db.query("SELECT id FROM payments WHERE status='confirmed' AND id=ANY($1::uuid[])",[[first.p,next.p]])).rowCount,2);
 assert.deepEqual((await db.query("SELECT paid_on::text,report_month::text FROM payments WHERE id=ANY($1::uuid[]) ORDER BY report_month NULLS FIRST",[[next.p,forgotten.p]])).rows.map(r=>[r.paid_on.slice(0,7),r.report_month]),[[month,null],[month,'2090-05-01']]);
 assert.equal(await visible(forgotten.p),false);
 assert.equal(await visible(first.p),false);
 assert.equal(await visible(next.p),true);
 assert.deepEqual((await ownerStatementRentPayments(reader,id,correction.versionId))?.map(p=>p.paymentId),[next.p]);
 assert.equal(await ownerStatementRentPayments(reader,id,null),null);
 await db.query("UPDATE property_owners SET effective_to=current_date-1 WHERE property_id=$1",[next.property]);
 assert.equal(await visible(next.p),false);
 assert.equal(await ownerStatementRentPayments(reader,id),null);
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
 const result=await recordPayment(session,{leaseId:f.lease,screenshotIntentId:intent,amountMajor:1,paidOn:'2026-04-03',last5:'12345',reference:''});
 assert.equal((await recordPayment(session,{leaseId:f.lease,screenshotIntentId:intent,amountMajor:1,paidOn:'2026-04-03',last5:'12345',reference:''})).paymentId,result.paymentId);
 assert.deepEqual((await openScreenshot(session,{paymentId:result.paymentId,view:'own'},{read:async()=>stored!}))?.bytes,new Uint8Array(png));
 try {
  await assert.rejects(openScreenshot(session,{paymentId:result.paymentId,view:'own'},{read:async()=>{
   await db.query('UPDATE auth_sessions SET revoked_at=clock_timestamp() WHERE id=$1',[sid.tenant]);return stored!;
  }}));
 }finally{await db.query('UPDATE auth_sessions SET revoked_at=NULL WHERE id=$1',[sid.tenant]);}
});

test('a screenshot report dated after today saves nothing, and its screenshot can be sent again',async()=>{
 const {submitScreenshotReport}=await import('./b086-screenshots');
 const f=await fixture(),i=await prepare(f.lease);await verify(i);
 const session={userId:USERS.tenant,sessionId:sid.tenant,email:'',name:'Synthetic',kind:'tenant',role:null,orgId:ORG_ID,liveOrgId:ORG_ID,environment:'live',locale:'en',calendar:'gregorian',leaseId:f.lease} as const;
 const send=(paidOn:string,intent=i)=>submitScreenshotReport(session,{leaseId:f.lease,screenshotIntentId:intent,amountMinor:100,paidOn,last5:'12345',reference:''});
 const refused=(name:string)=>(error:unknown)=>(error as {key?:string}).key===name;
 await assert.rejects(send('2099-01-01'),refused('errors.paidFuture'));
 assert.equal((await db.query('SELECT count(*)::int n FROM payments WHERE lease_id=$1',[f.lease])).rows[0].n,0);
 assert.equal((await db.query('SELECT status FROM app.b086_upload_intents WHERE id=$1',[i])).rows[0].status,'verified');
 assert.equal((await db.query('SELECT count(*)::int n FROM app.b086_report_screenshots WHERE intent_id=$1',[i])).rows[0].n,0);
 const saved=await send('2026-03-31');
 assert.equal((await send('2026-03-31')).paymentId,saved.paymentId);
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

test('TEN-53-AC8 B117 rejects other lease and other actor intents without replacing the report',async()=>{
 const f=await attached(),other=await attached();
 const foreignLease=await prepare(other.lease,other.p);await verify(foreignLease);
 const ownOtherActor=await gw('b086_prepare',[randomUUID(),f.lease,null,'image/png',png.length],'tenant2');
 const actorIntent=ownOtherActor!.intentId as string;await gw('b086_bytes',[actorIntent,hash],'tenant2');
 // Isolate actor/session binding from edit-payment binding in this operator-only fixture.
 await db.query('ALTER TABLE app.b086_upload_intents DISABLE TRIGGER USER');
 try{await db.query('UPDATE app.b086_upload_intents SET edit_payment_id=$2 WHERE id=$1',[actorIntent,f.p]);}
 finally{await db.query('ALTER TABLE app.b086_upload_intents ENABLE TRIGGER USER');}
 for(const intent of [foreignLease,actorIntent]) {
  await assert.rejects(edit(f.p,intent));
  assert.equal((await db.query('SELECT status FROM payments WHERE id=$1',[f.p])).rows[0].status,'submitted');
  assert.equal((await db.query('SELECT count(*)::int n FROM payments WHERE replaces_payment_id=$1',[f.p])).rows[0].n,0);
  assert.equal((await db.query('SELECT status FROM app.b086_upload_intents WHERE id=$1',[intent])).rows[0].status,'verified');
 }
});

test('TEN-53 effective v3 uses real org states with either env v2 value and retains item gates',async()=>{
 const f=await fixture();
 // brandV3ReadForOrg / b120_brand: (env v2 OR org v2) AND org v3.
 // organizations_brand_v3_needs_v2 disallows org v3 ON with org v2 OFF.
 for(const envV2 of [false,true]) {
  const c=await begin();
  const prepared=async(expected:string)=>assert.equal((await call(c,'b086_prepare',[randomUUID(),f.lease,null,'image/png',png.length,envV2]))?.status,expected);
  const orgFlags=async(patch:Record<string,boolean>)=>{
   await c.query('RESET ROLE');
   await c.query('UPDATE organizations SET feature_flags=feature_flags||$2::jsonb WHERE id=$1',[ORG_ID,JSON.stringify(patch)]);
   await c.query('SET LOCAL ROLE service_role');
  };
  const platform=async(enabled:boolean,allowed:string[])=>{
   await c.query('RESET ROLE');
   await c.query("UPDATE platform_settings SET value=$1::jsonb WHERE key='tenant_payment_screenshots'",[JSON.stringify({enabled,allowed_org_ids:allowed})]);
   await c.query('SET LOCAL ROLE service_role');
  };
  try{
   await orgFlags({brand_v2:true,brand_v3:true,tenant_payment_screenshots:true});
   await platform(true,[ORG_ID]);await prepared('prepared');
   await orgFlags({brand_v3:false});await prepared('disabled');
   await orgFlags({brand_v3:true,tenant_payment_screenshots:false});await prepared('disabled');
   await orgFlags({tenant_payment_screenshots:true});
   await platform(false,[ORG_ID]);await prepared('disabled');
   await platform(true,[]);await prepared('disabled');
   await platform(true,[ORG_ID]);await prepared('prepared');
  }finally{await close(c);}
 }
});

test('TEN-53 demo reset with attached screenshots tombstones before deleting private rows',async()=>{
 const {captureHandoverBeforeDemoReset}=await import('./handover-demo-reset');
 const f=await attached(),c=await connection();const saved=process.env.DEMO_MODE;
 try{
  process.env.DEMO_MODE='true';await c.query('BEGIN');await captureHandoverBeforeDemoReset(c);
  for(const table of ['b086_report_screenshot_links','b086_report_screenshots','b086_upload_intents'])assert.equal((await c.query(`SELECT count(*)::int n FROM app.${table}`)).rows[0].n,0);
  assert.equal((await c.query('SELECT app.b086_gc_safe($1) safe',[`org/${ORG_ID}/payment-reports/${f.i}/sealed`])).rows[0].safe,true);
  assert.equal((await c.query("SELECT count(*)::int n FROM app.handover_gc_tombstones WHERE storage_path=$1 AND reason='demo_reset'",[`org/${ORG_ID}/payment-reports/${f.i}/sealed`])).rows[0].n,1);
 }finally{if(saved===undefined)delete process.env.DEMO_MODE;else process.env.DEMO_MODE=saved;await close(c);}
});

test('TEN-53 screenshot submit preserves tenant balance error keys and precedence',async()=>{
 // Same open-invoice/line and pending-report balance fixture as B087/B117.
 const f=await fixture(),i=await prepare(f.lease);await verify(i);
 const balance=async()=>Number((await db.query('SELECT balance_minor FROM invoices WHERE id=$1',[f.invoice])).rows[0].balance_minor);
 assert.equal(await balance(),100000);
 const refused=async(intent:string,amount:number,key:string)=>{
  const payments=(await db.query('SELECT id,status,amount_minor FROM payments WHERE lease_id=$1 ORDER BY id',[f.lease])).rows;
  const links=(await db.query('SELECT count(*)::int n FROM app.b086_report_screenshots WHERE intent_id=$1',[intent])).rows[0].n;
  await assert.rejects(submit(f.lease,intent,amount),(e:unknown)=>(e as Error).message===key);
  assert.deepEqual((await db.query('SELECT id,status,amount_minor FROM payments WHERE lease_id=$1 ORDER BY id',[f.lease])).rows,payments);
  assert.equal((await db.query('SELECT count(*)::int n FROM app.b086_report_screenshots WHERE intent_id=$1',[intent])).rows[0].n,links);
  assert.equal((await db.query('SELECT status FROM app.b086_upload_intents WHERE id=$1',[intent])).rows[0].status,'verified');
 };
 await refused(i,100001,'errors.amountTooHigh');
 assert.equal((await submit(f.lease,i,100))?.status,'submitted');
 const next=await prepare(f.lease);await verify(next);
 assert.equal(await balance(),100000);
 // Both balance and unreported cap exceeded: balance wins, as in domain.recordPayment.
 await refused(next,100001,'errors.amountTooHigh');
 await refused(next,100000,'errors.amountOverUnreported');
 // B117 fixture-only forceStatus pattern; no bill-stop gateway or permission changes.
 await db.query('BEGIN');
 try{
  await db.query('SET LOCAL session_replication_role = replica');
  await db.query("UPDATE invoices SET status='void',void_reason='Synthetic balance fixture' WHERE id=$1",[f.invoice]);
  await db.query('COMMIT');
 }catch(e){await db.query('ROLLBACK');throw e;}
 // The gateway runs on a fresh service-role transaction with normal triggers.
 // No open invoice wins over both amount-too-high and pending-report cap errors.
 await refused(next,1,'errors.noInvoice');
 await refused(next,100001,'errors.noInvoice');
});
