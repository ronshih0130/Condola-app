import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { tx } from "./db";
import { FlowError } from "./errors";
import { generateStatement } from "./domain";
import { statementPreview } from "./statement-preview";
import { calculateStatement } from "./statement-calculation";
import { listStatements, statementDetail, statementPdfSource, statementRoster } from "./queries";
import { canRecoverStatement, ownerNetLedgerView, recordStatementVersion } from "./owner-net-ledger";
import type { OwnerNetSnapshot } from "./owner-net-ledger-rules";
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
async function fixture(orgId = ORG_ID) {
  const owner=(await db.query<{id:string}>(`INSERT INTO contacts(org_id,is_owner,display_name) VALUES($1,true,'CALC-1 owner') RETURNING id`,[orgId])).rows[0].id;
  const property=(await db.query<{id:string}>(`INSERT INTO properties(org_id,name,country_code,currency,timezone)
    VALUES($1,$2,'US','USD','America/Los_Angeles') RETURNING id`,[orgId,randomUUID()])).rows[0].id;
  await db.query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2094-01-01')`,[orgId,property,owner]);
  const unit=(await db.query<{id:string}>(`INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'101') RETURNING id`,[orgId,property])).rows[0].id;
  const lease=(await db.query<{id:string}>(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,start_date,currency,rent_amount_minor,due_day)
    VALUES($1,$2,$3,$3,'active','2094-01-01','USD',1000,1) RETURNING id`,[orgId,property,unit])).rows[0].id;
  return {orgId,owner,property,unit,lease,actor:orgId === ORG_ID ? USERS.admin : USERS.coastAdmin};
}
type Fixture=Awaited<ReturnType<typeof fixture>>;

async function invoiceFor(f:Fixture,amount:string,electricity="0",addOn="0") {
  const {orgId,actor} = f;
  const invoice=(await db.query<{id:string}>(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,issue_date,due_date,period_start,period_end,status,source,created_by)
    VALUES($1,$2,$3,$4,'USD','2095-01-01','2095-01-05','2095-01-01','2095-01-31','open','recurring',$5) RETURNING id`,[orgId,f.property,f.lease,randomUUID(),actor])).rows[0].id;
  await db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor)
    VALUES($1,$2,1,'rent','CALC-1 rent',1,LEAST($3::numeric,999999999999),$3::bigint)`,[orgId,invoice,(BigInt(amount)-BigInt(electricity)-BigInt(addOn)).toString()]);
  if (BigInt(electricity)>BigInt(0)) await db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor)
    VALUES($1,$2,2,'utility','CALC-1b electricity',1,$3::numeric,$3::bigint)`,[orgId,invoice,electricity]);
  if (BigInt(addOn)>BigInt(0)) await db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor)
    VALUES($1,$2,3,'add_on','Other charge',1,$3::numeric,$3::bigint)`,[orgId,invoice,addOn]);
  return invoice;
}
async function allocate(f:Fixture,invoice:string,amount:string,paidOn:string,isDeposit=false,status="confirmed") {
  const {orgId,actor} = f;
  const id=(await db.query<{id:string}>(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source,submitted_by,confirmed_by,confirmed_at,is_deposit)
    VALUES($1,$2,$3,'USD',$4::bigint,$5::date,'bank_transfer',$6::payment_status,'manager_entry',$7,
      CASE WHEN $6='confirmed' THEN $7::uuid END,CASE WHEN $6='confirmed' THEN now() END,$8) RETURNING id`,[orgId,f.property,f.lease,amount,paidOn,status,actor,isDeposit])).rows[0].id;
  await db.query(`INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor,created_by) VALUES($1,$2,$3,$4::bigint,$5)`,[orgId,id,invoice,amount,actor]);
  return id;
}
async function payment(f:Fixture,amount:string,isDeposit=false,electricity="0") {
  return allocate(f,await invoiceFor(f,amount,electricity),amount,"2095-01-10",isDeposit);
}
async function fee(f:Fixture) {
  const id=(await db.query<{id:string}>(`INSERT INTO fee_rules(org_id,name,purpose,kind,currency,percent_bp)
    VALUES($1,'CALC-1 fee','management_fee','percent','USD',1000) RETURNING id`,[ORG_ID])).rows[0].id;
  await db.query(`INSERT INTO management_agreements(org_id,owner_contact_id,fee_rule_id,effective_from) VALUES($1,$2,$3,'2094-01-01')`,[ORG_ID,f.owner,id]);
}
async function expense(f:Fixture,amount:string,ticket:string|null=null,status="approved",billTo="owner") {
  const { rows } = await db.query<{id:string}>(`INSERT INTO expenses(org_id,property_id,ticket_id,category,currency,amount_minor,incurred_on,paid_by,bill_to,status)
    VALUES($1,$2,$3,'fixture','USD',$4::bigint,'2095-01-12','owner',$5,$6) RETURNING id`,[ORG_ID,f.property,ticket,amount,billTo,status]);
  return rows[0].id;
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
  // Spec-Change: screens.md R1-STMT-ONE D8 option A. Accounting reads also work with B014 OFF.
  assert.equal(await ownerNetLedgerView(staff,id),null);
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

test("B-014 / MGT-25: prior-month owner receipt limits this month's company rent, fee, issued lines and correction",async()=>{
  await flag("billing_previews",true);
  await flag("owner_net_ledger",false);
  const f=await fixture(), invoice=await invoiceFor(f,"1200","200");
  await fee(f);
  const earlier=await allocate(f,invoice,"800","2095-01-31");
  await db.query(`INSERT INTO app.b010_payment_confirmations(org_id,payment_id,actor_user_id,confirmed_via,source,from_status,to_status)
    VALUES($1,$2,$3,'owner_direct','fixture','submitted','confirmed')`,[ORG_ID,earlier,USERS.admin]);
  const current=await allocate(f,invoice,"250","2095-02-01");
  const jan=await calculateStatement(db,ORG_ID,f.owner,month);
  // Spec-Change: CALC-S1. Direct rent still assesses 80, all outstanding.
  assert.deepEqual([jan.rent,jan.directRent,jan.feeOffset.assessed],[BigInt(0),BigInt(800),BigInt(80)]);
  assert.deepEqual([jan.fee,jan.feeOffset.open,jan.closing],[BigInt(0),BigInt(80),"0"]);
  const preview=await statementPreview(manager,f.owner,nextMonth);
  assert.ok(preview);
  assert.deepEqual(preview.payments.map(p=>p.id),[current]);
  assert.equal(preview.payments[0].allocations[0].prior_minor,"800");
  assert.deepEqual([preview.rent,preview.propertyAmounts[0].utility,preview.fee,preview.closing],
    [BigInt(200),BigInt(50),BigInt(20),"230"]);

  // No allocation, invoice or selected payment changes. The earlier ordering
  // key alone must make this preview stale, even though the offset is still 800.
  await db.query(`UPDATE payments SET confirmed_at=confirmed_at+interval '1 microsecond'
    WHERE org_id=$1 AND id=$2`,[ORG_ID,earlier]);
  await assert.rejects(generateStatement(staff,{ownerContactId:f.owner,month:nextMonth,previewFingerprint:preview.fingerprint}),
    (e:unknown)=>e instanceof FlowError && e.key==="errors.statementPreviewChanged");
  const id=await issue(f,nextMonth,true);
  assert.deepEqual(await stored(id),{opening:"0",rent:"200",other:"50",fee:"20",expenses:"0",payouts:"0",closing:"230"});
  const lines=await db.query(`SELECT line_type,amount_minor::text AS amount FROM owner_statement_lines
    WHERE org_id=$1 AND statement_id=$2 AND line_type IN ('rent','other_income')`,[ORG_ID,id]);
  assert.deepEqual(Object.fromEntries(lines.rows.map(l=>[l.line_type,l.amount])),{rent:"200",other_income:"50"});
  await flag("owner_net_ledger",true);
  const version=await recordStatementVersion(staff,{statementId:id,requestId:randomUUID(),reason:"Verify split receipt"});
  assert.equal(version.state,"recorded");
  const snapshot=(await ownerNetLedgerView(staff,id))?.latest?.snapshot;
  assert.ok(snapshot);
  assert.deepEqual([snapshot.company_rent_minor,snapshot.other_income_minor,snapshot.management_fee_minor],["200","50","20"]);
});

test("B-014: reversed, submitted and deposit-marked allocations leave rent available",async()=>{
  const f=await fixture(), invoice=await invoiceFor(f,"1200","200");
  const earlier=await allocate(f,invoice,"800","2095-01-10");
  await allocate(f,invoice,"250","2095-02-02");
  assert.equal((await calculateStatement(db,ORG_ID,f.owner,nextMonth)).rent,BigInt(200));
  await db.query("UPDATE payments SET status='reversed' WHERE org_id=$1 AND id=$2",[ORG_ID,earlier]);
  await allocate(f,invoice,"800","2095-01-11",false,"submitted");
  const deposit=await allocate(f,invoice,"800","2095-01-12",true);
  const jan=await calculateStatement(db,ORG_ID,f.owner,month);
  assert.deepEqual(jan.payments.map(p=>p.id),[deposit]);
  assert.equal(jan.payments[0].allocations[0].attributed.deposit,BigInt(800));
  const feb=await calculateStatement(db,ORG_ID,f.owner,nextMonth);
  assert.equal(feb.payments[0].allocations[0].prior_minor,"0");
  assert.deepEqual([feb.rent,feb.other],[BigInt(250),BigInt(0)]);
});

test("B-014: same-day confirmation time precedes payment ID, including microsecond ties",async()=>{
  const f=await fixture(), invoice=await invoiceFor(f,"1200","200");
  const ids=[await allocate(f,invoice,"600","2095-01-10"),await allocate(f,invoice,"600","2095-01-10")].sort();
  for (const tied of [false,true]) {
    await db.query(`UPDATE payments SET confirmed_at=timestamptz '2095-01-10 12:00:00Z'
      + CASE WHEN id=$3 AND NOT $4::boolean THEN interval '1 microsecond' ELSE interval '0' END
      WHERE org_id=$1 AND id=ANY($2::uuid[])`,[ORG_ID,ids,ids[0],tied]);
    const calc=await calculateStatement(db,ORG_ID,f.owner,month);
    assert.deepEqual(calc.payments.map(p=>p.id),ids);
    assert.deepEqual(calc.payments.map(p=>p.allocations[0].attributed.rent),
      tied ? [BigInt(600),BigInt(400)] : [BigInt(400),BigInt(600)]);
  }
});

test("B-014: foreign allocations affect neither prior consumption nor the fingerprint, anonymous reads denied",async()=>{
  await flag("billing_previews",true);
  const f=await fixture(), invoice=await invoiceFor(f,"1200","200");
  const current=await allocate(f,invoice,"250","2095-02-01");
  const before=await calculateStatement(db,ORG_ID,f.owner,nextMonth);
  const foreign=await fixture(ORG2_ID), otherInvoice=await invoiceFor(foreign,"1200","200");
  await allocate(foreign,otherInvoice,"800","2095-01-31");
  await allocate(foreign,otherInvoice,"250","2095-02-01");
  const after=await statementPreview(staff,f.owner,nextMonth);
  assert.ok(after);
  assert.equal(after.fingerprint,before.fingerprint);
  assert.deepEqual(after.payments.map(p=>p.id),[current]);
  assert.equal(after.rent,BigInt(250));
  await assert.rejects(statementPreview(staff,foreign.owner,nextMonth),
    (e:unknown)=>e instanceof FlowError && e.key==="errors.notFound");
  await db.query("BEGIN READ ONLY");
  try {
    await db.query("SET LOCAL ROLE anon");
    await assert.rejects(calculateStatement(db,ORG_ID,f.owner,nextMonth),
      (e:unknown)=>(e as {code?:string}).code==="42501");
  } finally { await db.query("ROLLBACK"); }
});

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

// CALC-S1 / MGT-60-AC2, MGT-62-AC1…5 and MGT-27. Exercise the same
// disposable, authenticated issuance and correction paths as CALC-1.
async function authenticateFixture(userId: string, activeOrg: string) {
  await db.query(`SELECT set_config('request.jwt.claim.sub',$1,true),set_config('app.active_org_id',$2,true),
    set_config('app.env','live',true)`,[userId,activeOrg]);
  await db.query("SET LOCAL ROLE authenticated");
}

async function readOffsets(id: string, userId: string, activeOrg: string) {
  await db.query("BEGIN READ ONLY");
  try {
    await authenticateFixture(userId, activeOrg);
    return (await db.query(`SELECT * FROM app.current_owner_statement_offsets($1) ORDER BY expense_id NULLS FIRST`,[id])).rows;
  } finally { await db.query("ROLLBACK"); }
}

async function offsetHistory(id: string) {
  return (await db.query(`SELECT * FROM app.owner_statement_offsets WHERE org_id=$1 AND statement_id=$2
    ORDER BY version_id NULLS FIRST,expense_id NULLS FIRST`,[ORG_ID,id])).rows;
}

// CALC-S1 / MGT-62, MGT-27 (CoS decision A, 12/12). Exercise both writers.
for (const rent of ["1000", "0"]) {
  test(`CALC-S1: zero fee with rent ${rent} and no expenses marks each version complete but reads empty`, async () => {
    await flag("billing_previews", false);
    await flag("owner_net_ledger", true);
    const f = await fixture();
    if (rent === "0") await fee(f); // Vacant month, 10% of zero.
    else await payment(f, rent); // Rent collected, no fee rule.
    const id = await issue(f, month, false);
    const original = await stored(id);
    assert.deepEqual([original.rent, original.fee, original.expenses], [rent, "0", "0"]);
    assert.equal((await statementPdfSource(staff, id))?.statement.calculationPolicy, "calc-s3-v1");
    const sources = async () => (await offsetHistory(id)).map(row =>
      [row.version_id, row.expense_id, row.assessed_minor, row.applied_minor, row.open_minor]);
    const feeRow = [null, null, "0", "0", "0"];
    assert.deepEqual(await sources(), [feeRow]);
    assert.deepEqual(await readOffsets(id, staff.userId, ORG_ID), []);

    const v2 = await recordStatementVersion(staff, { statementId: id, requestId: randomUUID(), reason: "Confirm zero fee" });
    assert.ok(v2.state === "recorded");
    assert.deepEqual(await sources(), [feeRow, [v2.versionId, null, "0", "0", "0"]]);
    assert.deepEqual(await readOffsets(id, staff.userId, ORG_ID), []);
  });
}

// Simulate rows predating V1b in the disposable clone. Suspend only the
// new constraint for this insert, under a transaction-local exclusive lock.
// B014's SQL test separately proves this writer now fails at commit.
async function legacyCorrection(id: string, snapshot: OwnerNetSnapshot) {
  await db.query("BEGIN");
  try {
    await db.query("ALTER TABLE app.b014_statement_versions DISABLE TRIGGER statement_version_requires_detail");
    await authenticateFixture(staff.userId, ORG_ID);
    const { rows } = await db.query<{ id: string }>(
      `SELECT app.b014_record_statement_version($1,$2,'Legacy correction',$3::jsonb) AS id`,
      [id,randomUUID(),JSON.stringify(snapshot)]);
    await db.query("RESET ROLE");
    await db.query("ALTER TABLE app.b014_statement_versions ENABLE TRIGGER statement_version_requires_detail");
    await db.query("COMMIT");
    return rows[0];
  } catch (error) { await db.query("ROLLBACK"); throw error; }
}

test("V1B-R3 one unavailable statement does not hide the list", async () => {
  await flag("billing_previews", true);
  await flag("owner_net_ledger", true);
  const bad = await fixture(), good = await fixture(), pending = await fixture();
  await payment(bad, "16000");
  await payment(good, "700");
  const badId = await issue(bad, month, true);
  const goodId = await issue(good, month, true);
  const correction = await recordStatementVersion(staff, { statementId: badId, requestId: randomUUID(), reason: "Complete" });
  assert.equal(correction.state, "recorded");
  const latest = (await ownerNetLedgerView(staff, badId))?.latest;
  assert.ok(latest);
  const stale = await statementPreview(staff, bad.owner, nextMonth);
  assert.ok(stale);
  await legacyCorrection(badId, latest.snapshot);

  await assert.doesNotReject(async () => {
    for (const rows of [await listStatements(manager), await statementRoster(manager, month)]) {
      const refused = rows.find(r => r.id === badId);
      assert.ok(refused?.unavailable);
      for (const key of ["rent", "closing", "versionId", "versionNo", "generated"]) assert.ok(!(key in refused));
      assert.equal(rows.find(r => r.id === goodId)?.closing, "700");
    }
  }, "V1B-R3 one unavailable statement does not hide the list");

  // MGT-25 / D8 / D10. A legacy TWD correction for the same owner
  // must not block that owner's pending USD issue or the next USD opening.
  const foreign = (await db.query<{ id: string }>(`INSERT INTO owner_statements
    (org_id,owner_contact_id,currency,period_start,period_end,status,issued_by,issued_at)
    VALUES($1,$2,'TWD','2095-01-01','2095-01-31','issued',$3,now()) RETURNING id`,
    [ORG_ID, pending.owner, staff.userId])).rows[0].id;
  await legacyCorrection(foreign, { ...latest.snapshot, statement_id: foreign, currency: "TWD" });
  const usd = await issue(pending, month, true);
  assert.equal((await stored(usd)).opening, "0");
  assert.equal((await statementPreview(manager, pending.owner, nextMonth))?.previous?.id, usd);
  assert.equal((await stored(await issue(good, nextMonth, true))).opening, "700");
  await assert.rejects(statementPreview(manager, bad.owner, nextMonth), { key: "errors.statementPreviewChanged" });
  await assert.rejects(generateStatement(staff, { ownerContactId: bad.owner, month: nextMonth,
    previewFingerprint: stale.fingerprint }), { key: "errors.statementPreviewChanged" });
  await flag("billing_previews", false);
  await assert.rejects(generateStatement(staff, { ownerContactId: bad.owner, month: nextMonth }),
    { key: "errors.statementPreviewChanged" });
  assert.equal((await db.query(`SELECT id FROM owner_statements WHERE org_id=$1 AND owner_contact_id=$2
    AND period_start=$3`, [ORG_ID, bad.owner, nextMonth + "-01"])).rowCount, 0);

  // MGT-27. No regular ledger, document or PDF until an admitted append.
  const accountant = { ...staff, userId: USERS.accountant, role: "accountant" as const, sessionId: randomUUID() };
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')",
    [accountant.sessionId, accountant.userId, randomUUID()]);
  await assert.rejects(statementDetail(staff, badId), /Statement unavailable/);
  await assert.rejects(statementPdfSource(staff, badId), /Statement unavailable/);
  assert.equal(await ownerNetLedgerView(staff, badId), null);
  for (const writer of [staff, accountant]) assert.equal(await canRecoverStatement(writer, badId), true);
  assert.equal(await canRecoverStatement(manager, badId), false);
  assert.equal(await canRecoverStatement(staff, goodId), false);
  await flag("owner_net_ledger", false);
  assert.equal(await canRecoverStatement(staff, badId), false);
  await assert.rejects(statementDetail(staff, badId), /Statement unavailable/);
  await assert.rejects(statementPdfSource(staff, badId), /Statement unavailable/);
  await flag("billing_previews", true);
  await assert.rejects(statementPreview(manager, bad.owner, nextMonth), { key: "errors.statementPreviewChanged" });
  await flag("owner_net_ledger", true);
  const fixed = await recordStatementVersion(accountant, { statementId: badId, requestId: randomUUID(), reason: "Recover" });
  assert.equal(fixed.state, "recorded");
  assert.equal((await statementDetail(manager, badId))?.statement.versionId, fixed.versionId);
  assert.equal(await canRecoverStatement(accountant, badId), false);
  assert.equal((await statementPreview(manager, bad.owner, nextMonth))?.previous?.version_id, fixed.versionId);
});

test("CALC-S1: a legacy correction on an S1 statement fails closed only for admitted staff", async () => {
  await flag("billing_previews", false);
  await flag("owner_net_ledger", true);
  const f = await fixture();
  await fee(f);
  await payment(f, "1000");
  await expense(f, "75");
  const id = await issue(f, month, false);
  const v2 = await recordStatementVersion(staff, { statementId: id, requestId: randomUUID(), reason: "Complete correction" });
  assert.ok(v2.state === "recorded");
  assert.deepEqual((await readOffsets(id, staff.userId, ORG_ID)).map(row => row.version_id), [v2.versionId, v2.versionId]);
  const previous = (await ownerNetLedgerView(staff, id))?.latest;
  assert.ok(previous && previous.id === v2.versionId);

  const v3 = await legacyCorrection(id, previous.snapshot);
  // Spec-Change: R1-STMT-ONE D8. Keep the totals history, refuse the incomplete document.
  assert.equal((await db.query("SELECT id FROM app.b014_statement_versions WHERE statement_id=$1 ORDER BY version_no DESC LIMIT 1",[id])).rows[0].id, v3.id);
  assert.equal(await ownerNetLedgerView(staff, id), null);
  await assert.rejects(statementDetail(staff,id), /Statement unavailable/);
  await assert.rejects(statementPdfSource(staff,id), /Statement unavailable/);
  assert.equal((await offsetHistory(id)).filter(row => row.version_id === v3.id).length, 0);
  const incomplete = { code: "P0S01", message: "Statement offsets incomplete" };
  await assert.rejects(readOffsets(id, staff.userId, ORG_ID), incomplete);
  assert.deepEqual(await readOffsets(id, USERS.maintenance, ORG_ID), []);
  assert.deepEqual(await readOffsets(id, USERS.coastAdmin, ORG2_ID), []);

  // An expense alone must not count as completion either.
  const partial = await db.query(`INSERT INTO app.owner_statement_offsets
    (org_id,statement_id,version_id,expense_id,currency,minor_unit,assessed_minor,applied_minor)
    SELECT org_id,statement_id,$4,expense_id,currency,minor_unit,assessed_minor,applied_minor
    FROM app.owner_statement_offsets WHERE org_id=$1 AND statement_id=$2 AND version_id=$3 AND expense_id IS NOT NULL`,
    [ORG_ID, id, v2.versionId, v3.id]);
  assert.equal(partial.rowCount, 1);
  await assert.rejects(readOffsets(id, staff.userId, ORG_ID), incomplete);

  // A later complete version is readable without repairing immutable history.
  const v4 = await recordStatementVersion(staff, { statementId: id, requestId: randomUUID(), reason: "New S1 correction" });
  assert.ok(v4.state === "recorded");
  assert.deepEqual((await readOffsets(id, staff.userId, ORG_ID)).map(row => row.version_id), [v4.versionId, v4.versionId]);
});

// Spec-Change: CALC-S1 / MGT-27, MGT-62 (CoS Option 1, 12/12).
// A correction can be the first S1 version of an unmarked issue.
async function preS1Statement() {
  const f = await fixture();
  const expenseId = await expense(f, "75");
  const { rows: [{ id }] } = await db.query<{ id: string }>(`INSERT INTO public.owner_statements
    (org_id,owner_contact_id,currency,period_start,period_end,status,fee_rule_snapshot,issued_by,issued_at,
     expenses_minor,closing_balance_minor)
    VALUES ($1,$2,'USD','2095-01-01','2095-01-31','issued','{"name":null}',$3,now(),75,-75) RETURNING id`,
    [ORG_ID, f.owner, staff.userId]);
  return { id, expenseId };
}

test("CALC-S1: a never-corrected pre-S1 statement reads empty", async () => {
  const { id } = await preS1Statement();
  assert.deepEqual(await offsetHistory(id), []);
  assert.deepEqual(await readOffsets(id, staff.userId, ORG_ID), []);
});

test("CALC-S1: the issue marker alone requires a fee row even with no offset history", async () => {
  const f = await fixture();
  const { rows: [{ id }] } = await db.query<{ id: string }>(`INSERT INTO public.owner_statements
    (org_id,owner_contact_id,currency,period_start,period_end,status,fee_rule_snapshot,issued_by,issued_at)
    VALUES ($1,$2,'USD','2095-01-01','2095-01-31','issued','{"calculation_policy":"calc-s1-v1"}',$3,now()) RETURNING id`,
    [ORG_ID, f.owner, staff.userId]);
  assert.deepEqual(await offsetHistory(id), []);
  await assert.rejects(readOffsets(id, staff.userId, ORG_ID), { code: "P0S01", message: "Statement offsets incomplete" });
});

test("CALC-S1: rechecking a pre-S1 statement exposes the correction's open expense", async () => {
  await flag("owner_net_ledger", true);
  const { id, expenseId } = await preS1Statement();
  const original = await stored(id);
  assert.deepEqual([original.rent, original.fee, original.expenses, original.closing], ["0", "0", "75", "-75"]);
  const v2 = await recordStatementVersion(staff, { statementId: id, requestId: randomUUID(), reason: "Recheck" });
  assert.ok(v2.state === "recorded");
  const latest = (await ownerNetLedgerView(staff, id))?.latest;
  assert.ok(latest && latest.id === v2.versionId);
  assert.deepEqual([latest.version_no, latest.snapshot.closing_minor], [2, "0"]);
  assert.deepEqual(await stored(id), original);
  assert.equal((await offsetHistory(id)).length, 2);
  const rows = await readOffsets(id, staff.userId, ORG_ID);
  assert.deepEqual(rows.map(row => [row.version_id, row.expense_id, row.assessed_minor, row.applied_minor, row.open_minor]),
    [[v2.versionId, expenseId, "75", "0", "75"]]);

  // Only the middle version has offsets. Its fee cannot satisfy v3.
  await legacyCorrection(id, latest.snapshot);
  await assert.rejects(readOffsets(id, staff.userId, ORG_ID), { code: "P0S01", message: "Statement offsets incomplete" });
});

test("CALC-S1: removing the issue marker as admin preserves reads and the latest fee requirement", async () => {
  await flag("billing_previews", false);
  await flag("owner_net_ledger", true);
  const f = await fixture();
  const expenseId = await expense(f, "75");
  const id = await issue(f, month, false);
  const v2 = await recordStatementVersion(staff, { statementId: id, requestId: randomUUID(), reason: "Recheck" });
  assert.ok(v2.state === "recorded");
  const previous = (await ownerNetLedgerView(staff, id))?.latest;
  assert.ok(previous && previous.id === v2.versionId);

  const update = await tx(staff.userId, client => client.query(`
    UPDATE public.owner_statements SET fee_rule_snapshot = fee_rule_snapshot - 'calculation_policy'
     WHERE org_id = $1 AND id = $2 AND fee_rule_snapshot->>'calculation_policy' = 'calc-s3-v1'
     RETURNING current_user AS db_role, fee_rule_snapshot ? 'calculation_policy' AS marked`,
    [ORG_ID, id]), { orgId: ORG_ID, environment: staff.environment });
  assert.deepEqual(update.rows, [{ db_role: "authenticated", marked: false }]);
  const rows = await readOffsets(id, staff.userId, ORG_ID);
  assert.deepEqual(rows.map(row => [row.version_id, row.expense_id, row.open_minor]), [[v2.versionId, expenseId, "75"]]);

  const v3 = await legacyCorrection(id, previous.snapshot);
  // Spec-Change: R1-STMT-ONE D8. Keep the totals history, refuse the incomplete document.
  assert.equal((await db.query("SELECT id FROM app.b014_statement_versions WHERE statement_id=$1 ORDER BY version_no DESC LIMIT 1",[id])).rows[0].id, v3.id);
  assert.equal(await ownerNetLedgerView(staff, id), null);
  await assert.rejects(statementDetail(staff,id), /Statement unavailable/);
  await assert.rejects(statementPdfSource(staff,id), /Statement unavailable/);
  await assert.rejects(readOffsets(id, staff.userId, ORG_ID), { code: "P0S01", message: "Statement offsets incomplete" });
});

test("CALC-S1: retain zero links, hide detail, reallocate once on correction and carry only current closing",async()=>{
  await flag("billing_previews",true);
  await flag("owner_net_ledger",true);
  const f=await fixture();
  await fee(f);
  await payment(f,"1200",false,"200"); // 1000 rent, 200 other, 100 fee.
  const add = async (day:string, amount:string, label:string) => (await db.query(`
    INSERT INTO expenses(org_id,property_id,category,description,currency,amount_minor,incurred_on,paid_by,bill_to,status)
    VALUES($1,$2,'repair',$3,'USD',$4,$5,'manager_firm','owner','approved') RETURNING id`,
    [ORG_ID,f.property,label,amount,"2095-01-"+day])).rows[0].id;
  const late=await add("20","300","Later repair");
  const early=await add("01","950","First repair");
  const stale=await statementPreview(staff,f.owner,month);
  assert.ok(stale);
  // Only the outstanding portion changes. No statement or offset may survive.
  await db.query("UPDATE expenses SET amount_minor=350 WHERE org_id=$1 AND id=$2",[ORG_ID,late]);
  const counts=async()=>(await db.query(`SELECT
    (SELECT count(*) FROM public.owner_statements WHERE org_id=$1) AS issues,
    (SELECT count(*) FROM public.owner_statement_lines WHERE org_id=$1) AS lines,
    (SELECT count(*) FROM app.owner_statement_offsets WHERE org_id=$1) AS offsets`,[ORG_ID])).rows[0];
  const before=await counts();
  await assert.rejects(generateStatement(staff,{month,ownerContactId:f.owner,previewFingerprint:stale.fingerprint}),
    (e:unknown)=>e instanceof FlowError && e.key==="errors.statementPreviewChanged");
  assert.deepEqual(await counts(),before);
  const preview=await statementPreview(staff,f.owner,month);
  assert.ok(preview);
  assert.equal(preview.closing,stale.closing);
  assert.notEqual(preview.fingerprint,stale.fingerprint);
  const input={month,ownerContactId:f.owner,previewFingerprint:preview.fingerprint};
  const {statementId:id}=await generateStatement(staff,input);
  const original=await offsetHistory(id);
  assert.equal(original.length,3);
  assert.ok(original.every(row=>row.version_id===null && row.currency==="USD" && row.minor_unit===2));
  assert.deepEqual(await stored(id),{opening:"0",rent:"1000",other:"200",fee:"100",expenses:"900",payouts:"0",closing:"200"});
  assert.deepEqual(await generateStatement(staff,input),{statementId:id});
  assert.deepEqual(await offsetHistory(id),original);
  const current=async()=>Object.fromEntries((await readOffsets(id,staff.userId,ORG_ID)).map(row=>[
    row.expense_id ?? "fee",[row.assessed_minor,row.applied_minor,row.open_minor],
  ]));
  assert.deepEqual(await current(),{fee:["100","100","0"],[early]:["950","900","50"],[late]:["350","0","350"]});
  const links=(await db.query(`SELECT expense_id,amount_minor,property_id FROM owner_statement_lines
    WHERE org_id=$1 AND statement_id=$2 AND line_type='expense' ORDER BY description`,[ORG_ID,id])).rows;
  assert.deepEqual(links,[{expense_id:early,amount_minor:"900",property_id:f.property},{expense_id:late,amount_minor:"0",property_id:f.property}]);
  for (const change of ["amount_minor=351","status='void'"]) {
    await assert.rejects(db.query(`UPDATE expenses SET ${change} WHERE org_id=$1 AND id=$2`,[ORG_ID,late]),{code:"23514"});
  }
  const detail=await statementDetail(staff,id), pdf=await statementPdfSource(staff,id);
  assert.ok(detail && pdf);
  assert.equal(pdf.statement.calculationPolicy,"calc-s3-v1");
  // Spec-Change: MGT-213-AC1 (adopted 2026-12-22) — a cost comes with its date.
  assert.deepEqual(detail.lines.filter(l=>l.line_type==="expense"),[{line_type:"expense",description:"First repair",amount:"900",date:"2095-01-01"}]);
  assert.deepEqual(pdf.lines.filter(l=>l.lineType==="expense"),[{lineType:"expense",description:"First repair",amount:"900",date:"2095-01-01"}]);
  assert.equal((await calculateStatement(db,ORG_ID,f.owner,nextMonth)).opening,"200");

  await payment(f,"200",false,"100"); // R=1100, other=300, fee=110. Remaining rent 990.
  const request={statementId:id,requestId:randomUUID(),reason:"New January receipt"};
  const result=await recordStatementVersion(staff,request);
  assert.ok(result.state==="recorded");
  const snapshot=(await ownerNetLedgerView(staff,id))?.latest?.snapshot;
  assert.ok(snapshot);
  assert.deepEqual([snapshot.management_fee_minor,snapshot.expenses_minor,snapshot.closing_minor],["110","990","300"]);
  assert.doesNotMatch(JSON.stringify(snapshot),/assessed|open_minor|expense_id|grossExpenses/);
  const history=await offsetHistory(id);
  assert.equal(history.length,6);
  assert.deepEqual(history.filter(a=>!a.version_id),original);
  // NULL for fee and/or original version must not bypass source uniqueness.
  for (const row of history) {
    await assert.rejects(db.query(`INSERT INTO app.owner_statement_offsets
      (org_id,statement_id,version_id,expense_id,currency,minor_unit,assessed_minor,applied_minor)
      SELECT org_id,statement_id,version_id,expense_id,currency,minor_unit,assessed_minor,applied_minor
        FROM app.owner_statement_offsets WHERE org_id=$1 AND id=$2`,[ORG_ID,row.id]),{code:"23505"});
  }
  assert.deepEqual(await current(),{fee:["110","110","0"],[early]:["950","950","0"],[late]:["350","40","310"]});
  assert.ok((await readOffsets(id,staff.userId,ORG_ID)).every(row=>row.version_id===result.versionId));
  await expense(f,"5"); // Replaying after a change must not recalculate.
  assert.deepEqual(await recordStatementVersion(staff,request),result);
  assert.deepEqual(await offsetHistory(id),history);
  assert.equal((await stored(id)).closing,"200");
  await flag("owner_net_ledger",false);
  assert.equal((await readOffsets(id,staff.userId,ORG_ID)).length,3);
  const next=await issue(f,nextMonth,true);
  assert.deepEqual(await stored(next),{opening:"300",rent:"0",other:"0",fee:"0",expenses:"0",payouts:"0",closing:"300"});
  assert.equal((await offsetHistory(next)).length,1); // No old expense carried or settled again.
  await db.query("UPDATE owner_statements SET status='void' WHERE org_id=$1 AND id=$2",[ORG_ID,id]);
  assert.deepEqual(await readOffsets(id,staff.userId,ORG_ID),[]);
  assert.deepEqual(await offsetHistory(id),history);
});

test("CALC-S1: staff can read the current assessment, never an owner, anonymous or foreign session",async()=>{
  await flag("billing_previews",false);
  await flag("owner_net_ledger",false);
  const f=await fixture();
  const principal=randomUUID();
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')",
    [principal,principal+"@example.invalid"]);
  await db.query("UPDATE contacts SET user_id=$1 WHERE id=$2 AND org_id=$3",[principal,f.owner,ORG_ID]);
  await db.query("UPDATE property_owners SET effective_from='2020-01-01' WHERE property_id=$1 AND org_id=$2",[f.property,ORG_ID]);
  await fee(f);
  const direct=await payment(f,"800");
  await db.query(`INSERT INTO app.b010_payment_confirmations(org_id,payment_id,actor_user_id,confirmed_via,source,from_status,to_status)
    VALUES($1,$2,$3,'owner_direct','fixture','submitted','confirmed')`,[ORG_ID,direct,USERS.admin]);
  await expense(f,"75");
  const id=await issue(f,month,false);
  for (const user of [USERS.admin,USERS.accountant,USERS.manager]) {
    const rows=await readOffsets(id,user,ORG_ID);
    assert.deepEqual(rows.map(r=>[r.assessed_minor,r.applied_minor,r.open_minor]),[["80","0","80"],["75","0","75"]]);
  }
  for (const [user,org] of [[principal,ORG_ID],[USERS.maintenance,ORG_ID],[USERS.coastAdmin,ORG2_ID],
    [USERS.coastAdmin,ORG_ID],[USERS.admin,ORG2_ID]]) assert.deepEqual(await readOffsets(id,user,org),[]);
  const owner:Session={...staff,userId:principal,kind:"owner",role:null,sessionId:randomUUID()};
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')",
    [owner.sessionId,principal,randomUUID()]);
  const detail=await statementDetail(owner,id), pdf=await statementPdfSource(owner,id);
  assert.ok(detail && pdf);
  assert.deepEqual([detail.statement.fee,detail.statement.expenses,detail.statement.closing],["0","0","0"]);
  assert.deepEqual(detail.lines,[]);
  assert.deepEqual(pdf.lines,[]);
  await db.query("BEGIN READ ONLY");
  try {
    await db.query("SET LOCAL ROLE anon");
    await assert.rejects(db.query("SELECT * FROM app.current_owner_statement_offsets($1)",[id]),{code:"42501"});
  } finally { await db.query("ROLLBACK"); }

  const table="app.owner_statement_offsets";
  assert.equal((await db.query("SELECT relrowsecurity FROM pg_class WHERE oid=$1::regclass",[table])).rows[0].relrowsecurity,true);
  for (const role of ["anon","authenticated","service_role"]) {
    const acl=(await db.query(`SELECT has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS direct,
      has_any_column_privilege($1,$2,'SELECT,INSERT,UPDATE,REFERENCES') AS columns,
      has_function_privilege($1,'app.current_owner_statement_offsets(uuid)','EXECUTE') AS reader`,[role,table])).rows[0];
    assert.deepEqual(acl,{direct:false,columns:false,reader:role==="authenticated"});
  }
  for (const action of ["UPDATE app.owner_statement_offsets SET applied_minor=applied_minor",
    "DELETE FROM app.owner_statement_offsets"]) {
    await assert.rejects(db.query(action+" WHERE org_id=$1 AND statement_id=$2",[ORG_ID,id]),{code:"55000"});
  }
  await assert.rejects(db.query("TRUNCATE app.owner_statement_offsets"),{code:"55000"});
});

test("CALC-S1: failed history insertion rolls back the entire original or correction",async()=>{
  await flag("billing_previews",false);
  await flag("owner_net_ledger",true);
  const f=await fixture();
  await expense(f,"75");
  const rejectWrites="ALTER TABLE app.owner_statement_offsets ADD CONSTRAINT fixture_reject CHECK (false) NOT VALID";
  const restore="ALTER TABLE app.owner_statement_offsets DROP CONSTRAINT fixture_reject";
  await db.query(rejectWrites);
  try {
    await assert.rejects(issue(f,month,false));
    assert.equal((await db.query("SELECT id FROM owner_statements WHERE org_id=$1 AND owner_contact_id=$2",[ORG_ID,f.owner])).rowCount,0);
  } finally { await db.query(restore); }
  const id=await issue(f,month,false), original=await offsetHistory(id);
  const request={statementId:id,requestId:randomUUID(),reason:"Rollback fixture"};
  await db.query(rejectWrites);
  try {
    assert.equal((await recordStatementVersion(staff,request)).state,"unavailable");
    assert.equal((await db.query("SELECT id FROM app.b014_statement_versions WHERE org_id=$1 AND statement_id=$2",[ORG_ID,id])).rowCount,0);
    assert.deepEqual(await offsetHistory(id),original);
  } finally { await db.query(restore); }
  assert.equal((await recordStatementVersion(staff,request)).state,"recorded");
});

// CALC-S3 / RD-02 (c): no receipt or payer test. Use the same owner-paid
// fixtures as CALC-1 and vary category, date, eligibility and signed run.
async function advance(f: Fixture, amount: string, category: string, day: string, options: {
  status?: string; billTo?: string; run?: string; description?: string;
} = {}) {
  const result = await db.query<{id:string}>(`INSERT INTO expenses
    (org_id,property_id,category,currency,amount_minor,incurred_on,paid_by,bill_to,status,utility_run_id,description)
    VALUES ($1,$2,$3,'USD',$4,$5,'owner',$6,$7,$8,$9) RETURNING id`,
    [f.orgId,f.property,category,amount,`${month}-${day}`,options.billTo ?? "owner",options.status ?? "approved",
      options.run ?? null,options.description ?? category]);
  return result.rows[0].id;
}

for (const previews of [true,false]) {
  test(`MGT-60-AC2/AC3, MGT-62: pool U across properties, exclude O and direct, pay utility before older repair (preview ${previews})`, async () => {
    await flag("billing_previews",previews);
    await flag("owner_net_ledger",true);
    const f = await fixture(), second = await fixture();
    await db.query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,is_primary)
      VALUES($1,$2,$3,'2094-12-01',false),($1,$4,$3,'2094-12-01',false)`,[ORG_ID,f.property,f.owner,second.property]);
    await fee(f);
    await allocate(f,await invoiceFor(f,"470","100","70"),"470","2095-01-10");
    const direct = await allocate(second,await invoiceFor(second,"370","50","20"),"370","2095-01-11");
    await db.query(`INSERT INTO app.b010_payment_confirmations(org_id,payment_id,actor_user_id,confirmed_via,source,from_status,to_status)
      VALUES($1,$2,$3,'owner_direct','fixture','submitted','confirmed')`,[ORG_ID,direct,USERS.admin]);
    await payment(f,"900",true,"800");
    const repair = await advance(f,"120","repair","01");
    const utility = await advance(second,"250","utility","20",{status:"posted"});
    await advance(f,"500","utility","02",{status:"draft"});
    await advance(f,"500","utility","02",{status:"void"});
    await advance(f,"500","utility","02",{billTo:"manager"});

    const calc = await calculateStatement(db,ORG_ID,f.owner,month);
    assert.equal(calc.propertyAmounts.length,2);
    assert.deepEqual([calc.rent,calc.directRent,calc.companyUtility,calc.companyOther,calc.other].map(String),
      ["300","300","100","70","170"]);
    assert.deepEqual(calc.expenses.map(e=>[e.id,String(e.fromUtility),String(e.fromRent),String(e.open)]),
      [[utility,"100","150","0"],[repair,"0","90","30"]]);
    const preview = await statementPreview(manager,f.owner,month);
    assert.equal(preview?.fingerprint,previews ? calc.fingerprint : undefined);
    const id = await issue(f,month,previews);
    const original = await stored(id);
    assert.deepEqual(original,{opening:"0",rent:"300",other:"170",fee:"60",expenses:"340",payouts:"0",closing:"70"});
    const detail = await statementDetail(staff,id), pdf = await statementPdfSource(staff,id);
    assert.ok(detail && pdf);
    for (const row of [detail.statement,pdf.statement]) {
      assert.deepEqual([row.calculationPolicy,row.other,row.directRent,row.expenses,row.closing],["calc-s3-v1","170","300","340","70"]);
    }
    assert.deepEqual(detail.lines.filter(l=>l.line_type==="other_income").map(l=>l.amount).sort(),["100","70"]);
    assert.deepEqual(pdf.lines.filter(l=>l.lineType==="expense").map(l=>l.amount).sort(),["250","90"]);
    const request = {statementId:id,requestId:randomUUID(),reason:"Verify utility offsets"};
    const v2 = await recordStatementVersion(staff,request);
    assert.ok(v2.state==="recorded");
    const snapshot = (await ownerNetLedgerView(staff,id))?.latest?.snapshot;
    assert.ok(snapshot);
    assert.deepEqual([snapshot.calculation_policy,snapshot.other_income_minor,snapshot.management_fee_minor,
      snapshot.expenses_minor,snapshot.closing_minor],["calc-s3-v1","170","60","340","70"]);
    assert.doesNotMatch(JSON.stringify(snapshot),/fromUtility|fromRent|open_minor|expense_id/);
    const current = await readOffsets(id,staff.userId,ORG_ID);
    assert.deepEqual(Object.fromEntries(current.map(r=>[r.expense_id ?? "fee",[r.applied_minor,r.open_minor]])),
      {fee:["60","0"],[utility]:["250","0"],[repair]:["90","30"]});
    assert.ok(current.every(r=>r.version_id===v2.versionId));
    assert.deepEqual(await recordStatementVersion(staff,request),v2);
    assert.equal((await offsetHistory(id)).length,6);
    assert.deepEqual(await stored(id),original);
    await flag("owner_net_ledger",false);
    assert.equal((await calculateStatement(db,ORG_ID,f.owner,nextMonth)).opening,"70");
  });
}

test("MGT-27 / RD-02: changing category invalidates pending issue and correction previews, never the frozen issue", async () => {
  await flag("billing_previews",true);
  await flag("owner_net_ledger",true);
  const f = await fixture();
  await payment(f,"500",false,"500");
  const bill = await advance(f,"500","utility","10");
  const first = await statementPreview(staff,f.owner,month);
  assert.ok(first);
  assert.deepEqual([first.closing,String(first.expenses[0].open)],["0","0"]);
  const category = (value:string) => db.query("UPDATE expenses SET category=$3 WHERE org_id=$1 AND id=$2",[ORG_ID,bill,value]);
  await category("repair");
  await assert.rejects(generateStatement(staff,{ownerContactId:f.owner,month,previewFingerprint:first.fingerprint}),
    (e:unknown)=>e instanceof FlowError && e.key==="errors.statementPreviewChanged");
  assert.equal((await db.query("SELECT id FROM owner_statements WHERE org_id=$1 AND owner_contact_id=$2",[ORG_ID,f.owner])).rowCount,0);
  const id = await issue(f,month,true);
  const original = await stored(id), offsets = await offsetHistory(id);
  assert.deepEqual([original.other,original.expenses,original.closing],["500","0","500"]);
  const pending = await statementPreview(staff,f.owner,month);
  assert.ok(pending);
  await category("utility");
  const fresh = await statementPreview(staff,f.owner,month);
  assert.ok(fresh);
  assert.notEqual(fresh.fingerprint,pending.fingerprint);
  assert.deepEqual([fresh.closing,String(fresh.expenses[0].open)],["0","0"]);
  const request = {statementId:id,requestId:randomUUID(),reason:"Recategorized utility"};
  const stale = await recordStatementVersion(staff,{...request,previewFingerprint:pending.fingerprint});
  assert.equal(stale.state,"preview_changed");
  assert.equal((await ownerNetLedgerView(staff,id))?.versions.length,0);
  assert.deepEqual(await offsetHistory(id),offsets);
  const v2 = await recordStatementVersion(staff,{...request,previewFingerprint:fresh.fingerprint});
  assert.ok(v2.state==="recorded");
  assert.deepEqual(await stored(id),original);
  // Spec-Change: screens.md R1-STMT-ONE, current version totals AND detail.
  assert.equal(original.closing,"500");
  assert.equal((await statementPdfSource(staff,id))?.statement.closing,"0");
  assert.equal((await ownerNetLedgerView(staff,id))?.latest?.snapshot.closing_minor,"0");
  assert.equal((await calculateStatement(db,ORG_ID,f.owner,nextMonth)).opening,"0");
  assert.deepEqual((await readOffsets(id,staff.userId,ORG_ID)).map(r=>[r.expense_id,r.open_minor]),[[bill,"0"]]);
});

test("MGT-60-AC2: reclassifying an invoice utility to an add-on keeps gross but invalidates preview", async () => {
  await flag("billing_previews",true);
  const f = await fixture(), invoice = await invoiceFor(f,"500","500");
  await allocate(f,invoice,"500","2095-01-11");
  const before = await statementPreview(staff,f.owner,month);
  assert.ok(before);
  await db.query("UPDATE invoice_lines SET charge_type='add_on' WHERE org_id=$1 AND invoice_id=$2 AND line_no=2",[ORG_ID,invoice]);
  const after = await statementPreview(staff,f.owner,month);
  assert.ok(after);
  assert.equal(before.closing,after.closing);
  assert.equal(before.other,after.other);
  assert.deepEqual([before.companyUtility,before.companyOther,after.companyUtility,after.companyOther].map(String),["500","0","0","500"]);
  assert.notEqual(before.fingerprint,after.fingerprint);
  await assert.rejects(generateStatement(staff,{ownerContactId:f.owner,month,previewFingerprint:before.fingerprint}),
    (e:unknown)=>e instanceof FlowError && e.key==="errors.statementPreviewChanged");
});

test("MGT-62-AC3 / RD-02 (d): signed run credit is applied before U and never creates rent capacity", async () => {
  await flag("billing_previews",true);
  const f = await fixture();
  await payment(f,"500",false,"500");
  const meter = (await db.query(`INSERT INTO meters(org_id,property_id,unit_id,utility,rate_minor_per_unit)
    VALUES($1,$2,$3,'electricity',100) RETURNING id`,[f.orgId,f.property,f.unit])).rows[0].id;
  const run = (await db.query(`INSERT INTO utility_allocation_runs
    (org_id,meter_id,unit_id,period_start,period_end,split_method,rate_source,currency,total_usage,rate_minor_per_unit,total_amount_minor,status,approved_by)
    VALUES($1,$2,$3,'2095-01-01','2095-01-31','none','fixed_rate','USD',5,100,500,'posted',$4) RETURNING id`,
    [f.orgId,meter,f.unit,f.actor])).rows[0].id;
  const bill = await advance(f,"650","utility","02",{run,status:"posted",description:"公共用電"});
  const gap = await advance(f,"-200","utility","03",{run,status:"posted",description:"電費（帳單差額）"});
  const otherBill = await advance(f,"70","utility","04");
  const repair = await advance(f,"25","repair","01");
  const preview = await statementPreview(staff,f.owner,month);
  assert.ok(preview);
  assert.deepEqual(preview.expenses.map(e=>[e.id,String(e.fromUtility),String(e.applied),String(e.open)]),[
    [bill,"450","650","0"],[gap,"0","-200","0"],[otherBill,"50","50","20"],[repair,"0","0","25"],
  ]);
  const id = await issue(f,month,true);
  const original = await stored(id);
  assert.deepEqual([original.other,original.expenses,original.closing],["500","500","0"]);
  const rows = await readOffsets(id,staff.userId,ORG_ID);
  assert.deepEqual(Object.fromEntries(rows.map(r=>[r.expense_id,[r.assessed_minor,r.applied_minor,r.open_minor]])),
    {[bill]:["650","650","0"],[gap]:["-200","-200","0"],[otherBill]:["70","50","20"],[repair]:["25","0","25"]});
});
