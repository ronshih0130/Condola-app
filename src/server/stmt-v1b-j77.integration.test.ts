import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { confirmPayment, generateStatement, reversePayment } from "./domain";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { ownerNetLedgerView, recordReportDelivery, recordStatementVersion } from "./owner-net-ledger";
import { recordReportReply, reportRepliesView } from "./owner-finance-replies";
import { loadOwnerReport } from "./owner-report-v3";
import { listStatements, statementDetail, statementPdfSource, statementRoster } from "./queries";
import { statementPdfForSession } from "./pdf-download";
import { statementPreview } from "./statement-preview";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// MGT-27 / OWN-02 / OWN-27-AC4, J7.7: deliberately base-loadable at 1931c28b.
// Only base public exports; run against an explicitly disposable database clone.
disposableDbUrl(process.env.DATABASE_URL,process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client, admin: Session;
const nov = "2095-11";

test.before(async()=>{
  clone = await cloneTestDatabase();
  db = new Client({connectionString:clone.url});
  await db.connect();
  admin = {userId:USERS.admin,sessionId:randomUUID(),orgId:ORG_ID,liveOrgId:ORG_ID,environment:"live",
    kind:"staff",role:"admin",email:"fixture@example.invalid",name:"Fixture",locale:"en",calendar:"gregorian",leaseId:null};
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')",
    [admin.sessionId,admin.userId,randomUUID()]);
  for (const key of ["notification_events_v2","notification_delivery_v2","notification_center_v2","payment_results_v2"]) await flag(key,false);
  await flag("billing_previews",true);
  await flag("monthly_report_delivery",true);
  await flag("owner_report_replies",true);
  await flag("owner_net_ledger",true);
});
test.after(async()=>{await db?.end();await clone?.cleanup();});

async function flag(key:string,on:boolean) {
  await db.query(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($3::text)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`,[key,on,ORG_ID]);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object($1::text,$2::boolean) WHERE id=$3`,[key,on,ORG_ID]);
}
async function session(userId: string, role: Session["role"], orgId = ORG_ID): Promise<Session> {
  const sessionId = randomUUID();
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')",
    [sessionId,userId,randomUUID()]);
  return { ...admin, sessionId, userId, role, kind: role ? "staff" : "owner", orgId, liveOrgId: orgId };
}
async function fixture() {
  const user = randomUUID();
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')",[user,user+"@example.invalid"]);
  const reader = await session(user,null);
  const owner = (await db.query<{id:string}>(`INSERT INTO contacts(org_id,is_owner,user_id,display_name) VALUES($1,true,$2,'J7.7 owner') RETURNING id`,[ORG_ID,user])).rows[0].id;
  const tenant = (await db.query<{id:string}>(`INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,'J7.7 payer') RETURNING id`,[ORG_ID])).rows[0].id;
  const property = (await db.query<{id:string}>(`INSERT INTO properties(org_id,name,country_code,currency,timezone)
    VALUES($1,$2,'US','USD','America/Los_Angeles') RETURNING id`,[ORG_ID,randomUUID()])).rows[0].id;
  await db.query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')`,[ORG_ID,property,owner]);
  const unit = (await db.query<{id:string}>(`INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'101') RETURNING id`,[ORG_ID,property])).rows[0].id;
  const lease = (await db.query<{id:string}>(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,start_date,currency,rent_amount_minor,due_day)
    VALUES($1,$2,$3,$3,'active','2094-01-01','USD',1000,1) RETURNING id`,[ORG_ID,property,unit])).rows[0].id;
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')",[ORG_ID,lease,tenant]);
  return {owner,tenant,property,lease,reader};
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

async function issue() {
  const f = await fixture();
  const payment = await rent(f, nov, "16000");
  const preview = await statementPreview(admin, f.owner, nov);
  assert.ok(preview);
  const { statementId } = await generateStatement(admin, { ownerContactId: f.owner, month: nov, previewFingerprint: preview.fingerprint });
  return { ...f, payment, statementId };
}

test("MGT-27 / OWN-02: J7.7 reversal followed by an admitted B014 correction", async () => {
  const { reader, payment, statementId: id } = await issue();
  const staff = await session(USERS.manager, "manager");
  const original = await statementDetail(staff, id);
  assert.equal(original?.statement.closing, "16000");
  assert.equal(original.lines.find(l => l.line_type === "rent")?.amount, "16000");
  const base = async () => (await db.query(`SELECT to_jsonb(s) AS statement, to_jsonb(l) AS line
    FROM owner_statements s JOIN owner_statement_lines l ON l.org_id=s.org_id AND l.statement_id=s.id
    WHERE s.org_id=$1 AND s.id=$2 ORDER BY l.id`, [ORG_ID, id])).rows;
  const before = await base();
  const target = { statementId: id, versionId: null };
  assert.equal((await recordReportDelivery(admin, { ...target, requestId: randomUUID() })).state, "recorded");
  assert.equal((await recordReportReply(reader, { ...target, requestId: randomUUID(), kind: "confirm", body: null })).state, "recorded");
  await reversePayment(admin, payment, "J7.7 corrected receipt");
  assert.deepEqual(await statementDetail(staff, id), original);
  const correction = await recordStatementVersion(admin, { statementId: id, requestId: randomUUID(), reason: "Remove reversed rent" });
  assert.equal(correction.state, "recorded");
  const ledger = await ownerNetLedgerView(staff, id);
  assert.equal(ledger?.latest?.snapshot.closing_minor, "0");

  const manager = await statementDetail(staff, id);
  const owner = await statementDetail(reader, id);
  const pdf = await statementPdfSource(staff, id);
  const ownerPdf = await statementPdfSource(reader, id);
  const report = (await loadOwnerReport(reader, nov)).reports.find(r => r.id === id);
  const rows = [manager?.statement, owner?.statement, pdf?.statement, ownerPdf?.statement, report?.row];
  assert.deepEqual(rows.map(r => [r?.rent, r?.closing]), rows.map(() => ["0", "0"]),
    "V1B-J77 current version lines render after correction");
  for (const lines of [manager?.lines, owner?.lines, pdf?.lines, ownerPdf?.lines, report?.lines]) assert.deepEqual(lines, []);
  for (const row of [...rows, (await listStatements(reader)).find(r => r.id === id),
    (await statementRoster(staff, nov)).find(r => r.id === id)]) {
    assert.equal(row?.versionId, correction.versionId);
    assert.equal(row?.versionNo, 2);
    assert.equal(row?.closing, "0");
  }
  assert.equal(report?.source, null);
  assert.deepEqual(report?.rentPayments, []);
  assert.equal((await reportRepliesView(reader, id))?.confirmedCurrent, false);
  assert.deepEqual(await base(), before);
  assert.equal(ledger?.original.snapshot?.closing_minor, "16000");
  assert.equal(ledger?.original.lines?.find(l => l.line_type === "rent")?.amount, "16000");
  for (const who of [reader, staff]) {
    assert.equal(await statementPdfForSession(who, id, "base"), null);
    const doc = await statementPdfForSession(who, id, correction.versionId);
    assert.equal(doc?.versionNo, 2);
    assert.equal(doc?.versionId, correction.versionId);
  }
});

test("MGT-25: uncorrected v1 is stable and scoped to this org and owner", async () => {
  const { reader, statementId: id } = await issue();
  const row = (await statementDetail(reader, id))?.statement;
  assert.equal(row?.closing, "16000");
  assert.equal(row.versionId, null);
  assert.equal(row.versionNo, 1);
  assert.equal((await statementPdfSource(reader, id))?.lines[0]?.amount, "16000");
  for (const who of [await session(USERS.coastAdmin, "admin", ORG2_ID), await session(USERS.owner2, null)]) {
    assert.equal(await statementDetail(who, id), null);
    assert.equal(await statementPdfSource(who, id), null);
    assert.equal(await ownerNetLedgerView(who, id), null);
  }
});

test("D8: unavailable current-version authority refuses every document surface", async () => {
  const { reader, statementId: id } = await issue();
  await flag("owner_net_ledger", false);
  try {
    await assert.rejects(statementDetail(admin, id), /Statement unavailable/);
    await assert.rejects(statementPdfSource(reader, id), /Statement unavailable/);
    await assert.rejects(loadOwnerReport(reader, nov), /Statement unavailable/);
    await assert.rejects(statementRoster(admin, nov), /Statement unavailable/);
    assert.equal(await ownerNetLedgerView(admin, id), null);
  } finally { await flag("owner_net_ledger", true); }
});
