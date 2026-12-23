import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Client } from 'pg';
import { cloneTestDatabase } from './test-database-clone';
import { disposableDbUrl } from './test-disposable-db';
import { ORG_ID, USERS } from './ids';
import type { Session } from './types';
import { ownerTransferView, recordOwnerTransfer as recordScoped, reverseOwnerTransfer as reverseScoped } from './owner-transfers';
import type { TransferInput,ReverseInput } from './owner-transfer-input';
const scope=(s:Session)=>({userId:s.userId,orgId:s.orgId,liveOrgId:s.liveOrgId,environment:s.environment});
const recordOwnerTransfer=(s:Session,i:TransferInput)=>recordScoped(s,i,scope(s));
const reverseOwnerTransfer=(s:Session,i:ReverseInput)=>reverseScoped(s,i,scope(s));
import { governCustomRole } from "./b017-custom-role-governance";
import { closeMonth, generateStatement, recordPayment } from './domain';
import { confirmUtilityRun, prepareUtilityRun, voidUtilityRun } from "./utility-posting";
import { tenantHomeRead } from "./b090-tenant-home-reader";
import { buildStoredConsent } from "./consent";
import { leaseDetail } from "./queries";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { archiveCommand, archiveScope, archiveView } from "./record-archive";
import { closeStatus, monthCloseReadiness, type CloseChecks } from "./b3-month-close";
import { FlowError, sqlStateForLog } from "./errors";
import { insertTestStatementVersion } from "./test-statement-version";
import { ensureSandbox } from './sandbox';
import { ORG2_ID } from './ids';
disposableDbUrl(process.env.DATABASE_URL,process.env.CONDOLA_RLS_DISPOSABLE);
let clone:Awaited<ReturnType<typeof cloneTestDatabase>>;
test.before(async()=>{clone=await cloneTestDatabase();});test.after(async()=>{await clone.cleanup();});
async function blockedPid(c:Client,owner:number,exclude:number[],relation:boolean) {
 for(let i=0;i<100;i++){
  // Refresh PostgreSQL's transaction-cached activity snapshot before polling.
  await c.query('SELECT pg_catalog.pg_stat_clear_snapshot()');
  const r=await c.query<{pid:number}>(`SELECT a.pid FROM pg_stat_activity a WHERE a.datname=current_database() AND $1=ANY(pg_blocking_pids(a.pid)) AND NOT(a.pid=ANY($2::int[])) AND ($3::boolean=false AND a.query LIKE 'SELECT pg_advisory_xact_lock%' OR $3::boolean=true AND EXISTS(SELECT 1 FROM pg_locks l WHERE l.pid=a.pid AND NOT l.granted AND l.relation='public.ledger_entries'::regclass)) ORDER BY a.pid`,[owner,exclude,relation]);
  if(r.rows.length===1)return r.rows[0].pid;await new Promise(resolve=>setTimeout(resolve,50));
 }throw new Error('Expected owned blocked operation not observed');
}
async function bounded<T>(p:Promise<T>):Promise<T> {let timer:ReturnType<typeof setTimeout>|undefined;try{return await Promise.race([p,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('Operation did not drain')),10000);})]);}finally{if(timer)clearTimeout(timer);}}
async function ordered(c:Client,org:string,first:()=>Promise<unknown>,second:()=>Promise<unknown>) {
 let held=false,primary:unknown,failed=false,cleanup:unknown;const jobs:Promise<unknown>[]=[];
 try{await c.query('BEGIN');held=true;await c.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`,[`condola:owner-transfer-month:${org}`]);const owner=(await c.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  jobs.push(first());jobs[0].catch(()=>{});const a=await blockedPid(c,owner,[],false);
  jobs.push(second());jobs[1].catch(()=>{});await blockedPid(c,owner,[a],false);await c.query('COMMIT');held=false;
 }catch(e){primary=e;failed=true;}
 const cleanupErrors:unknown[]=[];if(held){try{await c.query('ROLLBACK');}catch(e){cleanupErrors.push(e);try{await c.end();}catch(closeError){cleanupErrors.push(closeError);}}}try{await bounded(Promise.allSettled(jobs));}catch(e){cleanupErrors.push(e);}if(cleanupErrors.length)cleanup=new AggregateError(cleanupErrors,'Coordinator cleanup failed');
 if(failed&&cleanup)throw new AggregateError([primary,cleanup],'Order and cleanup failed');if(failed)throw primary;if(cleanup)throw cleanup;
 const results=await Promise.all(jobs);return results;
}
test('staff recording, exact replay, reversal, close and legacy extra entries fail closed',async()=>{
 const c=new Client({connectionString:process.env.DATABASE_URL});await c.connect();let testError:unknown,testFailed=false;try{
 const sid=randomUUID();await c.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')`,[sid,USERS.admin,randomUUID()]);
 const s:Session={userId:USERS.admin,orgId:ORG_ID,liveOrgId:ORG_ID,sessionId:sid,kind:'staff',role:'admin',environment:'live',locale:'en',calendar:'gregorian',leaseId:null,email:'synthetic@example.test',name:'Synthetic'};
 await c.query(`DELETE FROM platform_settings WHERE key='owner_transfers'`);await c.query(`UPDATE organizations SET feature_flags=feature_flags || '{"owner_transfers":true}'::jsonb WHERE id=$1`,[ORG_ID]);assert.equal(await ownerTransferView(s),null);
 await c.query(`INSERT INTO platform_settings(key,value) VALUES('owner_transfers',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text,123)))`,[ORG_ID]);assert.equal(await ownerTransferView(s),null);
 await c.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='owner_transfers'`,[ORG_ID]);
 const view=await ownerTransferView(s);assert.ok(view);const option=view.options[0];assert.ok(option);assert.equal(await ownerTransferView({...s,role:'manager'}),null);assert.equal(await ownerTransferView({...s,sessionId:randomUUID()}),null);assert.equal(await ownerTransferView({...s,needsSandbox:true}),null);
 const date='2090-01-01';await c.query(`UPDATE property_owners SET effective_from='2000-01-01',effective_to=NULL WHERE property_id=$1 AND owner_contact_id=$2`,[option.propertyId,option.ownerId]);
 const input={requestId:randomUUID(),propertyId:option.propertyId,ownerId:option.ownerId,effectiveDate:date,amount:'12',reference:'synthetic',expectedCurrency:option.currency,expectedMinorUnit:option.minorUnit};
 const sessionFor=async(userId:string,role:Session['role'],kind:Session['kind']='staff',expired=false,revoked=false):Promise<Session>=>{const id=randomUUID();await c.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at,revoked_at) VALUES($1,$2,$3,clock_timestamp()+($4::int * interval '1 hour'),CASE WHEN $5::boolean THEN clock_timestamp() ELSE NULL END)`,[id,userId,randomUUID(),expired?-1:1,revoked]);return {...s,userId,role,kind,sessionId:id};};
 const accountant=await sessionFor(USERS.accountant,'accountant'),manager=await sessionFor(USERS.manager,'manager'),tenant=await sessionFor(USERS.tenant,null,'tenant'),owner=await sessionFor(USERS.owner,null,'owner'),expired=await sessionFor(USERS.admin,'admin','staff',true),revoked=await sessionFor(USERS.admin,'admin','staff',false,true);
 const acctInput={...input,requestId:randomUUID()};assert.equal((await recordOwnerTransfer(accountant,acctInput)).state,'recorded');assert.equal((await c.query(`SELECT id FROM ledger_transactions WHERE id=$1 AND created_by=$2`,[acctInput.requestId,USERS.accountant])).rowCount,1);
 const sandboxId=await ensureSandbox(s);await c.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text,$2::text)) WHERE key='owner_transfers'`,[ORG_ID,sandboxId]);
 const sandbox={...s,orgId:sandboxId,liveOrgId:ORG_ID,environment:'sandbox' as const};assert.ok(await ownerTransferView(sandbox));
 for(const denied of [manager,tenant,owner,expired,revoked,{...s,orgId:ORG2_ID,liveOrgId:ORG2_ID},sandbox]){const deniedInput={...input,requestId:randomUUID()};assert.equal((await recordOwnerTransfer(denied,deniedInput)).state,denied===sandbox?'invalid':'unavailable');assert.equal((await c.query(`SELECT id FROM ledger_transactions WHERE id=$1`,[deniedInput.requestId])).rowCount,0);}
 // A mounted tab's rendered actor scope is not authority for a new session.
 const staleActorInput={...input,requestId:randomUUID()};
 assert.equal((await recordScoped(accountant,staleActorInput,scope(s))).state,'unavailable');
 assert.equal((await c.query(`SELECT id FROM ledger_transactions WHERE id=$1`,[staleActorInput.requestId])).rowCount,0);
 assert.equal((await recordScoped(s,staleActorInput,scope(accountant))).state,'unavailable');
 const wrongDate={...input,requestId:randomUUID(),effectiveDate:'1900-01-01'};
 assert.equal((await recordOwnerTransfer(s,wrongDate)).state,'invalid');assert.equal((await c.query(`SELECT id FROM ledger_transactions WHERE id=$1`,[wrongDate.requestId])).rowCount,0);
 const stale={...input,requestId:randomUUID(),expectedMinorUnit:(option.minorUnit+1)%5};assert.equal((await recordOwnerTransfer(s,stale)).state,'stale');assert.equal((await c.query(`SELECT id FROM ledger_transactions WHERE id=$1`,[stale.requestId])).rowCount,0);
 assert.equal((await recordOwnerTransfer(s,{...input,requestId:randomUUID(),effectiveDate:'2090-02-30'})).state,'invalid');
 const [a,b]=await Promise.all([recordOwnerTransfer(s,input),recordOwnerTransfer(s,input)]);assert.equal(a.state,'recorded');assert.equal(b.state,'recorded');assert.equal((await recordOwnerTransfer(s,{...input,amount:'13'})).state,'unavailable');
 // Recovery is tied to the original stored currency/scale and actor, not the current owner roster.
 await c.query(`UPDATE contacts SET archived_at=clock_timestamp() WHERE id=$1`,[option.ownerId]);
 await c.query(`UPDATE currencies SET minor_unit=$2 WHERE code=$1`,[option.currency,(option.minorUnit+1)%5]);
 assert.equal((await recordOwnerTransfer(s,input)).state,'recorded');
 await c.query(`UPDATE currencies SET minor_unit=$2 WHERE code=$1`,[option.currency,option.minorUnit]);
 await c.query(`UPDATE contacts SET archived_at=NULL WHERE id=$1`,[option.ownerId]);
 const counts=await c.query(`SELECT count(*)::int n,array_agg(memo ORDER BY id) memos FROM ledger_entries WHERE transaction_id=$1`,[input.requestId]);assert.equal(counts.rows[0].n,2);assert.deepEqual(counts.rows[0].memos,[`b014:v1:scale=${option.minorUnit}`,`b014:v1:scale=${option.minorUnit}`]);assert.equal((await recordOwnerTransfer(accountant,input)).state,'unavailable');const refreshed=await sessionFor(USERS.admin,'admin');assert.equal((await recordScoped(refreshed,input,scope(s))).state,'recorded');
 const staleReverse={requestId:randomUUID(),originalId:input.requestId,effectiveDate:'2090-02-01',reason:'stale actor'};
 assert.equal((await reverseScoped(accountant,staleReverse,scope(s))).state,'unavailable');assert.equal((await c.query(`SELECT id FROM ledger_transactions WHERE id=$1`,[staleReverse.requestId])).rowCount,0);
 const rev={requestId:randomUUID(),originalId:input.requestId,effectiveDate:'2090-02-01',reason:'Correction'};const [r1,r2]=await Promise.all([reverseOwnerTransfer(s,rev),reverseOwnerTransfer(s,rev)]);assert.equal(r1.state,'reversed');assert.equal(r2.state,'reversed');assert.equal((await reverseOwnerTransfer(s,{...rev,requestId:randomUUID()})).state,'unavailable');
 await closeMonth(s,'2091-01','synthetic');assert.equal((await recordOwnerTransfer(s,{...input,requestId:randomUUID(),effectiveDate:'2090-12-01'})).state,'closed');assert.equal((await reverseOwnerTransfer(s,{...rev,requestId:randomUUID(),effectiveDate:'2090-12-01'})).state,'closed');
 // Enqueue both real operations behind an owned advisory lock; observing each
 // blocked backend before release forces both lock orders without app hooks.
 for(const [month,closeFirst] of [['2093-01',true],['2094-01',false]] as const){
  const write={...input,requestId:randomUUID(),effectiveDate:`${month}-05`};
  const [first,second]=await ordered(c,ORG_ID,closeFirst?()=>closeMonth(s,month,'race'):()=>recordOwnerTransfer(s,write),closeFirst?()=>recordOwnerTransfer(s,write):()=>closeMonth(s,month,'race'));
  const result=(closeFirst?second:first) as Awaited<ReturnType<typeof recordOwnerTransfer>>;assert.equal(result.state,closeFirst?'closed':'recorded');
  assert.equal((await c.query(`SELECT id FROM ledger_transactions WHERE id=$1`,[write.requestId])).rowCount,closeFirst?0:1);
 }
 for(const [month,closeFirst] of [['2095-01',true],['2096-01',false]] as const){
  const original={...input,requestId:randomUUID(),effectiveDate:`${month}-05`};assert.equal((await recordOwnerTransfer(s,original)).state,'recorded');
  const reversal={requestId:randomUUID(),originalId:original.requestId,effectiveDate:`${month}-06`,reason:'lock race'};
  const [first,second]=await ordered(c,ORG_ID,closeFirst?()=>closeMonth(s,month,'race'):()=>reverseOwnerTransfer(s,reversal),closeFirst?()=>reverseOwnerTransfer(s,reversal):()=>closeMonth(s,month,'race'));
  const result=(closeFirst?second:first) as Awaited<ReturnType<typeof reverseOwnerTransfer>>;assert.equal(result.state,closeFirst?'closed':'reversed');
  assert.equal((await c.query(`SELECT id FROM ledger_transactions WHERE id=$1`,[reversal.requestId])).rowCount,closeFirst?0:1);
 }
 // A legacy writer does not take the application advisory lock. Block the
 // reversal's insert, append balanced entries to its already-read original,
 // and verify its final revalidation rolls the attempted reversal back.
 const later={...input,requestId:randomUUID(),effectiveDate:'2098-01-01'};assert.equal((await recordOwnerTransfer(s,later)).state,'recorded');
 const pendingReverse={requestId:randomUUID(),originalId:later.requestId,effectiveDate:'2098-02-01',reason:'late source change'};
 let held=false,primary:unknown,failed=false,cleanup:unknown;let pending:ReturnType<typeof reverseOwnerTransfer>|undefined;
 try{await c.query('BEGIN');held=true;await c.query('LOCK TABLE ledger_entries IN SHARE ROW EXCLUSIVE MODE');
  const owner=(await c.query<{pid:number}>('SELECT pg_backend_pid() AS pid')).rows[0].pid;pending=reverseOwnerTransfer(s,pendingReverse);pending.catch(()=>{});await blockedPid(c,owner,[],true);
  await c.query(`INSERT INTO ledger_entries(org_id,transaction_id,account,amount_minor,currency,property_id) VALUES ($1,$2,'cash_clearing',1,$3,$4),($1,$2,'cash_clearing',-1,$3,$4)`,[ORG_ID,later.requestId,option.currency,option.propertyId]);
  await c.query('COMMIT');held=false;assert.equal((await bounded(pending)).state,'unavailable');assert.equal((await c.query(`SELECT id FROM ledger_transactions WHERE id=$1`,[pendingReverse.requestId])).rowCount,0);
 }catch(e){primary=e;failed=true;}
 const cleanupErrors:unknown[]=[];if(held){try{await c.query('ROLLBACK');}catch(e){cleanupErrors.push(e);try{await c.end();}catch(closeError){cleanupErrors.push(closeError);}}}if(pending){try{await bounded(Promise.allSettled([pending]));}catch(e){cleanupErrors.push(e);}}if(cleanupErrors.length)cleanup=new AggregateError(cleanupErrors,'Legacy coordinator cleanup failed');
 if(failed&&cleanup)throw new AggregateError([primary,cleanup],'Legacy check and cleanup failed');if(failed)throw primary;if(cleanup)throw cleanup;
 await c.query(`INSERT INTO ledger_entries(org_id,transaction_id,account,amount_minor,currency,property_id) VALUES ($1,$2,'cash_clearing',1,$3,$4),($1,$2,'cash_clearing',-1,$3,$4)`,[ORG_ID,input.requestId,option.currency,option.propertyId]);
 assert.equal(await ownerTransferView(s),null);assert.equal((await recordOwnerTransfer(s,input)).state,'unavailable');assert.equal((await reverseOwnerTransfer(s,rev)).state,'unavailable');
 // Closing remains available when this feature is OFF, but recovery is not.
 await c.query(`UPDATE platform_settings SET value='{"enabled":false,"allowed_org_ids":[]}'::jsonb WHERE key='owner_transfers'`);
 assert.equal((await recordOwnerTransfer(s,input)).state,'unavailable');await closeMonth(s,'2100-01','flag off');
 for(const bad of [expired,revoked]){await assert.rejects(closeMonth(bad,'2101-01','denied'));assert.equal((await c.query(`SELECT id FROM month_closes WHERE org_id=$1 AND period_month='2101-01-01'`,[ORG_ID])).rowCount,0);}
 await c.query(`UPDATE auth_sessions SET revoked_at=clock_timestamp() WHERE id=$1`,[sid]);assert.equal(await ownerTransferView(s),null);
 }catch(e){testError=e;testFailed=true;}let closeError:unknown;try{await c.end();}catch(e){closeError=e;}if(testFailed&&closeError)throw new AggregateError([testError,closeError],'Test and close failed');if(testFailed)throw testError;if(closeError)throw closeError;
});

test.describe("MGT-26 · month close", () => {
  let db: Client;
  const month = "2025-11";
  test.before(async () => {
    db = new Client({ connectionString: clone.url });
    await db.connect();
  });
  test.after(async () => { await db?.end(); });

  async function insert(sql: string, args: unknown[]) {
    return (await db.query<{ id: string }>(sql + " RETURNING id", args)).rows[0].id;
  }

  async function staff(org: string, role: "admin" | "accountant" | "manager"): Promise<Session> {
    const userId = randomUUID(), sessionId = randomUUID();
    await db.query(`INSERT INTO auth.users (id,email,raw_user_meta_data,email_confirmed_at,role,aud)
      VALUES ($1,$2,'{}'::jsonb,now(),'authenticated','authenticated')`, [userId, `${userId}@example.test`]);
    await db.query("INSERT INTO org_members (org_id,user_id,role,status) VALUES ($1,$2,$3,'active')", [org,userId,role]);
    await db.query(`INSERT INTO auth_sessions (id,user_id,token_hash,expires_at)
      VALUES ($1,$2,$3,clock_timestamp()+interval '1 hour')`, [sessionId,userId,randomUUID()]);
    return { orgId: org, liveOrgId: org, sessionId, userId, role, kind: "staff", environment: "live",
      name: "Synthetic", email: "", locale: "zh-TW", calendar: "gregorian", leaseId: null };
  }

  async function fixture() {
    const org = await insert(`INSERT INTO organizations (name,country_code,default_currency,timezone,feature_flags)
      VALUES ('Synthetic close','TW','TWD','Asia/Taipei',$1::jsonb)`, [JSON.stringify({
      brand_v2: true, brand_v3: true, bank_matching: true, owner_net_ledger: true, monthly_report_delivery: true,
    })]);
    const admin = await staff(org,"admin"), accountant = await staff(org,"accountant");
    for (const key of ["bank_matching", "owner_net_ledger", "monthly_report_delivery"]) {
      await db.query(`INSERT INTO platform_settings(key,value)
        VALUES ($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)))
        ON CONFLICT (key) DO UPDATE SET value=jsonb_build_object('enabled',true,'allowed_org_ids',
          coalesce(platform_settings.value->'allowed_org_ids','[]'::jsonb) || jsonb_build_array($2::text))`, [key,org]);
    }
    const property = await insert(`INSERT INTO properties (org_id,name,country_code,currency,timezone)
      VALUES ($1,'Synthetic','TW','TWD','Asia/Taipei')`, [org]);
    return { org, property, accountant, admin };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;

  // Compare row identities and versions, including updates with unchanged values.
  async function versions(org: string) {
    const tables = ["month_closes", "audit_log", "ledger_transactions", "ledger_entries", "bank_transactions",
      "owner_statements", "app.b014_statement_versions", "app.b014_report_delivery_events", "expenses",
      "invoices", "payments", "payment_allocations"];
    return (await db.query(tables.map(table => `SELECT '${table}' AS source,id::text,xmin::text AS version
      FROM ${table} WHERE org_id=$1`).join(" UNION ALL ") + " ORDER BY 1,2", [org])).rows;
  }

  async function ready(s: Session) {
    const result = await monthCloseReadiness(s, month);
    assert.ok(result);
    return result;
  }

  async function refuse(f: Fixture, category: keyof ReturnType<typeof closeStatus>["passed"], expected: Partial<CloseChecks>) {
    const before = await versions(f.org);
    const checks = await ready(f.accountant);
    const { passed, pending } = closeStatus(checks);
    assert.equal(pending, 1);
    assert.equal(passed[category], false);
    for (const [key,value] of Object.entries(expected)) assert.deepEqual(checks[key as keyof CloseChecks], value);
    await assert.rejects(closeMonth(f.accountant, month, "direct"), { key: "errors.monthClosePending" });
    assert.deepEqual(await versions(f.org), before);
  }

  async function bank(f: Fixture, status: string, date = "2025-11-30", archived = false) {
    const account = await insert(`INSERT INTO bank_accounts(org_id,nickname,currency,archived_at)
      VALUES ($1,'Synthetic','TWD',CASE WHEN $2 THEN now() END)`, [f.org,archived]);
    const file = await insert(`INSERT INTO files(org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes,uploaded_by)
      VALUES ($1,'bank-imports',$2,'fixture.csv','text/csv',10,$3)`, [f.org,randomUUID(),f.admin.userId]);
    const imp = await insert(`INSERT INTO bank_statement_imports(org_id,bank_account_id,file_id,status,row_count,uploaded_by)
      VALUES ($1,$2,$3,'completed',1,$4)`, [f.org,account,file,f.admin.userId]);
    await db.query(`INSERT INTO bank_transactions(org_id,bank_account_id,import_id,row_number,posted_on,amount_minor,currency,raw,dedupe_hash,status)
      VALUES ($1,$2,$3,1,$4,1000,'TWD','{}',$5,$6)`, [f.org,account,imp,date,randomUUID(),status]);
  }

  async function expense(f: Fixture, status: string, day = "2025-11-01") {
    await db.query(`INSERT INTO expenses(org_id,property_id,category,currency,amount_minor,incurred_on,paid_by,bill_to,status)
      VALUES ($1,$2,'other','TWD',1000,$3,'manager_firm','owner',$4)`, [f.org,f.property,day,status]);
  }

  async function mandate(f: Fixture) {
    const owner = await insert("INSERT INTO contacts(org_id,is_owner,display_name) VALUES ($1,true,'Synthetic')", [f.org]);
    await db.query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from)
      VALUES ($1,$2,$3,'2025-11-02')`, [f.org,f.property,owner]);
    const fee = await insert(`INSERT INTO fee_rules(org_id,name,purpose,kind,currency,fixed_amount_minor)
      VALUES ($1,'Synthetic','management_fee','fixed','TWD',0)`, [f.org]);
    await db.query(`INSERT INTO management_agreements(org_id,owner_contact_id,property_id,fee_rule_id,effective_from,effective_to)
      VALUES ($1,$2,NULL,$3,'2025-11-01','2025-11-15'), ($1,$2,$4,$3,'2025-11-15',NULL)`, [f.org,owner,fee,f.property]);
    return owner;
  }

  async function delivery(f: Fixture, statement: string, version: string | null, result: string, day: number) {
    await db.query(`INSERT INTO app.b014_report_delivery_events
      (org_id,statement_id,version_id,request_id,channel,result,adapter,actor_user_id,created_at)
      VALUES ($1,$2,$3,$4,'email',$5,'mock',$6,'2025-12-01'::date+$7::int)`,
      [f.org,statement,version,randomUUID(),result,f.admin.userId,day]);
  }

  async function partialBill(f: Fixture, number = "INV-1") {
    const unit = await insert("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES ($1,$2,$3,'whole_unit')", [f.org,f.property,number]);
    const lease = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
      VALUES ($1,$2,$3,$3,'active','imported','2025-01-01','2026-01-01','TWD',0)`, [f.org,f.property,unit]);
    const invoice = await insert(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status)
      VALUES ($1,$2,$3,$4,'TWD','2025-11-05','2025-11-01','open')`, [f.org,f.property,lease,number]);
    await db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor)
      VALUES ($1,$2,1,'rent','Synthetic',1,10000,10000)`, [f.org,invoice]);
    const payment = await insert(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source,submitted_by,confirmed_by,confirmed_at)
      VALUES ($1,$2,$3,'TWD',4000,'2025-11-03','bank_transfer','confirmed','manager_entry',$4,$4,now())`, [f.org,f.property,lease,f.admin.userId]);
    await db.query("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES ($1,$2,$3,4000)", [f.org,payment,invoice]);
    return invoice;
  }

  test("MGT-26: new unmatched and suggested bank rows invalidate a clear preview", async () => {
    const f = await fixture();
    await bank(f,"unmatched","2025-12-01");
    await bank(f,"unmatched","2025-11-30",true);
    assert.equal(closeStatus(await ready(f.accountant)).enabled, true);
    await bank(f,"suggested");
    await bank(f,"unmatched");
    await refuse(f,"bank",{ bank: 2 });
  });

  test("MGT-26: one mandate row per owner/currency, current delivery only, corrected opening required", async () => {
    const f = await fixture();
    const owner = await mandate(f);
    await refuse(f,"statements",{ statements: 1 });
    const id = await insert(`INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,issued_by,issued_at)
      VALUES ($1,$2,'TWD','2025-11-01','2025-11-30','issued',$3,now())`, [f.org,owner,f.admin.userId]);
    await refuse(f,"statements",{ statements: 1 });
    await delivery(f,id,null,"accepted",1);
    assert.equal(closeStatus(await ready(f.accountant)).enabled,true);
    await delivery(f,id,null,"bounced",2);
    await refuse(f,"statements",{ statements: 1 });
    await delivery(f,id,null,"delivered",3);
    const version = await insertTestStatementVersion(db,f.org,id,f.admin.userId);
    await refuse(f,"statements",{ statements: 1 });
    await delivery(f,id,version,"delivered",4);
    assert.equal(closeStatus(await ready(f.accountant)).enabled,true);
    await insert(`INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,issued_by,issued_at,opening_balance_minor,closing_balance_minor)
      VALUES ($1,$2,'TWD','2025-10-01','2025-10-31','issued',$3,now(),100,100)`, [f.org,owner,f.admin.userId]);
    await refuse(f,"statements",{ changed: 1 });
  });

  test("MGT-26: unconfirmed expenses include returned records, regardless of statement eligibility", async () => {
    const f = await fixture();
    for (const status of ["draft","submitted","rejected"]) await expense(f,status);
    await refuse(f,"expenses",{ expenses: 3 });
  });

  test("MGT-26: confirmed allocations must explain the outstanding amount to the minor unit", async () => {
    const f = await fixture();
    const invoice = await partialBill(f);
    await db.query("UPDATE invoices SET paid_minor=4001 WHERE id=$1", [invoice]);
    await refuse(f,"totals",{ totals: [{ currency: "TWD", billed: "10000", confirmed: "4000", open: "5999", issues: ["INV-1"] }] });
    const second = await partialBill(f, "INV-2");
    await db.query("UPDATE invoices SET paid_minor=3999 WHERE id=$1", [second]);
    await refuse(f,"totals",{ totals: [{ currency: "TWD", billed: "20000", confirmed: "8000", open: "12000", issues: ["INV-1","INV-2"] }] });
  });

  test("MGT-26: a draft blocks closing without increasing the collectible total", async () => {
    const f = await fixture();
    const billed = await partialBill(f);
    const draft = await insert(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status,source)
      SELECT org_id,property_id,lease_id,'DRAFT-1',currency,due_date,period_start,'draft','one_off'
        FROM invoices WHERE org_id=$1 AND id=$2`, [f.org,billed]);
    await db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor)
      VALUES ($1,$2,1,'rent','Synthetic draft',1,2500,2500)`, [f.org,draft]);
    await refuse(f,"totals",{ totals: [{ currency: "TWD", billed: "10000", confirmed: "4000", open: "6000", issues: ["DRAFT-1"] }] });
  });

  async function writeOff(f: Fixture, invoice: string) {
    // Fixture: the B-124 stop command, its stop row with this txid, then the bill, in one transaction, which the
    // real b124_invoice_stop_guard admits (the mgt169 pattern). No guard is bypassed.
    await db.query("BEGIN");
    try {
      const request = randomUUID(), actor = f.admin.userId;
      const bill = (await db.query(`SELECT i.lease_id, date_trunc('month', coalesce(i.period_start, i.due_date))::date::text AS month,
          i.currency::text AS currency, (SELECT coalesce(sum(l.amount_minor),0) FROM invoice_lines l WHERE l.invoice_id=i.id)::text AS amount
        FROM invoices i WHERE i.org_id=$1 AND i.id=$2`, [f.org, invoice])).rows[0];
      await db.query(`INSERT INTO app.b124_stop_commands(org_id,actor_id,request_id,lease_id,bill_month,kind,reason_digest,invoice_ids,outcome)
        VALUES($1,$2,$3,$4,$5::date,'written_off',$6,ARRAY[$7::uuid],'stopped')`, [f.org, actor, request, bill.lease_id, bill.month, "a".repeat(64), invoice]);
      await db.query(`INSERT INTO app.b124_invoice_stops(org_id,lease_id,invoice_id,bill_month,actor_id,request_id,kind,reason,amount_minor,currency,tx_id)
        VALUES($1,$2,$3,$4::date,$5,$6,'written_off','Synthetic: uncollectable',$7::bigint,$8,txid_current())`,
        [f.org, bill.lease_id, invoice, bill.month, actor, request, bill.amount, bill.currency]);
      await db.query("UPDATE invoices SET status='written_off' WHERE org_id=$1 AND id=$2", [f.org,invoice]);
      await db.query("COMMIT");
    } catch (error) { await db.query("ROLLBACK"); throw error; }
  }

  test("MGT-26: B-124 written-off invoices are terminal and do not block closing", async () => {
    const f = await fixture();
    const invoice = await partialBill(f);
    await writeOff(f, invoice);
    const checks = await ready(f.accountant);
    assert.deepEqual(checks.totals, []);
    assert.equal(closeStatus(checks).enabled, true);
    assert.equal(await closeMonth(f.accountant, month, "written off"), true);
  });

  /** One tenant, a November bill of NT$10,000 rent plus NT$400 電費 (100 度 × 4) posted by the real 電費 commands. */
  async function electricity(f: Fixture) {
    const userId = randomUUID(), sessionId = randomUUID(), consent = buildStoredConsent("signup");
    await db.query(`INSERT INTO auth.users (id,email,raw_user_meta_data,email_confirmed_at,role,aud)
      VALUES ($1,$2,'{}'::jsonb,now(),'authenticated','authenticated')`, [userId, `${userId}@example.test`]);
    await db.query(`INSERT INTO auth_sessions (id,user_id,token_hash,expires_at)
      VALUES ($1,$2,$3,clock_timestamp()+interval '1 hour')`, [sessionId,userId,randomUUID()]);
    await db.query("INSERT INTO consents (user_id,accepted_at,terms_version,privacy_version,source) VALUES ($1,$2,$3,$4,$5)",
      [userId, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
    await db.query(`INSERT INTO platform_settings(key,value)
      VALUES ('tenant_payment_history',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
      ON CONFLICT (key) DO UPDATE SET value=jsonb_build_object('enabled',true,'allowed_org_ids',
        coalesce(platform_settings.value->'allowed_org_ids','[]'::jsonb) || jsonb_build_array($1::text))`, [f.org]);
    await db.query(`UPDATE organizations SET feature_flags=feature_flags || '{"tenant_payment_history":true}'::jsonb WHERE id=$1`, [f.org]);
    const contact = await insert("INSERT INTO contacts(org_id,user_id,is_tenant,display_name) VALUES ($1,$2,true,'Synthetic tenant')", [f.org,userId]);
    const owner = await insert("INSERT INTO contacts(org_id,is_owner,display_name) VALUES ($1,true,'Synthetic owner')", [f.org]);
    await db.query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from)
      VALUES ($1,$2,$3,'2025-01-01')`, [f.org,f.property,owner]);
    const unit = await insert(`INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method)
      VALUES ($1,$2,'E','whole_unit','by_reading')`, [f.org,f.property]);
    const lease = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
      VALUES ($1,$2,$3,$3,'active','imported','2025-01-01','2090-01-01','TWD',1000000)`, [f.org,f.property,unit]);
    await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES ($1,$2,$3,'primary')", [f.org,lease,contact]);
    const bill = await insert(`INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,period_start,period_end,status,source)
      VALUES ($1,$2,$3,$4,'RENT-11','TWD','2025-11-05','2025-11-01','2025-11-30','open','recurring')`, [f.org,f.property,lease,contact]);
    await db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor)
      VALUES ($1,$2,1,'rent','Synthetic',1,1000000,1000000)`, [f.org,bill]);
    let source: string | undefined;
    const read = (kwh: number) => prepareUtilityRun(f.admin, { unitId: unit, periodStart: "2025-11-01", periodEnd: "2025-11-30",
      rateMajor: 4, totalKwh: null, billTotalMajor: null, overrideReason: "", readings: [{ spaceId: unit, kwh }], ...(source ? { sourceRunId: source } : {}) });
    const { runId } = await read(100);
    await confirmUtilityRun(f.admin, runId);
    assert.equal((await db.query("SELECT total_minor::text AS total FROM invoices WHERE id=$1", [bill])).rows[0].total, "1040000");
    const tenant: Session = { userId, sessionId, email: "", name: "Synthetic", kind: "tenant", role: null, orgId: f.org, liveOrgId: f.org,
      environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: lease, consent };
    return {
      runId, bill, lease, owner, read,
      /** The tenant leaves on that day (or only the lease runs out) and the daily job ends the lease. */
      leave: async (movedOut: string | null = "2025-11-30") => {
        await db.query("UPDATE leases SET end_date='2025-11-30', moved_out_on=$2, renewal_status=CASE WHEN $2::date IS NULL THEN 'declined' ELSE renewal_status END WHERE id=$1", [lease, movedOut]);
        await db.query("SELECT public.expire_formed_leases()");
        assert.equal((await db.query("SELECT status::text FROM leases WHERE id=$1", [lease])).rows[0].status, "ended");
      },
      archive: async () => {
        await db.query(`INSERT INTO platform_settings(key,value) VALUES ('record_archive',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
          ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [f.org]);
        await db.query(`UPDATE organizations SET feature_flags=feature_flags || '{"record_archive":true}'::jsonb WHERE id=$1`, [f.org]);
        const ref = { kind: "unit" as const, id: unit }, view = await archiveView(f.admin, ref);
        assert.equal(view.state, "ready");
        if (view.state !== "ready") return;
        assert.equal((await archiveCommand(f.admin, { ref, desired: "archived", expectedVersion: view.observed.version,
          renderedScope: archiveScope(f.admin), reason: "Synthetic", requestId: randomUUID() })).state, "changed");
        source = runId;
      },
      /** What the owner pays for this electricity, and the run's state. */
      ownerPays: async () => (await db.query("SELECT coalesce(sum(amount_minor),0)::text AS total FROM expenses WHERE org_id=$1 AND status<>'void'", [f.org])).rows[0].total,
      state: async () => (await db.query("SELECT status::text FROM utility_allocation_runs WHERE id=$1", [runId])).rows[0].status,
      correct: async (kwh: number) => { assert.equal((await read(kwh)).runId, runId); await confirmUtilityRun(f.admin, runId); },
      pay: (amountMajor: number) => recordPayment(f.admin, { leaseId: lease, amountMajor, paidOn: "2025-11-20", last5: "13579", reference: randomUUID() }),
      credits: async () => (await db.query<{ id: string; total: string; lines: string[] }>(`SELECT i.id::text, i.total_minor::text AS total,
        (SELECT array_agg(l.charge_type::text ORDER BY l.line_no) FROM invoice_lines l WHERE l.invoice_id=i.id) AS lines
        FROM invoices i WHERE i.org_id=$1 AND i.source='utility' AND i.status='open' ORDER BY i.created_at,i.id`, [f.org])).rows,
      staffBalance: async () => (await leaseDetail(f.accountant, lease))?.invoices.reduce((sum, invoice) => sum + Number(invoice.balance), 0),
      tenantBill: async () => {
        const home = await tenantHomeRead(tenant, lease);
        assert.equal(home.state, "ready");
        return home.state === "ready" ? { state: home.bill.state, balanceMinor: home.bill.balanceMinor } : null;
      },
    };
  }

  // 電費 corrected from NT$400 to NT$200 after the bill went out. A paid, partly paid or reported bill stays as it is and
  // the NT$200 goes on its own bill: it is settled for the close, and staff and the tenant still see it.
  for (const c of [
    { name: "unpaid", pay: 0, report: false, credit: null, tenant: { state: "due", balanceMinor: 1020000 }, confirmed: "0", open: "1020000" },
    { name: "partly paid", pay: 5000, report: false, credit: "20000", tenant: { state: "partial", balanceMinor: 520000 }, confirmed: "500000", open: "520000" },
    { name: "paid", pay: 10400, report: false, credit: "20000", tenant: { state: "credit", balanceMinor: -20000 }, confirmed: "1040000", open: "-20000" },
    { name: "paid and on an issued owner report", pay: 10400, report: true, credit: "20000", tenant: { state: "credit", balanceMinor: -20000 }, confirmed: "1040000", open: "-20000" },
  ]) {
    test(`MGT-193-AC2: an electricity correction on a bill that is ${c.name} does not hold the month`, async () => {
      const f = await fixture(), e = await electricity(f);
      if (c.pay) await e.pay(c.pay);
      if (c.report) await generateStatement(f.admin, { ownerContactId: e.owner, month });
      await e.correct(50);
      assert.deepEqual((await e.credits()).map(({ total, lines }) => ({ total, lines })), c.credit ? [{ total: "-20000", lines: ["credit", "utility"] }] : []);
      assert.deepEqual(await e.tenantBill(), c.tenant);
      const checks = await ready(f.accountant);
      assert.deepEqual(checks.totals, [{ currency: "TWD", billed: "1020000", confirmed: c.confirmed, open: c.open, issues: [], ...(c.credit ? { credit: c.credit } : {}) }]);
      assert.equal(closeStatus(checks).enabled, true);
      assert.equal(await closeMonth(f.accountant, month, "credit"), true);
      assert.deepEqual(await e.tenantBill(), c.tenant);
      assert.equal(await e.staffBalance(), c.tenant.balanceMinor);
    });
  }

  // Correcting the same electricity again. The bill that went out stays as it is; the later amounts join the bill the first
  // correction made, and the electricity stays linked to the bill it was first charged on.
  for (const c of [
    { name: "paid bill, corrected twice", pay: 10400, report: false, kwh: [50, 25], bill: "-30000", lines: ["credit", "utility", "credit", "utility"] },
    { name: "partly paid bill, corrected twice", pay: 5000, report: false, kwh: [50, 25], bill: "-30000", lines: ["credit", "utility", "credit", "utility"] },
    { name: "paid bill on an issued owner report, corrected twice", pay: 10400, report: true, kwh: [50, 25], bill: "-30000", lines: ["credit", "utility", "credit", "utility"] },
    { name: "paid bill, corrected three times", pay: 10400, report: false, kwh: [50, 25, 100], bill: "0", lines: ["credit", "utility", "credit", "utility", "credit", "utility"] },
    { name: "paid bill, corrected to zero and back", pay: 10400, report: false, kwh: [0, 50], bill: "-20000", lines: ["credit", "utility"] },
    { name: "paid bill, corrected down and then above the first amount", pay: 10400, report: false, kwh: [50, 150], bill: "20000", lines: ["credit", "utility", "credit", "utility"] },
  ]) {
    test(`B-109b: electricity on a ${c.name}, ends at the last amount and the month closes`, async () => {
      const f = await fixture(), e = await electricity(f);
      await e.pay(c.pay);
      if (c.report) await generateStatement(f.admin, { ownerContactId: e.owner, month });
      const original = () => db.query("SELECT id::text, amount_minor::text, allocation_line_id::text FROM invoice_lines WHERE invoice_id=$1 ORDER BY line_no", [e.bill]);
      const before = (await original()).rows;
      assert.ok(before[1].allocation_line_id);
      for (const kwh of c.kwh) await e.correct(kwh);
      assert.deepEqual((await original()).rows, before);
      assert.deepEqual((await e.credits()).map(({ total, lines }) => ({ total, lines })), [{ total: c.bill, lines: c.lines }]);
      const checks = await ready(f.accountant), left = 1040000 - c.pay * 100 + Number(c.bill);
      assert.deepEqual(checks.totals, [{ currency: "TWD", billed: String(1040000 + Number(c.bill)), confirmed: String(c.pay * 100), open: String(left), issues: [],
        ...(c.bill.startsWith("-") ? { credit: c.bill.slice(1) } : {}) }]);
      assert.equal(await e.staffBalance(), left);
      assert.equal((await e.tenantBill())?.balanceMinor, left);
      assert.equal(await closeMonth(f.accountant, month, "corrected again"), true);
    });
  }

  test("B-109b: electricity corrected twice on a paid bill can still be voided", async () => {
    const f = await fixture(), e = await electricity(f);
    await e.pay(10400);
    await e.correct(50);
    await e.correct(25);
    await voidUtilityRun(f.admin, e.runId, "Synthetic");
    assert.deepEqual((await e.credits()).map(({ total, lines }) => ({ total, lines })), [{ total: "-40000", lines: ["credit", "utility", "credit", "utility", "credit"] }]);
    assert.equal(await closeMonth(f.accountant, month, "voided"), true);
  });

  for (const [name, movedOut] of [["left on the last day", "2025-11-30"], ["only let the lease run out", null]] as const) {
    test(`B-109b: electricity corrected after the tenant ${name} credits the difference and charges the owner nothing`, async () => {
      const f = await fixture(), e = await electricity(f);
      await e.pay(10400);
      await e.leave(movedOut);
      await e.correct(50);
      assert.deepEqual((await e.credits()).map(({ total, lines }) => ({ total, lines })), [{ total: "-20000", lines: ["credit", "utility"] }]);
      assert.equal(await e.ownerPays(), "0");
      await e.correct(25);
      assert.equal((await e.credits())[0].total, "-30000");
      assert.equal(await e.ownerPays(), "0");
      assert.equal(await e.staffBalance(), -30000);
    });
  }

  test("B-109b: electricity of a month the tenant turns out not to have lived there can be corrected again", async () => {
    const f = await fixture(), e = await electricity(f);
    await e.pay(10400);
    await e.leave("2025-10-31");
    await e.correct(50);
    assert.equal((await e.credits())[0].total, "-40000");
    assert.equal(await e.ownerPays(), "20000");
    await e.correct(25);
    assert.equal((await e.credits())[0].total, "-40000");
    assert.equal(await e.ownerPays(), "10000");
    assert.equal(await e.state(), "posted");
  });

  for (const [before, after, credit] of [
    [[50, 25], [50, 10], "-36000"], // back to an amount it already had
    [[50, 25, 50], [25, 50], "-20000"],
  ] as const) {
    test(`B-109b: electricity corrected ${before.length} times on a paid bill can be corrected again after the unit is archived`, async () => {
      const f = await fixture(), e = await electricity(f);
      await e.pay(10400);
      for (const kwh of before) await e.correct(kwh);
      await e.leave();
      await e.archive();
      for (const kwh of after) {
        await e.correct(kwh);
        assert.equal(await e.state(), "posted");
      }
      assert.deepEqual((await e.credits()).map(({ total }) => total), [credit]);
      assert.equal(await e.ownerPays(), "0");
    });
  }

  test("B-109b: electricity corrected twice on an unpaid bill stays on that bill, linked to its last line", async () => {
    const f = await fixture(), e = await electricity(f);
    await e.correct(50);
    await e.correct(25);
    assert.deepEqual(await e.credits(), []);
    assert.deepEqual((await db.query(`SELECT amount_minor::text AS amount, allocation_line_id IS NOT NULL AS linked
      FROM invoice_lines WHERE invoice_id=$1 ORDER BY line_no`, [e.bill])).rows,
      [["1000000", false], ["40000", false], ["-40000", false], ["20000", false], ["-20000", false], ["10000", true]].map(([amount, linked]) => ({ amount, linked })));
  });

  test("MGT-193-AC2: a credit bill stays settled when the corrected electricity is then voided", async () => {
    const f = await fixture(), e = await electricity(f);
    await e.pay(10400);
    await e.correct(50);
    await voidUtilityRun(f.admin, e.runId, "Synthetic");
    assert.deepEqual((await e.credits()).map(({ total, lines }) => ({ total, lines })), [{ total: "-40000", lines: ["credit", "utility", "credit"] }]);
    assert.equal((await ready(f.accountant)).totals?.[0].credit, "40000");
    assert.equal(await closeMonth(f.accountant, month, "voided"), true);
  });

  test("MGT-193-AC2: a credit for electricity on a bill that was written off holds the month", async () => {
    // Paid 5,000 of 10,400, the rest written off: taking the electricity off gives back money that was never received.
    for (const change of ["void", "correct"] as const) {
      const f = await fixture(), e = await electricity(f);
      await e.pay(5000);
      await writeOff(f, e.bill);
      if (change === "void") await voidUtilityRun(f.admin, e.runId, "Synthetic"); else await e.correct(50);
      const [credit] = await e.credits();
      assert.equal(credit.total, change === "void" ? "-40000" : "-20000");
      const checks = await ready(f.accountant);
      assert.equal(checks.totals?.[0].credit, undefined);
      assert.equal(checks.totals?.[0].issues.length, 1);
      assert.equal(closeStatus(checks).enabled, false);
      await assert.rejects(closeMonth(f.accountant, month, "written off"));
    }
  });

  test("MGT-193-AC2: any other negative bill still holds the month", async () => {
    const f = await fixture(), e = await electricity(f);
    await e.pay(10400);
    await e.correct(50);
    const [{ id }] = await e.credits();
    const line = (type: string, amount: number) => db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor)
      VALUES ($1,$2,9,$3::charge_type,'Synthetic',1,$4::bigint,$4::bigint)`, [f.org,id,type,amount]);
    const unline = () => db.query("DELETE FROM invoice_lines WHERE invoice_id=$1 AND line_no=9", [id]);
    const { rows: [{ ledger, rent }] } = await db.query(`SELECT c.ledger_transaction_id AS ledger, b.ledger_transaction_id AS rent
      FROM invoices c, invoices b WHERE c.id=$1 AND b.id=$2`, [id,e.bill]);
    const point = (value: string | null) => db.query("UPDATE invoices SET ledger_transaction_id=$2 WHERE id=$1", [id,value]);
    const source = (value: string) => db.query("UPDATE invoices SET source=$2 WHERE id=$1", [id,value]);
    for (const [name, change, undo] of [
      ["another source", () => source("recurring"), () => source("utility")],
      ["no ledger reversal", () => point(null), () => point(ledger)],
      ["a posting that is not a reversal", () => point(rent), () => point(ledger)],
      ["another kind of line", () => line("adjustment", -100), unline],
      ["a credit line the ledger doesn't have", () => line("credit", -100), unline],
    ] as const) {
      await change();
      await refuse(f, "totals", {});
      assert.equal((await ready(f.accountant)).totals?.[0].credit, undefined, name);
      await undo();
      assert.equal(closeStatus(await ready(f.accountant)).enabled, true, name);
    }
  });

  test("MGT-193-AC2: with the complete monthly bill on, voiding an older electricity posting still writes a credit bill, and the month closes", async () => {
    const f = await fixture(), e = await electricity(f);
    await e.pay(10400);
    await enableFullBillForTest(db, f.org);
    // A correction of the older posting can be prepared, not confirmed; the void the page then offers goes through.
    await e.read(50);
    await assert.rejects(confirmUtilityRun(f.admin, e.runId), { key: "errors.utilityState" });
    await voidUtilityRun(f.admin, e.runId, "Synthetic");
    assert.deepEqual((await e.credits()).map(({ total, lines }) => ({ total, lines })), [{ total: "-40000", lines: ["credit"] }]);
    assert.equal((await ready(f.accountant)).totals?.[0].credit, "40000");
    assert.equal(await closeMonth(f.accountant, month, "older posting voided"), true);
  });

  test("MGT-26: successful close once with an explained unpaid balance and current delivery", async () => {
    const f = await fixture(), other = await fixture();
    await expense(other,"submitted");
    await expense(f,"draft","2025-12-01");
    await expense(f,"approved");
    await bank(f,"ignored");
    await partialBill(f);
    const owner = await mandate(f);
    const id = await insert(`INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,issued_by,issued_at)
      VALUES ($1,$2,'TWD','2025-11-01','2025-11-30','issued',$3,now())`, [f.org,owner,f.admin.userId]);
    await delivery(f,id,null,"accepted",1);
    const checks = await ready(f.accountant);
    assert.deepEqual(checks.totals,[{ currency: "TWD", billed: "10000", confirmed: "4000", open: "6000", issues: [] }]);
    assert.equal(closeStatus(checks).enabled,true);
    await closeMonth(f.accountant,month,"  clear  ");
    assert.deepEqual((await db.query(`SELECT period_month::text,closed_by,note FROM month_closes WHERE org_id=$1`, [f.org])).rows,
      [{ period_month: "2025-11-01", closed_by: f.accountant.userId, note: "clear" }]);
    assert.equal(closeStatus(await ready(f.admin)).enabled,false);
    const before = await versions(f.org);
    await assert.rejects(closeMonth(f.admin,month,"duplicate"),{ key: "errors.paymentState" });
    assert.deepEqual(await versions(f.org),before);
  });

  test("MGT-26: in-flight expense insert conflicts even without an existing expense or close row", async () => {
    const f = await fixture();
    assert.equal(closeStatus(await ready(f.accountant)).enabled,true);
    await db.query("BEGIN");
    try {
      await expense(f,"draft");
      await assert.rejects(closeMonth(f.accountant,month,"race"), e => e instanceof FlowError && e.key === "errors.monthCloseRetry" && sqlStateForLog(e) === "55P03");
    } finally { await db.query("ROLLBACK"); }
    assert.equal((await db.query("SELECT 1 FROM month_closes WHERE org_id=$1",[f.org])).rowCount,0);
    await closeMonth(f.admin,month,"after rollback");
  });

  test("MGT-26: simultaneous submissions serialize to one close and a duplicate", async () => {
    const f = await fixture();
    const before = await versions(f.org);
    const [winner] = await ordered(db, f.org,
      () => closeMonth(f.accountant, month, "first"),
      () => assert.rejects(closeMonth(f.admin, month, "second"), { key: "errors.paymentState" }));
    assert.equal(winner, true);
    assert.deepEqual((await db.query("SELECT note,closed_by FROM month_closes WHERE org_id=$1", [f.org])).rows,
      [{ note: "first", closed_by: f.accountant.userId }]);
    assert.deepEqual((await versions(f.org)).filter(row => row.source !== "month_closes"), before);
  });

  test("MGT-26: a later close covers earlier months at its organization-local close time", async () => {
    const f = await fixture();
    await closeMonth(f.accountant, "2025-12", "later");
    const before = await versions(f.org);
    const checks = await ready(f.admin);
    const { rows: [row] } = await db.query(`SELECT to_char(created_at AT TIME ZONE 'Asia/Taipei','YYYY-MM-DD HH24:MI') AS local_time
      FROM month_closes WHERE org_id=$1`, [f.org]);
    assert.equal(checks.closedAt, row.local_time);
    assert.equal(closeStatus(checks).enabled, false);
    await assert.rejects(closeMonth(f.admin, month, "earlier"), { key: "errors.monthClosePending" });
    assert.deepEqual(await versions(f.org), before);
  });

  // Spec-Change: MGT-193-AC2, a month can be closed only after it has ended (it used to be: once it has started).
  test("MGT-193-AC2: a month closes only after it ends in the organization's calendar", async () => {
    const f = await fixture();
    const { rows: [calendar] } = await db.query(`UPDATE organizations SET timezone='America/Los_Angeles' WHERE id=$1
      RETURNING to_char((now() AT TIME ZONE timezone) - interval '1 month', 'YYYY-MM') AS last_month,
        to_char(now() AT TIME ZONE timezone, 'YYYY-MM') AS current_month,
        to_char((now() AT TIME ZONE timezone) + interval '1 month', 'YYYY-MM') AS next_month`, [f.org]);
    const before = await versions(f.org);
    for (const open of [calendar.current_month, calendar.next_month]) {
      const checks = await monthCloseReadiness(f.admin, open);
      assert.equal(checks?.notEnded, true);
      assert.equal(checks && closeStatus(checks).enabled, false);
      await assert.rejects(closeMonth(f.admin, open, "too early"), { key: "errors.monthClosePending" });
    }
    assert.deepEqual(await versions(f.org), before);
    assert.equal((await monthCloseReadiness(f.admin, calendar.last_month))?.notEnded, false);
    assert.equal(await closeMonth(f.admin, calendar.last_month, "last"), true);
  });

  test("MGT-193-AC2: an earlier month with money is closed first; empty, void and other companies' months never ask", async () => {
    const f = await fixture(), other = await fixture();
    // Nothing recorded before: a company that starts in November is not asked to close October.
    await expense(f, "void", "2025-08-05"); await expense(f, "rejected", "2025-08-06");
    await expense(other, "posted", "2025-07-05"); await expense(f, "posted", "2025-11-01");
    assert.equal((await ready(f.accountant)).earlier, null);
    await expense(f, "posted", "2025-10-31"); await expense(f, "posted", "2025-09-01");
    const before = await versions(f.org);
    const checks = await ready(f.accountant);
    assert.equal(checks.earlier, "2025-09");
    assert.equal(closeStatus(checks).pending, 0);
    await assert.rejects(closeMonth(f.accountant, month, "skip"), { key: "errors.monthClosePending" });
    await assert.rejects(closeMonth(f.accountant, "2025-10", "skip"), { key: "errors.monthClosePending" });
    assert.deepEqual(await versions(f.org), before);
    await closeMonth(f.accountant, "2025-09", "first");
    assert.equal((await ready(f.accountant)).earlier, "2025-10");
    await closeMonth(f.admin, "2025-10", "second");
    assert.equal((await ready(f.accountant)).earlier, null);
    assert.equal(await closeMonth(f.accountant, month, "third"), true);
  });

  test("MGT-193-AC2: a month with only a receipt or an owner payout is closed first too; a deposit received opens no month", async () => {
    const paid = await fixture(), invoice = await partialBill(paid);
    const [{ lease_id: lease }] = (await db.query<{ lease_id: string }>("SELECT lease_id::text FROM invoices WHERE id=$1", [invoice])).rows;
    const receipt = (day: string, status: string, deposit: boolean) => insert(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source,submitted_by,confirmed_by,confirmed_at,is_deposit)
      VALUES ($1,$2,$3,'TWD',500,$4,'bank_transfer',$5::payment_status,'manager_entry',$6,CASE WHEN $5='confirmed' THEN $6::uuid END,CASE WHEN $5='confirmed' THEN now() END,$7)`,
      [paid.org, paid.property, lease, day, status, paid.admin.userId, deposit]);
    await receipt("2021-03-01", "confirmed", true); await receipt("2025-08-01", "submitted", false);
    assert.equal((await ready(paid.accountant)).earlier, null, "a deposit or an unconfirmed payment opens no month");
    await receipt("2025-10-28", "confirmed", false);
    assert.equal((await ready(paid.accountant)).earlier, "2025-10");
    await assert.rejects(closeMonth(paid.accountant, month, "skip"), { key: "errors.monthClosePending" });

    const payout = await fixture();
    assert.equal((await ready(payout.accountant)).earlier, null);
    const owner = await insert("INSERT INTO contacts(org_id,is_owner,display_name) VALUES ($1,true,'Synthetic')", [payout.org]);
    await db.query("BEGIN");
    const id = await insert(`INSERT INTO ledger_transactions(id,org_id,property_id,kind,currency,effective_date,source_table,created_by)
      VALUES (gen_random_uuid(),$1,$2,'owner_payout','TWD','2025-10-20','b014_owner_transfer_v1',$3)`, [payout.org, payout.property, payout.admin.userId]);
    await db.query(`INSERT INTO ledger_entries(org_id,transaction_id,property_id,account,currency,amount_minor,contact_id)
      VALUES ($1,$2,$3,'owner_payable','TWD',700,$4),($1,$2,$3,'cash_clearing','TWD',-700,NULL)`, [payout.org, id, payout.property, owner]);
    await db.query("COMMIT");
    assert.equal((await ready(payout.accountant)).earlier, "2025-10");
  });

  test("MGT-193-AC2: two people closing different months at once can't leave a gap", async () => {
    const early = await fixture();
    await expense(early, "posted", "2025-10-15");
    await ordered(db, early.org,
      () => closeMonth(early.accountant, "2025-10", "earlier"),
      () => closeMonth(early.admin, month, "later"));
    assert.equal((await db.query("SELECT 1 FROM month_closes WHERE org_id=$1", [early.org])).rowCount, 2);
    const late = await fixture();
    await expense(late, "posted", "2025-10-15");
    await ordered(db, late.org,
      () => assert.rejects(closeMonth(late.accountant, month, "later"), { key: "errors.monthClosePending" }),
      () => closeMonth(late.admin, "2025-10", "earlier"));
    assert.deepEqual((await db.query("SELECT to_char(period_month,'YYYY-MM') AS m FROM month_closes WHERE org_id=$1", [late.org])).rows, [{ m: "2025-10" }]);
  });

  test("MGT-26: an assigned custom accountant with month.close but no bank.reconcile cannot close", async () => {
    const f = await fixture();
    const previous = process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
    try {
      process.env.CUSTOM_ROLES_ORG_ALLOWLIST = JSON.stringify([f.org]);
      await db.query(`INSERT INTO platform_settings(key,value)
        VALUES ('custom_roles',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
        ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [f.org]);
      await db.query(`UPDATE organizations SET feature_flags=feature_flags || '{"custom_roles":true}'::jsonb WHERE id=$1`, [f.org]);
      const { roleId } = await governCustomRole(f.admin, { operation: "create", requestId: randomUUID(),
        grants: ["month.close","stmt.view","exp.add"] });
      assert.ok(roleId);
      const memberId = (await db.query("SELECT id FROM org_members WHERE org_id=$1 AND user_id=$2", [f.org,f.accountant.userId])).rows[0].id;
      await governCustomRole(f.admin, { operation: "assign", requestId: randomUUID(), roleId, memberId });
      const before = await versions(f.org);
      assert.equal(closeStatus(await ready(f.accountant)).passed.bank, false);
      await assert.rejects(closeMonth(f.accountant, month, "denied"), { key: "errors.forbidden" });
      assert.deepEqual(await versions(f.org), before);
    } finally {
      if (previous === undefined) delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
      else process.env.CUSTOM_ROLES_ORG_ALLOWLIST = previous;
    }
  });

  for (const key of ["bank_matching", "owner_net_ledger", "monthly_report_delivery"]) {
    test(`MGT-26: disabled ${key} skips outstanding work in preview and close`, async () => {
      const f = await fixture();
      const line = key === "bank_matching" ? "bank" : "statements";
      if (line === "bank") await bank(f, "unmatched");
      else await mandate(f);
      assert.equal(closeStatus(await ready(f.accountant)).passed[line], false);
      if (key === "owner_net_ledger") {
        await db.query(`UPDATE platform_settings SET value=jsonb_set(value,'{allowed_org_ids}',(value->'allowed_org_ids')-$1::text)
          WHERE key=$2`, [f.org,key]);
      } else {
        await db.query("UPDATE organizations SET feature_flags=feature_flags-$2::text WHERE id=$1", [f.org,key]);
      }
      const checks = await ready(f.accountant);
      assert.equal(checks[line], "off");
      assert.equal(closeStatus(checks).enabled, true);
      if (line === "bank") {
        // An off preview cannot authorize a close after matching is enabled again.
        await db.query(`UPDATE organizations SET feature_flags=feature_flags || '{"bank_matching":true}'::jsonb WHERE id=$1`, [f.org]);
        await assert.rejects(closeMonth(f.accountant, month, "stale off"), { key: "errors.monthClosePending" });
        await db.query("UPDATE organizations SET feature_flags=feature_flags-'bank_matching' WHERE id=$1", [f.org]);
      }
      assert.equal(await closeMonth(f.accountant, month, "feature off"), true);
    });
  }

  test("MGT-26: turning bank_matching on later neither reopens nor blocks a month closed with unmatched lines", async () => {
    const f = await fixture();
    const set = (on: boolean) => db.query(`UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object('bank_matching',$2::boolean) WHERE id=$1`, [f.org,on]);
    await set(false);
    await bank(f, "unmatched");
    assert.equal(await closeMonth(f.accountant, month, "matching off"), true);
    const closes = () => db.query("SELECT id,to_char(period_month,'YYYY-MM') AS period FROM month_closes WHERE org_id=$1 ORDER BY period_month", [f.org]);
    const before = (await closes()).rows;
    await set(true);
    const closed = await ready(f.accountant);
    assert.ok(closed.closedAt);
    assert.equal(closed.bank, null, "a closed month isn't checked again");
    assert.equal((await monthCloseReadiness(f.accountant, "2025-10"))?.closedAt, closed.closedAt, "earlier months stay closed too");
    assert.deepEqual((await closes()).rows, before);
    // The next month counts only its own lines, and isn't sent back to the closed one.
    const next = await monthCloseReadiness(f.accountant, "2025-12");
    assert.equal(next?.bank, 0);
    assert.equal(next?.earlier, null);
    assert.equal(await closeMonth(f.accountant, "2025-12", "matching on"), true);
  });

  test("MGT-26: an enabled bank read timeout blocks preview and direct close until recovery", async () => {
    const f = await fixture();
    const before = await versions(f.org);
    assert.equal(closeStatus(await ready(f.accountant)).enabled, true);
    await db.query("BEGIN");
    try {
      // Only the summary reads imports. The normal close locks can all succeed.
      await db.query("LOCK TABLE public.bank_statement_imports IN ACCESS EXCLUSIVE MODE NOWAIT");
      const checks = await ready(f.accountant);
      assert.equal(checks.bank, "retry");
      assert.equal(closeStatus(checks).pending, 1);
      await assert.rejects(closeMonth(f.accountant, month, "stale"), { key: "errors.monthCloseRetry" });
    } finally { await db.query("ROLLBACK"); }
    assert.deepEqual(await versions(f.org), before);
    assert.equal(await closeMonth(f.accountant, month, "recovered"), true);
  });

  test("MGT-26: role and organization boundaries survive, v2 retains its close", async () => {
    const f = await fixture(), other = await fixture();
    const denied = (e: unknown) => e instanceof FlowError && e.key === "errors.forbidden";
    for (const s of [await staff(f.org,"manager"), { ...f.accountant, orgId: other.org, liveOrgId: other.org },
      { ...f.accountant, sessionId: randomUUID() }]) {
      await assert.rejects(closeMonth(s,month,"denied"),denied);
    }
    assert.equal((await db.query("SELECT has_table_privilege('anon','public.month_closes','INSERT') AS allowed")).rows[0].allowed,false);
    await expense(f,"draft");
    await db.query("UPDATE organizations SET feature_flags=feature_flags-'brand_v3' WHERE id=$1", [f.org]);
    assert.equal(await monthCloseReadiness(f.accountant,month),null);
    await closeMonth(f.accountant,month,"legacy");
    assert.equal((await db.query("SELECT 1 FROM month_closes WHERE org_id=$1",[f.org])).rowCount,1);
  });
});
