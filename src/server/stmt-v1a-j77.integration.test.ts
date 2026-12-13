import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { confirmPayment, generateStatement, reversePayment } from "./domain";
import { ORG_ID, USERS } from "./ids";
import { ownerNetLedgerView, recordStatementVersion } from "./owner-net-ledger";
import { statementPreview } from "./statement-preview";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// MGT-27 / J7.7 (STMT-V1a): deliberately base-loadable at b9722ef5.
// Only base public exports; run against an explicitly disposable database clone.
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
  await flag("billing_previews",true);
  await flag("owner_net_ledger",true);
});
test.after(async()=>{await db?.end();await clone?.cleanup();});

async function flag(key:string,on:boolean) {
  await db.query(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($3::text)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`,[key,on,ORG_ID]);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object($1::text,$2::boolean) WHERE id=$3`,[key,on,ORG_ID]);
}
async function fixture() {
  const owner = (await db.query<{id:string}>(`INSERT INTO contacts(org_id,is_owner,display_name) VALUES($1,true,'J7.7 owner') RETURNING id`,[ORG_ID])).rows[0].id;
  const tenant = (await db.query<{id:string}>(`INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,'J7.7 payer') RETURNING id`,[ORG_ID])).rows[0].id;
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

async function rent(f: Fixture, month: string, amount: string) {
  const invoice = (await db.query<{id:string}>(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,issue_date,due_date,period_start,period_end,status,source,created_by,bill_to_contact_id)
    VALUES($1,$2,$3,$4,'USD',($5||'-01')::date,($5||'-05')::date,($5||'-01')::date,(($5||'-01')::date+interval '1 month - 1 day')::date,'open','recurring',$6,$7) RETURNING id`,
    [ORG_ID,f.property,f.lease,randomUUID(),month,USERS.admin,f.tenant])).rows[0].id;
  await db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor)
    VALUES($1,$2,1,'rent','J7.7 rent',1,$3::bigint,$3::bigint)`,[ORG_ID,invoice,amount]);
  const payment = (await db.query<{id:string}>(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by)
    VALUES($1,$2,$3,$4,'USD',$5::bigint,($6||'-10')::date,'bank_transfer','submitted','manager_entry',$7) RETURNING id`,
    [ORG_ID,f.property,f.lease,f.tenant,amount,month,USERS.admin])).rows[0].id;
  assert.equal((await confirmPayment(admin,payment)).status,"confirmed");
  return payment;
}

test("J7.7: B014 correction carries into next preview opening",async()=>{
  const f=await fixture();
  const payment=await rent(f,nov,"16000");
  const original=await statementPreview(admin,f.owner,nov);
  assert.ok(original);
  // The preview returned a number at b9722ef5 and decimal text on V1a.
  assert.equal(String(original.closing),"16000");
  const {statementId}=await generateStatement(admin,{ownerContactId:f.owner,month:nov,previewFingerprint:original.fingerprint});
  const originalClosing=async()=> (await db.query<{closing:string}>(
    "SELECT closing_balance_minor::text AS closing FROM owner_statements WHERE org_id=$1 AND id=$2",
    [ORG_ID,statementId])).rows[0].closing;
  assert.equal(await originalClosing(),"16000");
  await reversePayment(admin,payment,"J7.7 corrected receipt");
  const correction=await recordStatementVersion(admin,{statementId,requestId:randomUUID(),reason:"Correct reversed receipt"});
  assert.equal(correction.state,"recorded");
  const latest=(await ownerNetLedgerView(admin,statementId))?.latest;
  assert.ok(latest);
  assert.equal(latest.version_no,2);
  if (correction.state==="recorded") assert.equal(latest.id,correction.versionId);
  assert.equal(latest.snapshot.closing_minor,"0");
  assert.equal(await originalClosing(),"16000","the issued original must remain unchanged");
  const next=await statementPreview(admin,f.owner,dec);
  assert.ok(next);
  // Regression assertion: base reads the original closing (16000), not the correction (0).
  assert.equal(String(next.opening),latest.snapshot.closing_minor,"N+1 opening must carry the latest B014 closing");
});
