import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { closeMonth, confirmPayment, generateStatement, reversePayment } from "./domain";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { ownerNetLedgerView, recordReportDelivery, recordStatementVersion } from "./owner-net-ledger";
import { recordReportReply, reportRepliesView } from "./owner-finance-replies";
import { statementDetail, statementRoster } from "./queries";
import { MockReportDeliveryAdapter } from "./report-delivery-adapter";
import { buildSnapshot } from "./owner-net-ledger-rules";
import { statementPreview } from "./statement-preview";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// MGT-27 / OWN-27-AC4, STMT-V1b-2. Imports exist on e86e9f88 so the first
// test reaches the delivery assertion even when JavaScript ignores argument 3.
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
  const owner = (await db.query<{id:string}>(`INSERT INTO contacts(org_id,is_owner,user_id,display_name) VALUES($1,true,$2,'V1b-2 owner') RETURNING id`,[ORG_ID,user])).rows[0].id;
  const tenant = (await db.query<{id:string}>(`INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,'V1b-2 payer') RETURNING id`,[ORG_ID])).rows[0].id;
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
    VALUES($1,$2,1,'rent','V1b-2 rent',1,$3::bigint,$3::bigint)`,[ORG_ID,invoice,amount]);
  const payment = (await db.query<{id:string}>(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by)
    VALUES($1,$2,$3,$4,'USD',$5::bigint,($6||'-10')::date,'bank_transfer','submitted','manager_entry',$7) RETURNING id`,
    [ORG_ID,f.property,f.lease,f.tenant,amount,month,USERS.admin])).rows[0].id;
  assert.equal((await confirmPayment(admin,payment)).status,"confirmed");
  return payment;
}

async function issue(f: Fixture, month: string) {
  const preview = await statementPreview(admin, f.owner, month);
  assert.ok(preview);
  const { statementId } = await generateStatement(admin, {
    ownerContactId: f.owner, month, previewFingerprint: preview.fingerprint,
  });
  return statementId;
}

function request(statementId: string, reason = "Correct the underlying figures") {
  return { statementId, requestId: randomUUID(), reason };
}

async function correction(statementId: string, expectedVersionId: string | null = null) {
  const result = await recordStatementVersion(admin, request(statementId), { expectedVersionId });
  assert.equal(result.state, "recorded");
  return result;
}

async function statementBase(id: string) {
  const { rows } = await db.query(`SELECT to_jsonb(s) AS statement,
    (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM public.owner_statement_lines l
      WHERE l.org_id=s.org_id AND l.statement_id=s.id) AS lines
    FROM public.owner_statements s WHERE s.org_id=$1 AND s.id=$2`, [ORG_ID, id]);
  return rows[0];
}

test("MGT-27 / OWN-27-AC4: redelivery records one accepted event for the returned correction version", async () => {
  const f = await fixture();
  const payment = await rent(f, nov, "16000");
  const id = await issue(f, nov);
  const base = await statementBase(id);
  const target = { statementId: id, versionId: null };
  assert.equal((await recordReportDelivery(admin, { ...target, requestId: randomUUID() })).state, "recorded");
  assert.equal((await recordReportReply(f.reader, {
    ...target, requestId: randomUUID(), kind: "confirm", body: null,
  })).state, "recorded");
  await reversePayment(admin, payment, "Reversed before redelivery");
  const input = request(id, "Remove reversed rent");
  const result = await recordStatementVersion(admin, input, { expectedVersionId: null });
  assert.equal(result.state, "recorded");
  const { rows: deliveries } = await db.query(`SELECT result FROM app.b014_report_delivery_events
    WHERE org_id=$1 AND statement_id=$2 AND version_id=$3`, [ORG_ID, id, result.versionId]);
  assert.deepEqual(deliveries, [{ result: "accepted" }], "V1B2_MISSING_CORRECTION_DELIVERY");
  assert.deepEqual(await recordStatementVersion(admin, input, { expectedVersionId: null }), result);
  const { rows: [stored] } = await db.query(`SELECT
    (SELECT count(*)::int FROM app.b014_report_delivery_events WHERE org_id=$1 AND statement_id=$2 AND version_id=$3 AND request_id=$4) AS paired,
    (SELECT count(*)::int FROM app.b014_statement_versions WHERE org_id=$1 AND statement_id=$2) AS versions,
    (SELECT count(*)::int FROM app.owner_statement_details WHERE org_id=$1 AND statement_id=$2 AND version_id=$3) AS details,
    (SELECT count(*)::int FROM app.owner_statement_offsets WHERE org_id=$1 AND statement_id=$2 AND version_id=$3 AND expense_id IS NULL) AS fee_offsets`,
    [ORG_ID, id, result.versionId, input.requestId]);
  assert.deepEqual(stored, { paired: 1, versions: 1, details: 1, fee_offsets: 1 });
  assert.deepEqual(await statementBase(id), base);
  const current = await statementDetail(admin, id);
  assert.deepEqual([current?.statement.versionId, current?.statement.closing, current?.lines], [result.versionId, "0", []]);
  const replies = await reportRepliesView(f.reader, id);
  assert.equal(replies?.confirmedCurrent, false);
  assert.deepEqual(replies?.replies.map(reply => [reply.version_id, reply.kind]), [[null, "confirm"]]);
  assert.equal((await statementRoster(admin, nov)).find(row => row.id === id)?.deliveryResult, "accepted");
});

test("MGT-27: concurrent duplicates replay, another request against the displayed base is stale, and each producer runs once", async () => {
  const id = await issue(await fixture(), nov);
  const input = request(id);
  const other = request(id, "Correction from another screen");
  const { rows: [{ feature_flags: originalFlags }] } = await db.query(
    "SELECT feature_flags FROM organizations WHERE id=$1", [ORG_ID]);
  for (const key of ["notification_events_v2", "handoff_notifications_v3", "notification_center_v2"]) await flag(key, true);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags || '{"brand_v2":true,"brand_v3":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  try {
    const [first, duplicate] = await Promise.all([
      recordStatementVersion(admin, input, { expectedVersionId: null }),
      recordStatementVersion(admin, input, { expectedVersionId: null }),
    ]);
    assert.equal(first.state, "recorded");
    assert.deepEqual(duplicate, first);
    assert.equal((await recordStatementVersion(admin, other, { expectedVersionId: null })).state, "preview_changed");
    assert.equal((await recordStatementVersion(admin, { ...input, reason: "A different reason" }, { expectedVersionId: null })).state, "unavailable");
    const { rows: [notices] } = await db.query(`SELECT
      (SELECT count(*)::int FROM app.b028_notification_events WHERE org_id=$1 AND source_row_id=$2) AS b028,
      (SELECT count(*)::int FROM app.b120_handoff_events WHERE org_id=$1 AND source_id=$2 AND source_table='b014_statement_versions') AS j7`,
      [ORG_ID, first.versionId]);
    assert.deepEqual(notices, { b028: 1, j7: 1 });
  } finally {
    for (const key of ["notification_events_v2", "handoff_notifications_v3", "notification_center_v2"]) await flag(key, false);
    await db.query("UPDATE organizations SET feature_flags=$2 WHERE id=$1", [ORG_ID, JSON.stringify(originalFlags)]);
  }
});

test("MGT-27: simultaneous corrections against the same displayed version admit only one", async () => {
  const id = await issue(await fixture(), nov);
  const calls = [request(id, "First correction"), request(id, "Second correction")];
  const results = await Promise.all(calls.map(input => recordStatementVersion(admin, input, { expectedVersionId: null })));
  assert.deepEqual(results.map(result => result.state).sort(), ["preview_changed", "recorded"]);
  const ledger = await ownerNetLedgerView(admin, id);
  assert.equal(ledger?.versions.length, 1);
  assert.equal(ledger?.deliveries?.length, 1);
  assert.equal(ledger?.deliveries?.[0].version_id, ledger?.latest?.id);
});

test("MGT-27: a delivery request collision rolls back the correction and a legacy append cannot replay as combined", async () => {
  const id = await issue(await fixture(), nov);
  const legacy = request(id);
  const append = await recordStatementVersion(admin, legacy);
  assert.equal(append.state, "recorded");
  assert.equal((await recordStatementVersion(admin, legacy, { expectedVersionId: null })).state, "unavailable");
  assert.equal((await recordReportDelivery(admin, { ...legacy, versionId: append.versionId })).state, "recorded");
  assert.equal((await recordStatementVersion(admin, legacy, { expectedVersionId: null })).state, "unavailable");
  const collision = request(id);
  assert.equal((await recordReportDelivery(admin, { ...collision, versionId: append.versionId })).state, "recorded");
  assert.equal((await recordStatementVersion(admin, collision, { expectedVersionId: append.versionId })).state, "unavailable");
  const { rows: [history] } = await db.query(`SELECT
    (SELECT count(*)::int FROM app.b014_statement_versions WHERE org_id=$1 AND statement_id=$2) AS versions,
    (SELECT count(*)::int FROM app.owner_statement_details WHERE org_id=$1 AND statement_id=$2 AND version_id IS NOT NULL) AS details,
    (SELECT count(*)::int FROM app.owner_statement_offsets WHERE org_id=$1 AND statement_id=$2 AND version_id IS NOT NULL) AS offsets,
    (SELECT count(*)::int FROM app.b014_report_delivery_events WHERE org_id=$1 AND statement_id=$2) AS deliveries`, [ORG_ID, id]);
  assert.deepEqual(history, { versions: 1, details: 1, offsets: 1, deliveries: 2 });
});

test("MGT-27: a recorded refusal is replayed without calling delivery, and stand-alone retry is version-specific", async t => {
  const id = await issue(await fixture(), nov);
  assert.equal((await recordReportDelivery(admin, { statementId: id, requestId: randomUUID(), versionId: null })).state, "recorded");
  const input = request(id);
  const deliver = t.mock.method(MockReportDeliveryAdapter.prototype, "deliver", async () => "failed" as const);
  const failed = await recordStatementVersion(admin, input, { expectedVersionId: null });
  assert.equal(failed.state, "recorded");
  assert.equal(failed.result, "failed");
  assert.deepEqual(await recordStatementVersion(admin, input, { expectedVersionId: null }), failed);
  assert.equal(deliver.mock.callCount(), 1);
  assert.equal((await statementRoster(admin, nov)).find(row => row.id === id)?.deliveryResult, "failed");
  deliver.mock.restore();
  assert.equal((await recordReportDelivery(admin, { statementId: id, versionId: failed.versionId, requestId: randomUUID() })).state, "recorded");
  const ledger = await ownerNetLedgerView(admin, id);
  assert.equal(ledger?.latest?.id, failed.versionId);
  assert.deepEqual(ledger?.deliveries?.map(row => [row.version_id, row.result]), [
    [failed.versionId, "accepted"], [failed.versionId, "failed"], [null, "accepted"],
  ]);
});

test("MGT-27 / B017: correction is denied by either flag, staff role, expired session, or organization scope", async () => {
  const f = await fixture();
  const id = await issue(f, nov);
  const input = request(id);
  for (const key of ["monthly_report_delivery", "owner_net_ledger"]) {
    await flag(key, false);
    try {
      assert.equal((await recordStatementVersion(admin, input, { expectedVersionId: null })).state, "unavailable");
    } finally { await flag(key, true); }
  }
  const expired = await session(USERS.admin, "admin");
  await db.query("UPDATE auth_sessions SET expires_at=now()-interval '1 second' WHERE id=$1", [expired.sessionId]);
  const coast = await session(USERS.coastAdmin, "admin", ORG2_ID);
  for (const key of ["monthly_report_delivery", "owner_net_ledger"]) {
    await db.query(`UPDATE platform_settings SET value=jsonb_set(value,'{allowed_org_ids}',jsonb_build_array($2::text,$3::text)) WHERE key=$1`,
      [key, ORG_ID, ORG2_ID]);
    await db.query(`UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object($1::text,true) WHERE id=$2`, [key, ORG2_ID]);
  }
  try {
    for (const actor of [f.reader, await session(USERS.manager, "manager"), expired, coast]) {
      assert.equal((await recordStatementVersion(actor, input, { expectedVersionId: null })).state, "unavailable");
    }
  } finally {
    for (const key of ["monthly_report_delivery", "owner_net_ledger"]) await flag(key, true);
  }
  assert.deepEqual((await ownerNetLedgerView(admin, id))?.versions, []);
  assert.deepEqual((await ownerNetLedgerView(admin, id))?.deliveries, []);
});

async function seedStatement(f: Fixture, month: string, amount: string, status = "issued", currency = "USD") {
  const { rows: [{ id }] } = await db.query<{ id: string }>(`INSERT INTO public.owner_statements
    (org_id,owner_contact_id,currency,period_start,period_end,status,opening_balance_minor,closing_balance_minor,issued_by,issued_at)
    VALUES($1,$2,$3,($4||'-01')::date,(($4||'-01')::date+interval '1 month - 1 day')::date,$5,$6::bigint,$6::bigint,$7,now())
    RETURNING id`, [ORG_ID, f.owner, currency, month, status, amount, admin.userId]);
  return id;
}

test("MGT-27 / D9: correct November, then December individually, with exact openings even when ledger is OFF", async () => {
  const f = await fixture(), november = "2096-11", december = "2096-12", january = "2097-01";
  const high = "9007199254740992";
  await seedStatement(f, "2096-09", high); // a gap
  await seedStatement(f, "2096-10", "600", "draft");
  await seedStatement(f, "2096-10", "700", "void");
  const twd = await seedStatement(f, december, "123", "issued", "TWD");
  const payment = await rent(f, november, "1");
  const novId = await issue(f, november);
  const decId = await issue(f, december);
  const janId = await issue(f, january);
  const opening = async (id: string) => (await statementDetail(admin, id))?.openingState;
  const monthRow = async (month: string, id: string) => (await statementRoster(admin, month)).find(row => row.id === id);
  const oldDecember = await statementBase(decId);
  assert.equal((await monthRow(december, decId))?.opening, "9007199254740993");
  // Equal-money version changes the fingerprint, but is clear for D9.
  const equal = await correction(novId);
  assert.equal(await opening(decId), "clear");
  await reversePayment(admin, payment, "Restate by one minor unit");
  await correction(novId, equal.versionId);
  assert.deepEqual([await opening(novId), await opening(decId), await opening(janId), await opening(twd)], ["clear", "changed", "clear", "clear"]);
  assert.deepEqual(await statementBase(decId), oldDecember);
  await flag("owner_net_ledger", false);
  try {
    assert.equal((await monthRow(december, decId))?.openingState, "changed");
    assert.equal((await monthRow(december, decId))?.deliveryResult, undefined);
    await flag("owner_net_ledger", true);
    await assert.rejects(closeMonth(admin, december, "Direct close submission"), { key: "errors.closeStatementOpeningChanged" });
    assert.equal((await db.query("SELECT 1 FROM month_closes WHERE org_id=$1 AND period_month=$2::date", [ORG_ID, december + "-01"])).rowCount, 0);
  } finally { await flag("owner_net_ledger", true); }
  await correction(decId);
  assert.deepEqual([await opening(decId), await opening(janId), (await monthRow(december, decId))?.opening], ["clear", "changed", high]);
  assert.deepEqual(await statementBase(decId), oldDecember);
  await closeMonth(admin, december, "Correction verified");
  assert.equal((await db.query("SELECT 1 FROM month_closes WHERE org_id=$1 AND period_month=$2::date", [ORG_ID, december + "-01"])).rowCount, 1);
});

test("MGT-27 / D9: with the ledger off, late November issue marks December changed and permits close", async () => {
  const f = await fixture(), november = "2098-11", december = "2098-12";
  await flag("owner_net_ledger", false);
  try {
    const decId = await issue(f, december);
    assert.equal((await statementDetail(admin, decId))?.openingState, "clear");
    await rent(f, november, "16000");
    const novId = await issue(f, november);
    const prior = await statementDetail(admin, novId);
    const next = await statementDetail(admin, decId);
    assert.ok(prior && next);
    assert.notEqual(prior.statement.closing, next.statement.opening);
    assert.equal(next.openingState, "changed");
    assert.equal((await statementRoster(admin, december)).find(row => row.id === decId)?.openingState, "changed");
    await closeMonth(admin, december, "Closing with informational opening notice");
    assert.equal((await db.query("SELECT 1 FROM month_closes WHERE org_id=$1 AND period_month=$2::date",
      [ORG_ID, december + "-01"])).rowCount, 1);
  } finally { await flag("owner_net_ledger", true); }
});

test("MGT-27 / D8–D9: one incomplete predecessor blocks only its successor, and can be repaired by ledger-only append", async () => {
  const f = await fixture(), november = "2097-11", december = "2097-12";
  const prior = await issue(f, november), next = await issue(f, december);
  const unrelated = await issue(await fixture(), december);
  const zero = BigInt(0);
  const snapshot = buildSnapshot({ opening: zero, companyRent: zero, directRent: zero, otherIncome: zero,
    managementFee: zero, expenses: zero, payouts: zero, prepayDraws: zero }, {
    currency: "USD", periodStart: november + "-01", periodEnd: november + "-30", statementId: prior,
    calculationFingerprint: "legacy-fixture", calculationPolicy: "calc-s3-v1",
  });
  await db.query("BEGIN");
  try {
    // Recreate a totals-only historical version in the disposable clone.
    await db.query("ALTER TABLE app.b014_statement_versions DISABLE TRIGGER statement_version_requires_detail");
    await db.query(`INSERT INTO app.b014_statement_versions
      (org_id,statement_id,version_no,request_id,reason,actor_user_id,snapshot,closing_minor,fingerprint)
      VALUES($1,$2,2,$3,'Legacy totals only',$4,$5,0,$6)`,
      [ORG_ID, prior, randomUUID(), admin.userId, JSON.stringify(snapshot), snapshot.fingerprint]);
    await db.query("ALTER TABLE app.b014_statement_versions ENABLE TRIGGER statement_version_requires_detail");
    await db.query("COMMIT");
  } catch (error) { await db.query("ROLLBACK"); throw error; }
  const roster = await statementRoster(admin, december);
  assert.equal(roster.find(row => row.id === next)?.openingState, "unavailable");
  assert.equal(roster.find(row => row.id === unrelated)?.openingState, "clear");
  await assert.rejects(closeMonth(admin, december, ""), { key: "errors.closeStatementOpeningUnavailable" });
  assert.equal((await recordStatementVersion(admin, request(prior), { expectedVersionId: null })).state, "unavailable");
  assert.equal((await recordStatementVersion(admin, request(prior))).state, "recorded");
  assert.equal((await statementDetail(admin, next))?.openingState, "clear");
});
