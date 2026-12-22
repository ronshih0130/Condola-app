import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StatementIssues } from "../components/v3/m/statement-issues";
import { can } from "./perms";
import { closeStatus, monthCloseReadiness } from "./b3-month-close";
import { closeMonth, confirmPayment, generateStatement, reversePayment } from "./domain";
import { approveExpense, createExpense, updateExpense, voidExpense } from "./expenses";
import { ownerNetLedgerView, recordReportDelivery, recordStatementVersion } from "./owner-net-ledger";
import { recordOwnerTransfer, reverseOwnerTransfer } from "./owner-transfers";
import { statementRoster } from "./queries";
import { statementPreview } from "./statement-preview";
import { calculateStatement } from "./statement-calculation";
import { buildStatementDetail } from "./statement-version-detail";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// MGT-182-AC6/7/8/9. No management agreement in any fixture. Each case
// gets its own synthetic company, using the real staff sessions and writes.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
});
test.after(async () => { await db?.end(); await clone?.cleanup(); });

const month = "2025-04";
async function insert(sql: string, args: unknown[]) {
  return (await db.query<{ id: string }>(sql + " RETURNING id", args)).rows[0].id;
}
async function flag(org: string, key: string, on: boolean) {
  await db.query(`INSERT INTO platform_settings(key,value)
    VALUES ($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)))
    ON CONFLICT(key) DO UPDATE SET value=jsonb_build_object('enabled',true,'allowed_org_ids',
      coalesce(platform_settings.value->'allowed_org_ids','[]'::jsonb) || jsonb_build_array($2::text))`, [key, org]);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object($2::text,$3::boolean)
    WHERE id=$1`, [org, key, on]);
}
// Spec-Change: docs/design/r1-close.md (MGT-182a explicit reporting start).
async function fixture(from = "2024-01-01", blocking = true, start: unknown = "2024-01") {
  const org = await insert(`INSERT INTO organizations(name,country_code,default_currency,timezone,feature_flags,settings)
    VALUES ('Synthetic','TW','TWD','Asia/Taipei','{"brand_v2":true,"brand_v3":true}',$1::jsonb)`, [JSON.stringify({ reporting_start_month:start })]);
  const userId = randomUUID(), sessionId = randomUUID();
  await db.query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,role,aud)
    VALUES ($1,$2,'{}',now(),'authenticated','authenticated')`, [userId, userId + "@example.invalid"]);
  await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES ($1,$2,'admin','active')", [org,userId]);
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 day')",
    [sessionId, userId, randomUUID()]);
  const s: Session = { userId, sessionId, orgId: org, liveOrgId: org, environment: "live", kind: "staff",
    role: "admin", locale: "zh-TW", calendar: "gregorian", name: "Synthetic", email: "", leaseId: null };
  await flag(org, "owner_net_ledger", true);
  await flag(org, "monthly_report_delivery", false);
  if (blocking) await flag(org, "statement_money_check", true);
  const owner = await insert("INSERT INTO contacts(org_id,is_owner,display_name) VALUES ($1,true,'Synthetic')", [org]);
  const property = await insert(`INSERT INTO properties(org_id,name,country_code,currency,timezone)
    VALUES ($1,'Synthetic','TW','TWD','Asia/Taipei')`, [org]);
  await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES ($1,$2,$3,$4)",
    [org,property,owner,from]);
  return { s, org, property, owner };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function submit(f: Fixture, date: string, amount = 4000) {
  const { org, property, s } = f;
  const unit = await insert("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES ($1,$2,$3,'whole_unit')",
    [org,property,randomUUID()]);
  const lease = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES ($1,$2,$3,$3,'active','imported','2024-01-01','2026-01-01','TWD',10000)`, [org,property,unit]);
  const invoice = await insert(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status)
    VALUES ($1,$2,$3,$4,'TWD',$5::date,date_trunc('month',$5::date)::date,'open')`, [org,property,lease,randomUUID(),date]);
  await db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor)
    VALUES ($1,$2,1,'rent','Synthetic',1,$3::bigint,$3::bigint)`, [org,invoice,Math.max(10000,amount)]);
  return insert(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source,submitted_by)
    VALUES ($1,$2,$3,'TWD',$6,$4,'bank_transfer','submitted','manager_entry',$5)`, [org,property,lease,date,s.userId,amount]);
}
async function pay(f: Fixture, date: string) {
  const id = await submit(f, date);
  assert.equal((await confirmPayment(f.s, id)).status, "confirmed");
  return id;
}
async function issue(f: Fixture, period = month) {
  const preview = await statementPreview(f.s, f.owner, period);
  return (await generateStatement(f.s, { ownerContactId: f.owner, month: period, previewFingerprint: preview?.fingerprint })).statementId;
}
async function correct(f: Fixture, id: string) {
  assert.equal((await ownerNetLedgerView(f.s,id))?.canRecord, true);
  const version = await recordStatementVersion(f.s, { statementId: id, requestId: randomUUID(), reason: "Synthetic correction" });
  assert.equal(version.state, "recorded");
  return version.versionId;
}
async function ready(f: Fixture) {
  const checks = await monthCloseReadiness(f.s,month);
  assert.ok(checks);
  return checks;
}
async function blocked(f: Fixture, kind: string, period = month) {
  const checks = await ready(f);
  assert.equal(closeStatus(checks).passed.statements, false);
  const expected = checks.reportIssues?.find(i => i.owner === f.owner && i.kind === kind && i.blocking);
  assert.ok(expected?.action);
  assert.equal(expected.month,period);
  const listed = (await statementRoster(f.s,month,true)).find(r => r.owner_id === f.owner);
  assert.deepEqual(listed?.reportIssues?.find(i => i.kind === kind), expected);
  await assert.rejects(closeMonth(f.s,month,"stale"), { key: "errors.monthClosePending" });
  assert.equal((await db.query("SELECT 1 FROM month_closes WHERE org_id=$1 AND period_month=$2", [f.org,month+"-01"])).rowCount,0);
}
async function finish(f: Fixture) {
  assert.equal(closeStatus(await ready(f)).enabled, true);
  assert.equal(await closeMonth(f.s, month, "Synthetic"), true);
}
function expense(f: Fixture, incurredOn = "2025-04-18") {
  return { propertyId: f.property, category: "repair", amountCents: 1200, incurredOn, description: "Synthetic" };
}

test("MGT-182-AC6 pre-start payment and empty intervening month do not block", async () => {
  const f = await fixture("2024-01-01",true,"2025-02");
  await pay(f, "2025-01-02");
  assert.deepEqual((await ready(f)).reportIssues?.map(i => [i.month,i.kind,i.blocking]),[["2025-01","gap",false]]);
  assert.equal(closeStatus(await ready(f)).enabled, true);
  await issue(f, "2025-02");
  await issue(f);
  await finish(f);
});

test("MGT-182-AC6 earliest skipped receipt, then expense, then stale opening after backfill", async () => {
  const f = await fixture();
  await flag(f.org, "billing_previews", true);
  await issue(f, "2025-01");
  await pay(f, "2025-02-28");
  await createExpense(f.s, expense(f, "2025-03-01"));
  const later = await issue(f);
  await blocked(f, "gap", "2025-02");
  await issue(f, "2025-02");
  await blocked(f, "gap", "2025-03");
  await issue(f, "2025-03");
  await blocked(f, "opening");
  await correct(f, later);
  await finish(f);
});

test("MGT-182-AC6 closed earlier month accepts missing report for a late confirmation", async () => {
  const f = await fixture();
  await issue(f, "2025-01");
  const id = await submit(f, "2025-02-10");
  assert.equal(await closeMonth(f.s, "2025-02", ""), true);
  await confirmPayment(f.s, id);
  await blocked(f, "gap", "2025-02");
  await issue(f,"2025-02");
  await finish(f);
});

test("MGT-182-AC6 transfer without rent or expenses is money", async () => {
  const f = await fixture();
  await flag(f.org, "owner_transfers", true);
  await issue(f,"2025-01");
  const transfer = await recordOwnerTransfer(f.s, { requestId: randomUUID(), propertyId: f.property,
    ownerId: f.owner, effectiveDate: "2025-03-10", amount: "1", reference: "Synthetic",
    expectedCurrency: "TWD", expectedMinorUnit: 2 }, f.s);
  assert.equal(transfer.state, "recorded");
  await blocked(f,"gap","2025-03");
  await issue(f,"2025-03");
  await finish(f);
});

test("MGT-182-AC9 late confirmation, replay, correction and subsequent reversal", async () => {
  const f = await fixture();
  const id = await issue(f);
  const payment = await submit(f, "2025-04-30");
  assert.equal(closeStatus(await ready(f)).enabled, true);
  await confirmPayment(f.s,payment);
  assert.equal(await issue(f), id);
  await blocked(f,"changed");
  await correct(f,id);
  assert.equal(closeStatus(await ready(f)).enabled, true);
  await reversePayment(f.s,payment,"Synthetic");
  await blocked(f,"changed");
  await correct(f,id);
  await finish(f);
});

test("MGT-182-AC9 an edited expense with no applied offset still changes the version", async () => {
  const f = await fixture();
  const { expenseId } = await createExpense(f.s,expense(f));
  const id = await issue(f);
  await updateExpense(f.s, expenseId, { ...expense(f), category: "utility" });
  await blocked(f,"changed");
  await correct(f,id);
  await finish(f);
});

test("MGT-182-AC9 approval, new posting and void of a correction-only expense", async () => {
  const f = await fixture();
  const id = await issue(f);
  const draft = await insert(`INSERT INTO expenses(org_id,property_id,category,currency,amount_minor,incurred_on,paid_by,bill_to,status)
    VALUES ($1,$2,'other','TWD',500,'2025-04-01','manager_firm','owner','draft')`, [f.org,f.property]);
  await approveExpense(f.s,draft);
  await blocked(f,"changed");
  await correct(f,id);
  const { expenseId } = await createExpense(f.s,expense(f));
  await blocked(f,"changed");
  await correct(f,id);
  await voidExpense(f.s,expenseId,"Synthetic");
  await blocked(f,"changed");
  await correct(f,id);
  await finish(f);
});

test("MGT-182-AC6 mid-month handover uses overlapping months, never pre-ownership months", async () => {
  const f = await fixture("2025-03-15");
  const prior = await insert("INSERT INTO contacts(org_id,is_owner,display_name) VALUES ($1,true,'Synthetic prior')", [f.org]);
  await db.query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,effective_to,is_primary)
    VALUES ($1,$2,$3,'2025-01-01','2025-03-15',false)`, [f.org,f.property,prior]);
  await issue({ ...f, owner: prior }, "2025-01");
  await pay(f,"2025-02-25");
  // Spec-Change: docs/design/r1-close.md — former owners and calculator-only money.
  const history = (await ready(f)).reportIssues!;
  assert.ok(history.some(i => i.owner === prior && i.kind === "gap" && i.month === "2025-02"));
  assert.ok(history.some(i => i.owner === f.owner && i.kind === "ownership" && !i.blocking));
  await issue({ ...f, owner: prior }, "2025-02");
  await pay(f,"2025-03-16");
  await blocked(f,"gap","2025-03");
  await issue(f,"2025-03");
  await issue({ ...f, owner: prior }, "2025-03");
  await finish(f);
});

test("MGT-182-AC7/8 draft or partial report cannot be replaced by generation", async () => {
  for (const status of ["draft","issued"]) {
    const f = await fixture();
    await issue(f,"2025-01");
    await pay(f,"2025-02-28");
    await db.query(`INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,issued_at,issued_by)
      VALUES ($1,$2,'TWD','2025-02-01','2025-02-15',$3,now(),$4)`, [f.org,f.owner,status,f.s.userId]);
    assert.equal((await ready(f)).reportIssues?.find(i => i.kind === "gap")?.action, null);
    await finish(f);
  }
});

test("MGT-182-AC7/8 mixed calculator currencies and archived preview exclusions only warn", async () => {
  for (const archived of [false,true]) {
    const f = await fixture();
    await issue(f,"2025-01");
    await pay(f,"2025-02-12");
    await issue(f);
    if (archived) await db.query("UPDATE contacts SET archived_at=now() WHERE id=$1", [f.owner]);
    else {
      const other = await insert(`INSERT INTO properties(org_id,name,country_code,currency,timezone)
        VALUES ($1,'Synthetic','US','USD','America/Los_Angeles')`, [f.org]);
      await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES ($1,$2,$3,'2025-06-01')",
        [f.org,other,f.owner]);
    }
    const issueRow = (await ready(f)).reportIssues?.find(i => i.kind === "gap");
    assert.equal(issueRow?.action, null);
    assert.equal(issueRow?.reason, archived ? "unavailable" : "currency");
    await finish(f);
  }
});

test("MGT-182-AC8/9 delivery is version-specific, ledger off never offers correction", async () => {
  const f = await fixture();
  const statementId = await issue(f);
  await pay(f,"2025-04-20");
  await flag(f.org,"owner_net_ledger",false);
  for (const delivery of [false,true]) {
    await flag(f.org,"monthly_report_delivery",delivery);
    assert.equal((await ready(f)).reportIssues?.find(i => i.kind === "changed")?.action, null);
    assert.equal(closeStatus(await ready(f)).enabled, true);
  }
  await flag(f.org,"owner_net_ledger",true);
  await blocked(f,"changed");
  const versionId = await correct(f,statementId);
  assert.equal((await ready(f)).statements, 1);
  assert.equal((await recordReportDelivery(f.s,{ statementId,versionId,requestId:randomUUID() })).state,"recorded");
  await finish(f);
});

test("MGT-182-AC8 read timeout blocks preview and server, then recovery succeeds", async () => {
  const f = await fixture();
  await issue(f);
  await db.query("BEGIN");
  try {
    await db.query("LOCK TABLE app.owner_statement_details IN ACCESS EXCLUSIVE MODE NOWAIT");
    assert.equal((await ready(f)).statements,"retry");
    await assert.rejects(closeMonth(f.s,month,"stale"), { key: "errors.monthCloseRetry" });
  } finally { await db.query("ROLLBACK"); }
  await finish(f);
});

test("MGT-182-AC8 anonymous and cross-company reads cannot expose private inputs", async () => {
  const f = await fixture(), other = await fixture();
  await issue(other);
  await pay(other,"2025-04-05");
  await blocked(other,"changed");
  await assert.rejects(statementRoster({ ...f.s, orgId: other.org, liveOrgId: other.org },month,true));
  await db.query("BEGIN");
  try {
    await db.query("SET LOCAL ROLE anon");
    await assert.rejects(db.query("SELECT detail FROM app.owner_statement_details LIMIT 1"), { code: "42501" });
  } finally { await db.query("ROLLBACK"); }
  assert.deepEqual((await ready(f)).reportIssues, []);
  await finish(f);
});

test("MGT-182-AC6/9 100 owners under both pages' 2s statement timeout, no truncation", async () => {
  const f = await fixture();
  await issue(f);
  await db.query(`WITH owners AS (
    INSERT INTO contacts(org_id,is_owner,display_name)
    SELECT $1,true,'Synthetic '||i FROM generate_series(1,99) i RETURNING id
  ) INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,is_primary)
    SELECT $1,$2,id,'2025-01-01',false FROM owners`, [f.org,f.property]);
  await db.query(`INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,issued_at,issued_by)
    SELECT $1,owner_contact_id,'TWD','2025-04-01','2025-04-30','issued',now(),$3
    FROM property_owners WHERE org_id=$1 AND owner_contact_id<>$2`, [f.org,f.owner,f.s.userId]);
  await createExpense(f.s,expense(f));
  assert.equal((await ready(f)).reportIssues?.length, 100);
  assert.equal((await statementRoster(f.s,month,true)).filter(r => r.reportIssues?.length).length,100);
});

test("MGT-182-AC6 repair intervening opening before closing a later month", async () => {
  const f = await fixture();
  await issue(f,"2025-01");
  await pay(f,"2025-02-07");
  const intervening = await issue(f,"2025-03"), later = await issue(f);
  await blocked(f,"gap","2025-02");
  await issue(f,"2025-02");
  await blocked(f,"opening","2025-03");
  await correct(f,intervening);
  await blocked(f,"opening");
  await correct(f,later);
  await finish(f);
});

test("MGT-182-AC9 same amount, different receipt on an archived owner's current version", async () => {
  const f = await fixture();
  const first = await pay(f,"2025-04-01");
  const statement = await issue(f);
  await reversePayment(f.s,first,"Synthetic");
  await pay(f,"2025-04-01");
  await db.query("UPDATE contacts SET archived_at=now() WHERE id=$1", [f.owner]);
  await blocked(f,"changed");
  await correct(f,statement);
  await finish(f);
});

test("MGT-182-AC9 legacy owner-direct collector remains a report input", async () => {
  const f = await fixture();
  const statement = await issue(f);
  const payment = await submit(f,"2025-04-20");
  await db.query(`INSERT INTO app.b010_lease_collectors(org_id,lease_id,collector,owner_contact_id)
    SELECT org_id,lease_id,'owner',$2 FROM payments WHERE id=$1`, [payment,f.owner]);
  await confirmPayment(f.s,payment);
  await blocked(f,"changed");
  await correct(f,statement);
  assert.equal((await ownerNetLedgerView(f.s,statement))?.latest?.snapshot.direct_rent_minor,"4000");
  await finish(f);
});

test("MGT-182-AC9 a legacy first version without private detail can be corrected after late confirmation", async () => {
  const f = await fixture();
  const statement = await insert(`INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,issued_at,issued_by)
    VALUES ($1,$2,'TWD','2025-04-01','2025-04-30','issued',now(),$3)`, [f.org,f.owner,f.s.userId]);
  await pay(f,"2025-04-15");
  await blocked(f,"changed");
  await correct(f,statement);
  await finish(f);
});

test("MGT-182-AC8 unsupported positive refund cannot strand a close behind a failing preview", async () => {
  const f = await fixture();
  await issue(f,"2025-01");
  const payment = await submit(f,"2025-02-03");
  await db.query(`UPDATE invoice_lines SET charge_type='deposit_refund' WHERE org_id=$1 AND invoice_id IN (
    SELECT i.id FROM invoices i JOIN payments p ON p.org_id=i.org_id AND p.lease_id=i.lease_id
     WHERE p.org_id=$1 AND p.id=$2)`, [f.org,payment]);
  await confirmPayment(f.s,payment);
  await assert.rejects(issue(f,"2025-02"));
  assert.equal((await ready(f)).reportIssues?.find(i => i.kind === "gap")?.action, null);
  await finish(f);
});

test("MGT-182-AC9 NT$10,000 reversed after close, one successor at a time until the chain ends", async () => {
  const f = await fixture();
  const payment = await submit(f, "2025-02-03", 1000000);
  await confirmPayment(f.s, payment);
  const feb = await issue(f, "2025-02");
  assert.equal(await closeMonth(f.s,"2025-02","Synthetic"),true);
  const mar = await issue(f,"2025-03"), apr = await issue(f);
  assert.equal((await statementRoster(f.s,month)).find(r => r.id === apr)?.opening, "1000000");
  await reversePayment(f.s,payment,"Synthetic");
  for (const [id,period,kind] of [[feb,"2025-02","changed"],[mar,"2025-03","opening"],[apr,month,"opening"]]) {
    await blocked(f,kind,period);
    const issues = (await ready(f)).reportIssues!;
    assert.deepEqual(issues.map(i => [i.name,i.id,i.action]), [["Synthetic",id,"correct"]]);
    await correct(f,id);
    assert.equal((await ownerNetLedgerView(f.s,id))?.latest?.snapshot.closing_minor,"0");
  }
  assert.deepEqual((await ready(f)).reportIssues,[]);
  await finish(f);
});

test("MGT-182-AC9 late NT$30,000 April payout and signed reversal on the corrected version", async () => {
  const f = await fixture();
  await flag(f.org,"owner_transfers",true);
  const id = await issue(f);
  const requestId = randomUUID();
  assert.equal((await recordOwnerTransfer(f.s,{ requestId, propertyId:f.property, ownerId:f.owner,
    effectiveDate:"2025-04-14", amount:"30000", reference:"Synthetic", expectedCurrency:"TWD", expectedMinorUnit:2 },f.s)).state,"recorded");
  const may = async () => (await monthCloseReadiness(f.s,"2025-05"))!.reportIssues!;
  assert.deepEqual((await may()).map(i => [i.id,i.month,i.kind]),[[id,month,"changed"]]);
  await assert.rejects(closeMonth(f.s,"2025-05","Synthetic"),{ key:"errors.monthClosePending" });
  await correct(f,id);
  assert.equal((await ownerNetLedgerView(f.s,id))?.latest?.snapshot.closing_minor,"-3000000");
  assert.deepEqual(await may(),[]);
  assert.equal((await reverseOwnerTransfer(f.s,{ requestId:randomUUID(),originalId:requestId,
    reason:"Synthetic",effectiveDate:"2025-04-30" },f.s)).state,"reversed");
  assert.equal((await may())[0].id,id);
  await correct(f,id);
  assert.equal((await ownerNetLedgerView(f.s,id))?.latest?.snapshot.payouts_minor,"0");
  assert.deepEqual(await may(),[]);
});

test("MGT-182-AC6/8 draft gap warns without masking a later repairable NT$40 gap", async () => {
  const f = await fixture();
  await issue(f,"2025-01");
  await pay(f,"2025-02-10");
  await pay(f,"2025-03-10");
  await db.query(`INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status)
    VALUES ($1,$2,'TWD','2025-02-01','2025-02-28','draft')`, [f.org,f.owner]);
  const issues = (await ready(f)).reportIssues!;
  assert.deepEqual(issues.map(i => [i.month,i.action,i.blocking]),[["2025-02",null,false],["2025-03","generate",true]]);
  await assert.rejects(closeMonth(f.s,month,"Synthetic"),{ key:"errors.monthClosePending" });
  await issue(f,"2025-03");
  await finish(f);
});

test("MGT-182-AC6/8 historical gaps remain on an empty roster after exit or archival", async () => {
  for (const archived of [true,false]) {
    const f = await fixture();
    await issue(f,"2025-01");
    await pay(f,"2025-02-10");
    if (archived) await db.query("UPDATE contacts SET archived_at=now() WHERE id=$1",[f.owner]);
    else await db.query("UPDATE property_owners SET effective_to='2025-03-01' WHERE org_id=$1",[f.org]);
    const list = await statementRoster(f.s,month,true);
    assert.equal(list.length,0);
    assert.deepEqual(list.historical,(await ready(f)).reportIssues);
    assert.deepEqual(list.historical!.map(i => [i.owner,i.month,i.action]),[[f.owner,"2025-02",archived ? null : "generate"]]);
    if (!archived) {
      await assert.rejects(closeMonth(f.s,month,"Synthetic"),{ key:"errors.monthClosePending" });
      await issue(f,"2025-02");
    }
    await finish(f);
  }
});

test("MGT-182-AC6 future ownership and end on day one are calculator-only NT$40 warnings", async () => {
  for (const future of [true,false]) {
    const f = await fixture();
    await issue(f,"2025-01");
    await pay(f,"2025-03-10");
    await db.query(future ? "UPDATE property_owners SET effective_from='2025-04-01' WHERE org_id=$1"
      : "UPDATE property_owners SET effective_to='2025-03-01' WHERE org_id=$1",[f.org]);
    await flag(f.org,"billing_previews",true);
    assert.equal((await statementPreview(f.s,f.owner,"2025-03"))?.closing,"4000");
    const issues = (await ready(f)).reportIssues!;
    assert.deepEqual(issues.map(i => [i.month,i.kind,i.action]),[["2025-03","ownership",null]]);
    await finish(f);
  }
});

test("MGT-182-AC9 NT$40 other income reclassified, active fee changes, names and attachments ignored", async () => {
  const f = await fixture();
  const rule = await insert(`INSERT INTO fee_rules(org_id,name,purpose,kind,currency,fixed_amount_minor)
    VALUES ($1,'Synthetic','management_fee','fixed','TWD',500)`,[f.org]);
  await db.query(`INSERT INTO management_agreements(org_id,owner_contact_id,fee_rule_id,effective_from)
    VALUES ($1,$2,$3,'2025-04-01')`,[f.org,f.owner,rule]);
  const payment = await submit(f,"2025-04-02");
  const line = (await db.query(`SELECT l.id FROM invoice_lines l JOIN invoices i ON i.id=l.invoice_id
    JOIN payments p ON p.lease_id=i.lease_id WHERE p.id=$1`,[payment])).rows[0].id;
  await db.query("UPDATE invoice_lines SET charge_type='one_off' WHERE id=$1",[line]);
  await confirmPayment(f.s,payment);
  const { expenseId } = await createExpense(f.s,expense(f));
  const statement = await issue(f);
  assert.equal((await statementRoster(f.s,month))[0].other,"4000");
  await updateExpense(f.s,expenseId,{...expense(f),description:"Synthetic metadata",receiptName:"synthetic.jpg"});
  await db.query("UPDATE fee_rules SET name='Synthetic renamed' WHERE id=$1",[rule]);
  await db.query("UPDATE invoice_lines SET description='Synthetic renamed' WHERE id=$1",[line]);
  assert.deepEqual((await ready(f)).reportIssues,[]);
  await db.query("UPDATE invoice_lines SET charge_type='rent' WHERE id=$1",[line]);
  await blocked(f,"changed");
  await correct(f,statement);
  assert.equal((await ownerNetLedgerView(f.s,statement))?.latest?.snapshot.management_fee_minor,"500");
  await db.query("UPDATE fee_rules SET fixed_amount_minor=700 WHERE id=$1",[rule]);
  await blocked(f,"changed");
  await correct(f,statement);
  assert.equal((await ownerNetLedgerView(f.s,statement))?.latest?.snapshot.management_fee_minor,"700");
  await finish(f);
});

test("MGT-182-AC6/9 NT$40 gap and changed report remain visible across the two-level flag matrix", async () => {
  for (const mode of ["absent","global-off","not-listed","org-off","string-org","string-global","bad-list","on"]) {
    const f = await fixture("2024-01-01",false);
    await issue(f,"2025-01");
    await pay(f,"2025-02-01");
    await issue(f,"2025-03");
    await pay(f,"2025-03-10");
    const key = "statement_money_check";
    if (mode !== "absent") await flag(f.org,key,mode !== "org-off");
    if (mode === "absent") await db.query("DELETE FROM platform_settings WHERE key=$1",[key]);
    if (mode === "string-org") await db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"statement_money_check":"true"}' WHERE id=$1`,[f.org]);
    if (["global-off","string-global","not-listed","bad-list"].includes(mode)) {
      const value = { enabled: mode === "string-global" ? "true" : mode !== "global-off",
        allowed_org_ids: mode === "not-listed" ? [] : mode === "bad-list" ? [f.org,false] : [f.org] };
      await db.query("UPDATE platform_settings SET value=$1::jsonb WHERE key=$2",[JSON.stringify(value),key]);
    }
    const enabled = mode === "on";
    const checks = await ready(f);
    assert.deepEqual(checks.reportIssues?.map(i => [i.kind,i.month,i.blocking]),
      [["gap","2025-02",enabled],["changed","2025-03",enabled]],mode);
    const list = await statementRoster(f.s,month,true);
    assert.deepEqual(list[0].reportIssues,checks.reportIssues);
    assert.equal(closeStatus(checks).enabled,!enabled);
    if (enabled) await assert.rejects(closeMonth(f.s,month,"Synthetic"),{ key:"errors.monthClosePending" });
    else await finish(f);
    // Do not leave a malformed array in the shared synthetic switch.
    await db.query("DELETE FROM platform_settings WHERE key=$1",[key]);
  }
});

test("MGT-182-AC8 non-boolean ledger and delivery flags preserve the report and close", async () => {
  const f = await fixture("2024-01-01",false);
  await issue(f);
  await pay(f,"2025-04-01");
  for (const key of ["owner_net_ledger","monthly_report_delivery"]) {
    await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,'true'::text) WHERE id=$1",[f.org,key]);
    const checks = await ready(f);
    assert.equal(checks.statements,"off");
    assert.equal(checks.reportIssues?.[0].kind,"changed");
    assert.deepEqual((await statementRoster(f.s,month,true))[0].reportIssues,checks.reportIssues);
    await flag(f.org,key,true);
  }
  await flag(f.org,"monthly_report_delivery",false);
  await finish(f);
});

test("MGT-182-AC8 check timeout rolls back the private read only, preserving a usable list and retry", async () => {
  const f = await fixture();
  await pay(f,"2025-04-03");
  const id = await issue(f);
  await db.query("BEGIN");
  try {
    // The roster also uses the document gateway. Lock only a comparison source.
    await db.query("LOCK TABLE app.owner_statement_offsets IN ACCESS EXCLUSIVE MODE NOWAIT");
    const list = await statementRoster(f.s,month,true);
    assert.equal(list.checkFailed,true);
    assert.equal(list[0].id,id);
    assert.equal(list[0].closing,"4000");
  } finally { await db.query("ROLLBACK"); }
  const retry = await statementRoster(f.s,month,true);
  assert.ok(!retry.checkFailed);
  assert.equal(retry[0].closing,"4000");
  await finish(f);
});

test("MGT-182-AC9 no detail: original NT$12 expense attachment is harmless, late NT$30,000 payout is detected", async () => {
  const f = await fixture();
  await flag(f.org,"owner_transfers",true);
  const { expenseId } = await createExpense(f.s,expense(f));
  const id = await insert(`INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,issued_at,issued_by)
    VALUES ($1,$2,'TWD','2025-04-01','2025-04-30','issued',now(),$3)`,[f.org,f.owner,f.s.userId]);
  await updateExpense(f.s,expenseId,{...expense(f),description:"Synthetic rename",receiptName:"synthetic.pdf"});
  assert.deepEqual((await ready(f)).reportIssues,[]);
  assert.equal((await recordOwnerTransfer(f.s,{ requestId:randomUUID(),propertyId:f.property,ownerId:f.owner,
    effectiveDate:"2025-04-25",amount:"30000",reference:"Synthetic",expectedCurrency:"TWD",expectedMinorUnit:2 },f.s)).state,"recorded");
  await blocked(f,"changed");
  await correct(f,id);
  assert.equal((await ownerNetLedgerView(f.s,id))?.latest?.snapshot.payouts_minor,"3000000");
  await finish(f);
});

test("MGT-182-AC8/9 a manager sees the same NT$40 change without correction or generation instructions", async () => {
  const f = await fixture();
  await issue(f);
  await pay(f,"2025-04-18");
  const manager = randomUUID(), sessionId = randomUUID();
  await db.query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,role,aud)
    VALUES ($1,$2,'{}',now(),'authenticated','authenticated')`,[manager,manager+"@example.invalid"]);
  await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES ($1,$2,'manager','active')",[f.org,manager]);
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES ($1,$2,$3,now()+interval '1 day')",
    [sessionId,manager,randomUUID()]);
  const viewer: Session = { ...f.s,userId:manager,sessionId,role:"manager" };
  const list = await statementRoster(viewer,month,true);
  const issues = list[0].reportIssues!;
  assert.deepEqual(issues,(await ready(f)).reportIssues);
  const html = renderToStaticMarkup(createElement(StatementIssues,{ issues,month,locale:"en",canGenerate:can(viewer,"stmt.generate") }));
  assert.match(html,/Synthetic · 2025-04 · TWD/);
  assert.doesNotMatch(html,/href=|correct|generate/i);
  await assert.rejects(generateStatement(viewer,{ ownerContactId:f.owner,month }),{ key:"errors.forbidden" });
});

test("MGT-182-AC6/9 timed 100 owners × 24 issued months with version history and real monthly advances", async t => {
  const f = await fixture("2023-05-01");
  // All owners share one property. Build each month's canonical detail
  // through the writer, then copy those exact source facts to 99 co-owners.
  for (let i=0; i<24; i++) {
    const period = new Date(Date.UTC(2023,4+i,1)).toISOString().slice(0,7);
    await createExpense(f.s,expense(f,period+"-18"));
    await correct(f,await issue(f,period));
  }
  await db.query(`WITH owners AS (
    INSERT INTO contacts(org_id,is_owner,display_name)
    SELECT $1,true,'Synthetic '||i FROM generate_series(1,99) i RETURNING id
  ) INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,is_primary)
    SELECT $1,$2,id,'2023-05-01',false FROM owners`,[f.org,f.property]);
  await db.query("BEGIN");
  try {
    await db.query(`INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,issued_by,issued_at)
      SELECT s.org_id,h.owner_contact_id,s.currency,s.period_start,s.period_end,'issued',s.issued_by,now()
      FROM owner_statements s JOIN property_owners h ON h.org_id=s.org_id
      WHERE s.org_id=$1 AND s.owner_contact_id=$2 AND h.owner_contact_id<>$2`,[f.org,f.owner]);
    await db.query(`INSERT INTO app.b014_statement_versions
      (org_id,statement_id,version_no,request_id,reason,actor_user_id,snapshot,closing_minor,fingerprint)
      SELECT s.org_id,s.id,2,gen_random_uuid(),'Synthetic',v.actor_user_id,
        jsonb_set(v.snapshot,'{statement_id}',to_jsonb(s.id)),v.closing_minor,v.fingerprint
      FROM owner_statements s JOIN owner_statements template ON template.org_id=s.org_id
        AND template.owner_contact_id=$2 AND template.period_start=s.period_start
      JOIN app.b014_statement_versions v ON v.org_id=template.org_id AND v.statement_id=template.id
      WHERE s.org_id=$1 AND s.owner_contact_id<>$2`,[f.org,f.owner]);
    await db.query(`INSERT INTO app.owner_statement_details(org_id,statement_id,version_id,detail)
      SELECT v.org_id,s.id,v.id,d.detail||jsonb_build_object('snapshot',v.snapshot,'owner_contact_id',s.owner_contact_id)
      FROM app.b014_statement_versions v JOIN owner_statements s ON s.org_id=v.org_id AND s.id=v.statement_id
      JOIN owner_statements template ON template.org_id=s.org_id AND template.owner_contact_id=$2
        AND template.period_start=s.period_start
      JOIN app.owner_statement_details d ON d.org_id=template.org_id AND d.statement_id=template.id AND d.version_id IS NOT NULL
      WHERE s.org_id=$1 AND s.owner_contact_id<>$2`,[f.org,f.owner]);
    await db.query("COMMIT");
  } catch (error) { await db.query("ROLLBACK"); throw error; }
  assert.equal((await db.query("SELECT 1 FROM app.owner_statement_details WHERE org_id=$1 AND version_id IS NOT NULL",[f.org])).rowCount,2400);
  assert.deepEqual((await ready(f)).reportIssues,[]);
  await pay(f,"2024-06-02");
  const start = performance.now(), checks = await ready(f), middle = performance.now();
  const list = await statementRoster(f.s,month,true), end = performance.now();
  t.diagnostic(`100 × 24, 2s SQL timeout, close ${Math.round(middle-start)}ms, list ${Math.round(end-middle)}ms`);
  assert.ok(!list.checkFailed);
  assert.equal(checks.reportIssues?.length,100);
  assert.equal(list.filter(r => r.reportIssues?.length === 1 && r.reportIssues[0].month === "2024-06"
    && r.reportIssues[0].kind === "changed" && r.reportIssues[0].blocking).length,100);
});

test("MGT-182-AC9 an equal-closing correction never invalidates its successor by version ID", async () => {
  const f = await fixture();
  await pay(f,"2025-03-09");
  const mar = await issue(f,"2025-03");
  await issue(f);
  await correct(f,mar);
  assert.equal((await statementRoster(f.s,month))[0].opening,"4000");
  assert.deepEqual((await ready(f)).reportIssues,[]);
  await finish(f);
});

test("MGT-182-AC9 a pre-boundary reversal changes the prior amount allocated to a later receipt", async () => {
  const f = await fixture("2024-01-01",true,"2025-03");
  const first = await submit(f,"2025-01-12");
  await db.query(`UPDATE invoice_lines SET amount_minor=4000,unit_amount_minor=4000
    WHERE invoice_id IN (SELECT i.id FROM invoices i JOIN payments p ON p.lease_id=i.lease_id WHERE p.id=$1)`,[first]);
  await db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor)
    SELECT i.org_id,i.id,2,'utility','Synthetic',1,4000,4000 FROM invoices i
    JOIN payments p ON p.lease_id=i.lease_id WHERE p.id=$1`,[first]);
  await confirmPayment(f.s,first);
  const later = await insert(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source,submitted_by)
    SELECT org_id,property_id,lease_id,currency,4000,'2025-03-12',method,'submitted',source,submitted_by FROM payments WHERE id=$1`,[first]);
  await confirmPayment(f.s,later);
  const mar = await issue(f,"2025-03");
  assert.equal((await statementRoster(f.s,"2025-03"))[0].other,"4000");
  // Spec-Change: docs/design/r1-close.md (MGT-182a, warnings before the first issue).
  assert.deepEqual((await ready(f)).reportIssues?.map(i => [i.month,i.kind,i.blocking]),[["2025-01","gap",false]]);
  await reversePayment(f.s,first,"Synthetic");
  await blocked(f,"changed","2025-03");
  await correct(f,mar);
  assert.equal((await ownerNetLedgerView(f.s,mar))?.latest?.snapshot.company_rent_minor,"4000");
  await finish(f);
});

test("MGT-182-AC8/9 historical opening warnings cannot mask a later correctable opening", async () => {
  const f = await fixture();
  // Jan's NT$40 is absent from February's partial and March's full opening.
  await pay(f,"2025-01-09");
  await issue(f,"2025-01");
  await db.query(`INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,issued_at,issued_by,
      opening_balance_minor,rent_received_minor,closing_balance_minor)
    VALUES ($1,$2,'TWD','2025-02-01','2025-02-15','issued',now(),$3,0,4000,4000),
           ($1,$2,'TWD','2025-03-01','2025-03-31','issued',now(),$3,0,0,0)`,[f.org,f.owner,f.s.userId]);
  const rows = (await ready(f)).reportIssues!;
  assert.deepEqual(rows.map(i => [i.month,i.kind,i.blocking]),[["2025-02","opening",false],["2025-03","opening",true]]);
  await correct(f,rows[1].id!);
  assert.equal((await statementRoster(f.s,"2025-03"))[0].opening,"4000");
  await finish(f);
});

test("MGT-182-AC9 legacy input arrays retain NT$12 utility eligibility but ignore old description and file fields", async () => {
  const f = await fixture();
  const { expenseId } = await createExpense(f.s,expense(f));
  const calc = await calculateStatement(db,f.org,f.owner,month);
  const id = randomUUID();
  const detail = buildStatementDetail(id,calc);
  const legacy = { ...detail, money_inputs:{ payments:{}, expenses:{
    [expenseId]:[f.property,"2025-04-18","1200","posted","repair","Synthetic",null,null,null],
  } } };
  await db.query("BEGIN");
  try {
    await db.query(`INSERT INTO owner_statements(id,org_id,owner_contact_id,currency,period_start,period_end,status,
      issued_at,issued_by,fee_rule_snapshot) VALUES ($1,$2,$3,'TWD','2025-04-01','2025-04-30','issued',now(),$4,$5)`,
      [id,f.org,f.owner,f.s.userId,JSON.stringify({ calculation_policy:calc.calculationPolicy })]);
    await db.query("INSERT INTO app.owner_statement_details(org_id,statement_id,detail) VALUES ($1,$2,$3)",
      [f.org,id,JSON.stringify(legacy)]);
    await db.query("COMMIT");
  } catch (error) { await db.query("ROLLBACK"); throw error; }
  await updateExpense(f.s,expenseId,{ ...expense(f),description:"Synthetic rename",receiptName:"synthetic.png" });
  assert.deepEqual((await ready(f)).reportIssues,[]);
  await updateExpense(f.s,expenseId,{ ...expense(f),category:"utility" });
  await blocked(f,"changed");
  await correct(f,id);
  await finish(f);
});

test("MGT-182-AC6/9 a trial closing cannot feed issue, correction or a later close", async () => {
  const f = await fixture("2024-01-01",true,"2025-03");
  await flag(f.org,"billing_previews",true);
  await pay(f,"2024-01-09");
  const trial = await issue(f,"2024-01");
  await pay(f,"2024-02-01");
  await pay(f,"2025-03-01");
  assert.deepEqual((await ready(f)).reportIssues?.map(i => [i.month,i.blocking]),
    [["2024-02",false],["2025-03",true]]);
  assert.equal((await statementPreview(f.s,f.owner,"2025-03"))?.opening,"0");
  const march = await issue(f,"2025-03");
  assert.equal((await statementRoster(f.s,"2025-03"))[0].opening,"0");
  await pay(f,"2024-01-15");
  await correct(f,trial);
  assert.equal((await ready(f)).reportIssues?.some(i => i.blocking),false);
  await pay(f,"2025-03-15");
  await blocked(f,"changed","2025-03");
  await correct(f,march);
  assert.equal((await ownerNetLedgerView(f.s,march))?.latest?.snapshot.opening_minor,"0");
  await issue(f);
  assert.equal((await statementRoster(f.s,month))[0].opening,"8000");
  await finish(f);
});

test("MGT-182-AC6/8 a start needs no previous issue and the close rechecks settings", async () => {
  const f = await fixture("2024-01-01",true,"2025-02");
  await pay(f,"2025-02-01");
  await blocked(f,"gap","2025-02");
  await issue(f,"2025-02");
  await pay(f,"2025-02-02");
  await flag(f.org,"monthly_report_delivery",true);
  for (const settings of [{},{ reporting_start_month:["2025-02"] },{ reporting_start_month:"0000-02" },
    { reporting_start_month:"2025-13" },{ reporting_start_month:"2099-01" }]) {
    await db.query("UPDATE organizations SET settings=$2::jsonb WHERE id=$1",[f.org,JSON.stringify(settings)]);
    const checks = await ready(f);
    assert.equal(closeStatus(checks).enabled,true);
    assert.deepEqual(checks.reportIssues?.map(i => [i.kind,i.blocking]),[["changed",false],["prepare",false]]);
    assert.equal((await statementRoster(f.s,month,true))[0].reportIssues?.[0].blocking,false);
  }
  await finish(f);
});
