import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { tx } from "./db";
import { confirmPayment, generateStatement, reversePayment } from "./domain";
import { FlowError } from "./errors";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { ownerNetLedgerView, recordStatementVersion } from "./owner-net-ledger";
import { recordOwnerTransfer } from "./owner-transfers";
import { selectStatementOpening } from "./statement-opening";
import { statementPreview } from "./statement-preview";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// MGT-27 / J7.7, CoS ruling C (STMT-V1a): no live DB or delivery.
disposableDbUrl(process.env.DATABASE_URL,process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client, admin: Session;
const nov = "2095-11", dec = "2095-12";

test.before(async()=>{
  clone = await cloneTestDatabase();
  db = new Client({connectionString:clone.url});
  await db.connect();
  admin = {userId:USERS.admin,sessionId:randomUUID(),orgId:ORG_ID,liveOrgId:ORG_ID,environment:"live",
    kind:"staff",role:"admin",email:"fixture@example.invalid",name:"Fixture",locale:"en",calendar:"gregorian",leaseId:null};
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')",
    [admin.sessionId,admin.userId,randomUUID()]);
  for (const key of ["monthly_report_delivery","notification_events_v2","notification_delivery_v2","notification_center_v2","payment_results_v2"]) await flag(key,false);
});
test.after(async()=>{await db?.end();await clone?.cleanup();});
test.beforeEach(async()=>{await flag("billing_previews",true);await flag("owner_net_ledger",true);});

async function flag(key:string,on:boolean) {
  await db.query(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($3::text)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`,[key,on,ORG_ID]);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object($1::text,$2::boolean) WHERE id=$3`,[key,on,ORG_ID]);
}
async function fixture() {
  const owner = (await db.query<{id:string}>(`INSERT INTO contacts(org_id,is_owner,display_name) VALUES($1,true,'STMT-V1a owner') RETURNING id`,[ORG_ID])).rows[0].id;
  const tenant = (await db.query<{id:string}>(`INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,'STMT-V1a payer') RETURNING id`,[ORG_ID])).rows[0].id;
  const property = (await db.query<{id:string}>(`INSERT INTO properties(org_id,name,country_code,currency,timezone)
    VALUES($1,$2,'US','USD','America/Los_Angeles') RETURNING id`,[ORG_ID,randomUUID()])).rows[0].id;
  await db.query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2094-01-01')`,[ORG_ID,property,owner]);
  const unit = (await db.query<{id:string}>(`INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'101') RETURNING id`,[ORG_ID,property])).rows[0].id;
  const lease = (await db.query<{id:string}>(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,start_date,currency,rent_amount_minor,due_day)
    VALUES($1,$2,$3,$3,'active','2094-01-01','USD',1000,1) RETURNING id`,[ORG_ID,property,unit])).rows[0].id;
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')",[ORG_ID,lease,tenant]);
  return {owner,tenant,property,lease};
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function seedStatement(f: Fixture, month: string, close: string, status="issued", currency="USD") {
  return (await db.query<{id:string}>(`INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,opening_balance_minor,closing_balance_minor,issued_by,issued_at)
    VALUES($1,$2,$3,($4||'-01')::date,(($4||'-01')::date+interval '1 month - 1 day')::date,$5,$6::bigint,$6::bigint,$7,now()) RETURNING id`,
    [ORG_ID,f.owner,currency,month,status,close,USERS.admin])).rows[0].id;
}
async function rent(f: Fixture, month: string, amount: string) {
  const invoice = (await db.query<{id:string}>(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,issue_date,due_date,period_start,period_end,status,source,created_by,bill_to_contact_id)
    VALUES($1,$2,$3,$4,'USD',($5||'-01')::date,($5||'-05')::date,($5||'-01')::date,(($5||'-01')::date+interval '1 month - 1 day')::date,'open','recurring',$6,$7) RETURNING id`,
    [ORG_ID,f.property,f.lease,randomUUID(),month,USERS.admin,f.tenant])).rows[0].id;
  await db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor)
    VALUES($1,$2,1,'rent','STMT-V1a rent',1,$3::bigint,$3::bigint)`,[ORG_ID,invoice,amount]);
  const payment = (await db.query<{id:string}>(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by)
    VALUES($1,$2,$3,$4,'USD',$5::bigint,($6||'-10')::date,'bank_transfer','submitted','manager_entry',$7) RETURNING id`,
    [ORG_ID,f.property,f.lease,f.tenant,amount,month,USERS.admin])).rows[0].id;
  assert.equal((await confirmPayment(admin,payment)).status,"confirmed");
  return payment;
}
async function expense(f: Fixture, month: string, amount: string) {
  await db.query(`INSERT INTO expenses(org_id,property_id,category,currency,amount_minor,incurred_on,paid_by,bill_to,status)
    VALUES($1,$2,'other','USD',$3::bigint,($4||'-12')::date,'owner','owner','approved')`,[ORG_ID,f.property,amount,month]);
}
// Spec-Change: CALC-S1. Keep the negative and exact-balance fixtures via
// real payouts. An unfunded expense alone can no longer reduce opening.
async function payout(f: Fixture, month: string, amount: string) {
  await flag("owner_transfers",true);
  const result = await recordOwnerTransfer(admin, {
    requestId:randomUUID(), propertyId:f.property, ownerId:f.owner, amount,
    effectiveDate:month+"-15", reference:"Opening fixture", expectedCurrency:"USD", expectedMinorUnit:2,
  }, {userId:admin.userId,orgId:admin.orgId,liveOrgId:admin.liveOrgId,environment:admin.environment});
  assert.equal(result.state,"recorded");
}
async function preview(f: Fixture, month: string, staff=admin) {
  const result = await statementPreview(staff,f.owner,month);
  assert.ok(result);
  return result;
}
async function issue(f: Fixture, month: string) {
  const p = await preview(f,month);
  const {statementId} = await generateStatement(admin,{ownerContactId:f.owner,month,previewFingerprint:p.fingerprint});
  assert.deepEqual(await stored(statementId),{opening:p.opening,closing:p.closing});
  return statementId;
}
async function stored(id: string) {
  return (await db.query<{opening:string;closing:string}>(`SELECT opening_balance_minor::text AS opening,closing_balance_minor::text AS closing
    FROM owner_statements WHERE org_id=$1 AND id=$2`,[ORG_ID,id])).rows[0];
}
async function correction(id: string) {
  const r = await recordStatementVersion(admin,{statementId:id,requestId:randomUUID(),reason:"Correct underlying facts"});
  assert.equal(r.state,"recorded");
  const v = (await ownerNetLedgerView(admin,id))?.latest;
  assert.ok(v);
  if (r.state==="recorded") assert.equal(v.id,r.versionId);
  return v;
}

test("J7.7: real reversal and B014 correction carry into new preview, issue and B014 ledger; older issue is unchanged",async()=>{
  const f=await fixture();
  const payment=await rent(f,nov,"16000");
  const november=await issue(f,nov);
  assert.deepEqual(await stored(november),{opening:"0",closing:"16000"});
  await reversePayment(admin,payment,"J7.7 corrected receipt");
  assert.equal((await db.query("SELECT status FROM payments WHERE id=$1",[payment])).rows[0].status,"reversed");
  const v2=await correction(november);
  assert.equal(v2.version_no,2);
  assert.equal(v2.snapshot.closing_minor,"0");
  await expense(f,dec,"150");
  await payout(f,dec,"1.50");
  const p=await preview(f,dec);
  assert.deepEqual([p.expenses[0].open,p.expenseTotal,p.payouts],[BigInt(150),BigInt(0),BigInt(150)]);
  assert.equal(p.opening,"0"); assert.equal(p.closing,"-150");
  assert.equal(p.previous?.id,november); assert.equal(p.previous?.version_id,v2.id);
  const december=await issue(f,dec);
  assert.deepEqual(await stored(december),{opening:"0",closing:"-150"});
  const decemberVersion=await correction(december);
  assert.equal(decemberVersion.snapshot.opening_minor,p.opening);
  assert.equal(decemberVersion.snapshot.closing_minor,p.closing);
  assert.deepEqual(await stored(november),{opening:"0",closing:"16000"});
  // D9: a later correction must not cascade into already issued December.
  await payout(f,nov,"0.50");
  await correction(november);
  assert.deepEqual(await stored(december),{opening:"0",closing:"-150"});
});

test("latest version v3 wins, including with owner_net_ledger OFF (D8), and manager preview works",async()=>{
  const f=await fixture(), november=await seedStatement(f,nov,"10");
  await payout(f,nov,"1");
  const v2=await correction(november);
  assert.equal(v2.version_no,2);
  assert.equal((await preview(f,dec)).opening,"-100");
  await payout(f,nov,"0.20");
  const v3=await correction(november);
  assert.equal(v3.version_no,3);
  assert.equal(v3.snapshot.closing_minor,"-120");
  await flag("owner_net_ledger",false);
  assert.equal(await ownerNetLedgerView(admin,november),null);
  const manager={...admin,userId:USERS.manager,role:"manager" as const,sessionId:randomUUID()};
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')",[manager.sessionId,manager.userId,randomUUID()]);
  assert.equal((await preview(f,dec,manager)).opening,"-120");
  const p=await preview(f,dec);
  assert.equal(p.previous?.version_id,v3.id);
  assert.equal(p.opening,"-120");
  const december=await issue(f,dec);
  assert.deepEqual(await stored(december),{opening:"-120",closing:"-120"});
  // Legacy issue with both flags OFF also reads corrected history directly.
  const legacy=await fixture(), prior=await seedStatement(legacy,nov,"20");
  await flag("owner_net_ledger",true);
  await payout(legacy,nov,"0.50");
  assert.equal((await correction(prior)).snapshot.closing_minor,"-50");
  await flag("owner_net_ledger",false);
  await flag("billing_previews",false);
  const legacyIssue=await generateStatement(admin,{ownerContactId:legacy.owner,month:dec});
  assert.deepEqual(await stored(legacyIssue.statementId),{opening:"-50",closing:"-50"});
});

test("D10 correction after preview refuses issue, writes nothing, fresh preview picks the new version",async()=>{
  const f=await fixture(), november=await seedStatement(f,nov,"500");
  const old=await preview(f,dec);
  assert.equal(old.opening,"500");
  const v2=await correction(november);
  assert.equal(v2.snapshot.closing_minor,"0");
  const facts=async()=>(await db.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(s) ORDER BY id) FROM owner_statements s WHERE org_id=$1) AS statements,
    (SELECT jsonb_agg(to_jsonb(l) ORDER BY id) FROM owner_statement_lines l WHERE org_id=$1) AS lines,
    (SELECT jsonb_agg(to_jsonb(i) ORDER BY id) FROM invoices i WHERE org_id=$1) AS invoices,
    (SELECT count(*) FROM app.b014_statement_versions WHERE org_id=$1) AS versions,
    (SELECT count(*) FROM app.owner_statement_offsets WHERE org_id=$1) AS offsets,
    (SELECT count(*) FROM audit_log WHERE org_id=$1) AS audit,
    (SELECT count(*) FROM ledger_transactions WHERE org_id=$1) AS ledger,
    (SELECT count(*) FROM notifications WHERE org_id=$1) AS notices`,[ORG_ID])).rows[0];
  const before=await facts();
  await assert.rejects(()=>generateStatement(admin,{ownerContactId:f.owner,month:dec,previewFingerprint:old.fingerprint}),
    (e:unknown)=>e instanceof FlowError && e.key==="errors.statementPreviewChanged");
  assert.deepEqual(await facts(),before);
  const fresh=await preview(f,dec);
  assert.equal(fresh.opening,"0");
  assert.notEqual(fresh.fingerprint,old.fingerprint);
  // A second correction with identical money also makes the fingerprint stale.
  const v3=await correction(november);
  assert.equal(v3.snapshot.closing_minor,fresh.opening);
  const beforeEqualCorrection=await facts();
  await assert.rejects(()=>generateStatement(admin,{ownerContactId:f.owner,month:dec,previewFingerprint:fresh.fingerprint}),
    (e:unknown)=>e instanceof FlowError && e.key==="errors.statementPreviewChanged");
  assert.deepEqual(await facts(),beforeEqualCorrection);
  assert.equal((await preview(f,dec)).previous?.version_id,v3.id);
  await issue(f,dec);
});

test("first statement, base fallback, distinct currencies, draft and void exclusion",async()=>{
  const f=await fixture();
  const first=await preview(f,"2095-07");
  assert.equal(first.opening,"0"); assert.equal(first.previous,null);
  const base=await seedStatement(f,"2095-08","321");
  const foreignCurrency=await seedStatement(f,nov,"900","issued","TWD");
  await seedStatement(f,"2095-10","777","draft");
  const voided=await seedStatement(f,nov,"888");
  await expense(f,nov,"5");
  await correction(voided);
  await db.query("UPDATE owner_statements SET status='void' WHERE id=$1",[voided]);
  await seedStatement(await fixture(),nov,"12345");
  const p=await preview(f,dec);
  assert.equal(p.previous?.id,base);assert.equal(p.previous?.version_id,"base");assert.equal(p.opening,"321");
  const select=(currency:string)=>tx(admin.userId,async c=>{
    const selected=await selectStatementOpening(c,ORG_ID,f.owner,currency,"2095-12-01");
    assert.equal((await c.query("SELECT current_user AS role")).rows[0].role,"authenticated");
    return selected;
  },{orgId:ORG_ID,environment:"live"},{readOnly:true});
  assert.equal((await select("USD"))?.closing_balance_minor,"321");
  assert.equal((await select("TWD"))?.id,foreignCurrency);
  assert.equal((await select("TWD"))?.closing_balance_minor,"900");
  assert.deepEqual(await stored(await issue(f,dec)),{opening:"321",closing:"321"});
});

test("greatest strictly prior period end wins; equal ends use descending base ID",async()=>{
  const f=await fixture();
  const first=await seedStatement(f,"2095-09","10");
  const second=await seedStatement(f,"2095-10","20");
  await db.query("UPDATE owner_statements SET period_end='2095-11-30' WHERE id=ANY($1::uuid[])",[[first,second]]);
  const nonPrior=await seedStatement(f,nov,"99");
  await db.query("UPDATE owner_statements SET period_end='2095-12-01' WHERE id=$1",[nonPrior]);
  const expected=first>second ? {id:first,amount:"10"} : {id:second,amount:"20"};
  const result=await preview(f,dec);
  assert.equal(result.previous?.id,expected.id);
  assert.equal(result.opening,expected.amount);
});

test("opening and closing above 2^53 round-trip through preview, issue and B014",async()=>{
  const f=await fixture();
  const big="9007199254740999";
  await seedStatement(f,"2095-10",big);
  const november=await issue(f,nov);
  assert.deepEqual(await stored(november),{opening:big,closing:big});
  await payout(f,nov,"0.02");
  const v2=await correction(november);
  assert.equal(v2.snapshot.closing_minor,"9007199254740997");
  await payout(f,dec,"0.03");
  const p=await preview(f,dec);
  assert.equal(p.opening,"9007199254740997");assert.equal(p.closing,"9007199254740994");
  const december=await issue(f,dec);
  assert.deepEqual(await stored(december),{opening:p.opening,closing:p.closing});
  const latest=await correction(december);
  assert.equal(latest.snapshot.opening_minor,p.opening);
  assert.equal(latest.snapshot.closing_minor,p.closing);
});

test("history grants unchanged; selector admits only pinned staff scope",async()=>{
  const f=await fixture();
  await seedStatement(f,nov,"12");
  for (const role of ["anon","authenticated","service_role"]) {
    assert.equal((await db.query("SELECT has_table_privilege($1,'app.b014_statement_versions','SELECT') AS ok",[role])).rows[0].ok,false);
  }
  const deny=(e:unknown)=>e instanceof FlowError && e.key==="errors.forbidden";
  await assert.rejects(()=>tx(USERS.coastAdmin,c=>selectStatementOpening(c,ORG_ID,f.owner,"USD","2095-12-01"),{orgId:ORG2_ID,environment:"live"}),deny);
  await assert.rejects(()=>tx(USERS.owner,c=>selectStatementOpening(c,ORG_ID,f.owner,"USD","2095-12-01"),{orgId:ORG_ID,environment:"live"}),deny);
});
