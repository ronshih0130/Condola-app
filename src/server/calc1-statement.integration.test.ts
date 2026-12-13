import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { ORG_ID, USERS } from "./ids";
import { generateStatement } from "./domain";
import { statementPreview } from "./statement-preview";
import { calculateStatement } from "./statement-calculation";
import { statementDetail, statementPdfSource } from "./queries";
import { ownerNetLedgerView, recordStatementVersion } from "./owner-net-ledger";
import { recordOwnerTransfer, reverseOwnerTransfer } from "./owner-transfers";
import type { Session } from "./types";

// CALC-1/CALC-RPR, MGT-25, MGT-60-AC3, MGT-27: local disposable clone only.
disposableDbUrl(process.env.DATABASE_URL,process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client, staff: Session, manager: Session;
const month = "2095-01", nextMonth = "2095-02";

test.before(async()=>{
  clone=await cloneTestDatabase();
  db=new Client({connectionString:clone.url}); await db.connect();
  staff={userId:USERS.admin,sessionId:randomUUID(),orgId:ORG_ID,liveOrgId:ORG_ID,environment:"live",
    kind:"staff",role:"admin",email:"fixture@example.invalid",name:"Fixture",locale:"en",calendar:"gregorian",leaseId:null};
  manager={...staff,userId:USERS.manager,role:"manager",sessionId:randomUUID()};
  for (const s of [staff,manager]) await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')",
    [s.sessionId,s.userId,randomUUID()]);
  for (const key of ["monthly_report_delivery","notification_events_v2","notification_delivery_v2","notification_center_v2","payment_results_v2","mgt176_payee_s1"])
    await flag(key,false);
  await flag("owner_transfers",true);
});
test.after(async()=>{await db?.end();await clone?.cleanup();});

async function flag(key:string,on:boolean) {
  await db.query(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($3::text)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`,[key,on,ORG_ID]);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object($1::text,$2::boolean) WHERE id=$3`,[key,on,ORG_ID]);
}
async function fixture() {
  const owner=(await db.query<{id:string}>(`INSERT INTO contacts(org_id,is_owner,display_name) VALUES($1,true,'CALC-1 owner') RETURNING id`,[ORG_ID])).rows[0].id;
  const property=(await db.query<{id:string}>(`INSERT INTO properties(org_id,name,country_code,currency,timezone)
    VALUES($1,$2,'US','USD','America/Los_Angeles') RETURNING id`,[ORG_ID,randomUUID()])).rows[0].id;
  await db.query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2094-01-01')`,[ORG_ID,property,owner]);
  const unit=(await db.query<{id:string}>(`INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'101') RETURNING id`,[ORG_ID,property])).rows[0].id;
  const lease=(await db.query<{id:string}>(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,start_date,currency,rent_amount_minor,due_day)
    VALUES($1,$2,$3,$3,'active','2094-01-01','USD',1000,1) RETURNING id`,[ORG_ID,property,unit])).rows[0].id;
  return {owner,property,lease};
}
type Fixture=Awaited<ReturnType<typeof fixture>>;

async function payment(f:Fixture,amount:string,isDeposit=false,electricity="0") {
  const invoice=(await db.query<{id:string}>(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,issue_date,due_date,period_start,period_end,status,source,created_by)
    VALUES($1,$2,$3,$4,'USD','2095-01-01','2095-01-05','2095-01-01','2095-01-31','open','recurring',$5) RETURNING id`,[ORG_ID,f.property,f.lease,randomUUID(),USERS.admin])).rows[0].id;
  await db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor)
    VALUES($1,$2,1,'rent','CALC-1 rent',1,LEAST($3::numeric,999999999999),$3::bigint)`,[ORG_ID,invoice,(BigInt(amount)-BigInt(electricity)).toString()]);
  if (BigInt(electricity)>BigInt(0)) await db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor)
    VALUES($1,$2,2,'utility','CALC-1b electricity',1,$3::numeric,$3::bigint)`,[ORG_ID,invoice,electricity]);
  const id=(await db.query<{id:string}>(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source,submitted_by,confirmed_by,confirmed_at,is_deposit)
    VALUES($1,$2,$3,'USD',$4::bigint,'2095-01-10','bank_transfer','confirmed','manager_entry',$5,$5,now(),$6) RETURNING id`,[ORG_ID,f.property,f.lease,amount,USERS.admin,isDeposit])).rows[0].id;
  await db.query(`INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor,created_by) VALUES($1,$2,$3,$4::bigint,$5)`,[ORG_ID,id,invoice,amount,USERS.admin]);
  return id;
}
async function fee(f:Fixture) {
  const id=(await db.query<{id:string}>(`INSERT INTO fee_rules(org_id,name,purpose,kind,currency,percent_bp)
    VALUES($1,'CALC-1 fee','management_fee','percent','USD',1000) RETURNING id`,[ORG_ID])).rows[0].id;
  await db.query(`INSERT INTO management_agreements(org_id,owner_contact_id,fee_rule_id,effective_from) VALUES($1,$2,$3,'2094-01-01')`,[ORG_ID,f.owner,id]);
}
async function expense(f:Fixture,amount:string,ticket:string|null=null,status="approved",billTo="owner") {
  await db.query(`INSERT INTO expenses(org_id,property_id,ticket_id,category,currency,amount_minor,incurred_on,paid_by,bill_to,status)
    VALUES($1,$2,$3,'fixture','USD',$4::bigint,'2095-01-12','owner',$5,$6)`,[ORG_ID,f.property,ticket,amount,billTo,status]);
}
async function issue(f:Fixture,period:string,previewEnabled:boolean) {
  const p=await statementPreview(staff,f.owner,period);
  if(previewEnabled) assert.ok(p); else assert.equal(p,null);
  const {statementId}=await generateStatement(staff,{ownerContactId:f.owner,month:period,previewFingerprint:p?.fingerprint});
  return statementId;
}
async function stored(id:string) {
  return (await db.query(`SELECT opening_balance_minor::text AS opening,rent_received_minor::text AS rent,
    other_income_minor::text AS other,management_fee_minor::text AS fee,expenses_minor::text AS expenses,
    payouts_minor::text AS payouts,closing_balance_minor::text AS closing
    FROM owner_statements WHERE org_id=$1 AND id=$2`,[ORG_ID,id])).rows[0];
}
async function verifyUnchangedVersion(f:Fixture,previewEnabled:boolean,expected: {
  rent:string; direct:string; fee:string; expenses:string; payouts:string; closing:string;
}) {
  await flag("billing_previews",previewEnabled);
  // Accounting is independent of the optional B014 UI/recording flag too.
  await flag("owner_net_ledger",false);
  const calculation=await calculateStatement(db,ORG_ID,f.owner,month);
  assert.equal(calculation.closing,expected.closing);
  assert.equal(calculation.directRent.toString(),expected.direct);
  if (previewEnabled) {
    const p=await statementPreview(manager,f.owner,month); assert.ok(p);
    assert.equal(p.fingerprint,calculation.fingerprint);
    assert.equal(p.closing,expected.closing);
    assert.equal(p.directRent.toString(),expected.direct);
  }
  const id=await issue(f,month,previewEnabled);
  const original=await stored(id);
  assert.equal((await statementDetail(staff,id))?.statement.directRent,expected.direct);
  assert.equal((await statementPdfSource(staff,id))?.statement.directRent,expected.direct);
  assert.deepEqual(original,{opening:"0",rent:expected.rent,other:"0",fee:expected.fee,expenses:expected.expenses,payouts:expected.payouts,closing:expected.closing});
  const lines=async()=>(await db.query(`SELECT line_type::text,amount_minor::text AS amount FROM owner_statement_lines WHERE org_id=$1 AND statement_id=$2 ORDER BY line_type,id`,[ORG_ID,id])).rows;
  const originalLines=await lines();
  for (const [type,value] of [["rent",expected.rent],["other_income","0"],["management_fee",expected.fee],["expense",expected.expenses]]) {
    assert.equal(originalLines.filter(row=>row.line_type===type).reduce((sum,row)=>sum+BigInt(row.amount),BigInt(0)).toString(),value);
  }
  const nextBefore=await calculateStatement(db,ORG_ID,f.owner,nextMonth);
  assert.equal(nextBefore.opening,original.closing);
  await flag("owner_net_ledger",true);
  const result=await recordStatementVersion(staff,{statementId:id,requestId:randomUUID(),reason:"No financial fact changed"});
  assert.equal(result.state,"recorded");
  const v2=(await ownerNetLedgerView(staff,id))?.latest;
  assert.ok(v2); assert.equal(v2.version_no,2);
  assert.deepEqual({
    opening:v2.snapshot.opening_minor,rent:v2.snapshot.company_rent_minor,other:v2.snapshot.other_income_minor,
    fee:v2.snapshot.management_fee_minor,expenses:v2.snapshot.expenses_minor,payouts:v2.snapshot.payouts_minor,closing:v2.snapshot.closing_minor,
  },original);
  assert.equal(v2.snapshot.direct_rent_minor,expected.direct);
  assert.deepEqual(await stored(id),original);
  assert.equal((await statementDetail(staff,id))?.statement.directRent,expected.direct);
  assert.deepEqual(await lines(),originalLines);
  const nextAfter=await calculateStatement(db,ORG_ID,f.owner,nextMonth);
  assert.equal(nextAfter.previous?.version_id,v2.id);
  assert.equal(nextAfter.opening,nextBefore.opening);
  assert.equal(nextAfter.opening,original.closing);
  assert.equal(nextAfter.closing,nextBefore.closing);
  await flag("owner_net_ledger",false);
  const nextId=await issue(f,nextMonth,previewEnabled);
  assert.equal((await stored(nextId)).opening,original.closing);
}

for (const previewEnabled of [false,true]) {
  const mode=previewEnabled ? "ON" : "OFF";
  test(`CALC-1 (a): direct rent informational, unchanged v2 and next opening; billing_previews ${mode}`,async()=>{
    const f=await fixture();
    const direct=await payment(f,"600"); const immutableDirect=await payment(f,"400"); await payment(f,"2000");
    // Confirmation takes precedence over the legacy default collector.
    await db.query(`INSERT INTO app.b010_payment_confirmations(org_id,payment_id,actor_user_id,confirmed_via,source,from_status,to_status)
      VALUES($1,$2,$3,'owner_direct','fixture','submitted','confirmed')`,[ORG_ID,direct,USERS.admin]);
    // Immutable MGT-176 receipt wins over the historical confirmation.
    await db.query(`INSERT INTO app.m176_payment_attributions(org_id,payment_id,collector,owner_contact_id)
      VALUES($1,$2,'owner',$3)`,[ORG_ID,immutableDirect,f.owner]);
    await db.query(`INSERT INTO app.b010_payment_confirmations(org_id,payment_id,actor_user_id,confirmed_via,source,from_status,to_status)
      VALUES($1,$2,$3,'management','fixture','submitted','confirmed')`,[ORG_ID,immutableDirect,USERS.admin]);
    await fee(f);
    await verifyUnchangedVersion(f,previewEnabled,{rent:"2000",direct:"1000",fee:"300",expenses:"0",payouts:"0",closing:"1700"});
  });
  test(`CALC-1b (MGT-60-AC2/AC3): 10,500 owner-direct rent + electricity is informational; billing_previews ${mode}`,async()=>{
    const f=await fixture(); await flag("billing_previews",previewEnabled);
    await payment(f,"20000");
    const before=await calculateStatement(db,ORG_ID,f.owner,month);
    const direct=await payment(f,"10500",false,"500");
    await db.query(`INSERT INTO app.b010_payment_confirmations(org_id,payment_id,actor_user_id,confirmed_via,source,from_status,to_status)
      VALUES($1,$2,$3,'owner_direct','fixture','submitted','confirmed')`,[ORG_ID,direct,USERS.admin]);
    const after=await calculateStatement(db,ORG_ID,f.owner,month);
    assert.equal(BigInt(after.closing)-BigInt(before.closing),BigInt(0));
    assert.equal(after.directRent,BigInt(10000));
    assert.equal(after.other,BigInt(0));
    assert.equal(after.propertyAmounts[0].utility,BigInt(0));
    await verifyUnchangedVersion(f,previewEnabled,{rent:"20000",direct:"10000",fee:"0",expenses:"0",payouts:"0",closing:before.closing});
  });
  test(`CALC-1 (b): deposit flag defeats rent allocation, unchanged v2 and next opening; billing_previews ${mode}`,async()=>{
    const f=await fixture(); await payment(f,"1000");await payment(f,"2000",true);await fee(f);
    await verifyUnchangedVersion(f,previewEnabled,{rent:"1000",direct:"0",fee:"100",expenses:"0",payouts:"0",closing:"900"});
  });
  test(`CALC-RPR (c): open repair expense qualifies, unchanged v2 and next opening; billing_previews ${mode}`,async()=>{
    const f=await fixture(); await payment(f,"1000");
    const ticket=(await db.query<{id:string}>(`INSERT INTO maintenance_tickets(org_id,ticket_number,property_id,category,priority,status,title,currency)
      SELECT $1,coalesce(max(ticket_number),0)+1,$2,'other','normal','open','CALC-1 repair','USD' FROM maintenance_tickets WHERE org_id=$1 RETURNING id`,[ORG_ID,f.property])).rows[0].id;
    await expense(f,"100",ticket);await expense(f,"40",ticket,"posted");
    await expense(f,"999",ticket,"draft");await expense(f,"999",ticket,"approved","manager");
    await verifyUnchangedVersion(f,previewEnabled,{rent:"1000",direct:"0",fee:"0",expenses:"140",payouts:"0",closing:"860"});
  });
  test(`CALC-1 (d): net reversal stays negative, unchanged v2 and next opening; billing_previews ${mode}`,async()=>{
    const f=await fixture();
    const scope={userId:staff.userId,orgId:staff.orgId,liveOrgId:staff.liveOrgId,environment:staff.environment};
    const requestId=randomUUID();
    assert.equal((await recordOwnerTransfer(staff,{requestId,propertyId:f.property,ownerId:f.owner,effectiveDate:"2094-12-15",
      amount:"3",reference:"CALC-1 fixture",expectedCurrency:"USD",expectedMinorUnit:2},scope)).state,"recorded");
    assert.equal((await reverseOwnerTransfer(staff,{requestId:randomUUID(),originalId:requestId,effectiveDate:"2095-01-03",reason:"CALC-1 reversal"},scope)).state,"reversed");
    await verifyUnchangedVersion(f,previewEnabled,{rent:"0",direct:"0",fee:"0",expenses:"0",payouts:"-300",closing:"300"});
  });
  test(`CALC-1: exact issue, lines, unchanged v2, carry >2^53; billing_previews ${mode}`,async()=>{
    const f=await fixture(),rent="27021597764222981",cost="9007199254740993";
    await payment(f,rent); await fee(f); await expense(f,cost);
    // Existing 10% minor-unit rounding, no new CALC-S2 rule.
    await verifyUnchangedVersion(f,previewEnabled,{rent,direct:"0",fee:"2702159776422298",expenses:cost,payouts:"0",closing:"15312238733059690"});
  });
}
