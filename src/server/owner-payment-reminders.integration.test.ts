import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { decideOwnerPayment, ownerPendingPayments } from "./b062-owner-payments";
import { confirmPayment, recordPayment, rejectPayment } from "./domain";
import { prepareScreenshot, uploadScreenshot } from "./b086-screenshots";
import { changeTenantReport } from "./b117-report-change";
import { decisionSession, selectOwnerAccount, setOwnerPaymentFlags, syntheticOwner } from "./b062-owner-payments.test.fixture";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
let db: Client;
test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
});
test.after(async () => {
  try { await db?.end(); } finally { await clone?.cleanup(); }
});

test("OPR-AC1 two-stage owner reminder lifecycle", async t => {
  // Explicit missing-schema assertion makes the proof red on the base.
  assert.equal((await db.query("SELECT to_regclass('app.owner_payment_reminders') IS NOT NULL AS present")).rows[0].present, true,
    "OPR-AC1 two-stage owner reminder lifecycle");
  await setOwnerPaymentFlags(db, true);
  await setOwnerPaymentFlags(db, true, ["owner_payment_reminders", "brand_v2", "brand_v3"]);
  const owner = await syntheticOwner(db);
  const payer = await decisionSession(db, USERS.tenant, "tenant");
  const manager = await decisionSession(db, USERS.manager, "staff", "manager");
  const one = async (sql: string, args: unknown[]) => (await db.query<{ id: string }>(sql, args)).rows[0].id;
  const contact = await one("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant AND archived_at IS NULL LIMIT 1", [ORG_ID, payer.userId]);
  async function fixture(collects = true) {
    const property = await one("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic','TW','TWD','Asia/Taipei') RETURNING id", [ORG_ID]);
    await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary,effective_from) VALUES($1,$2,$3,10000,true,current_date-365)", [ORG_ID, property, owner.contact]);
    const unit = await one("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'Synthetic') RETURNING id", [ORG_ID, property]);
    const lease = await one("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported',current_date-60,current_date+365,'TWD',0) RETURNING id", [ORG_ID, property, unit]);
    await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, contact]);
    if (collects) await selectOwnerAccount(db, ORG_ID, property, lease, owner.contact);
    const bill = await one("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,'TWD',current_date,current_date,'open') RETURNING id", [ORG_ID, property, lease, randomUUID()]);
    await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic',1000000,1000000)", [ORG_ID, bill]);
    const report = async () => (await recordPayment(payer, { leaseId: lease, amountMajor: 100, paidOn: "2026-12-18", last5: "12345", reference: "" })).paymentId;
    return { property, lease, report };
  }
  const stages = async (payment: string) => (await db.query<{ id: string; stage: string; state: string; owner_contact_id: string; due_at: Date; reported_at: Date }>(
    "SELECT id,stage,state,owner_contact_id,due_at,reported_at FROM app.owner_payment_reminders WHERE payment_id=$1 ORDER BY due_at", [payment])).rows;
  const claim = async (id: string, org = ORG_ID) => (await db.query<{ claim_id: string }>("SELECT * FROM app.owner_payment_reminder_claim($1,$2)", [org, id])).rows;
  const authorized = async (id: string, payment: string, token: string) => (await db.query("SELECT app.owner_payment_reminder_authorized($1,$2,$3,$4) AS ok", [ORG_ID, id, payment, token])).rows[0].ok;

  await t.test("OPR-AC1/2 ordinary report, exact elapsed timing, one claim and no third stage", async () => {
    const f = await fixture(), payment = await f.report();
    const rows = await stages(payment);
    assert.deepEqual(rows.map(r => [r.stage, r.state, r.owner_contact_id]), [["reported", "pending", owner.contact], ["day3", "pending", owner.contact]]);
    assert.equal(rows[1].due_at.getTime() - rows[0].reported_at.getTime(), 72 * 3600 * 1000);
    assert.equal((await claim(rows[1].id)).length, 0);
    assert.equal((await claim(rows[0].id, ORG2_ID)).length, 0);
    const first = await claim(rows[0].id);
    assert.equal(first.length, 1);
    assert.equal((await claim(rows[0].id)).length, 0);
    assert.equal(await authorized(rows[0].id, payment, first[0].claim_id), true);
    await db.query("SELECT app.owner_payment_reminder_finish($1,$2,$3,'delivered')", [ORG_ID, rows[0].id, first[0].claim_id]);
    await db.query("UPDATE app.owner_payment_reminders SET reported_at=reported_at-interval '72 hours',due_at=due_at-interval '72 hours' WHERE payment_id=$1", [payment]);
    const second = await claim(rows[1].id);
    assert.equal(second.length, 1);
    await db.query("SELECT app.owner_payment_reminder_finish($1,$2,$3,'delivered')", [ORG_ID, rows[1].id, second[0].claim_id]);
    assert.deepEqual((await stages(payment)).map(r => r.state), ["completed", "completed"]);
    assert.equal((await claim(rows[1].id)).length, 0);
  });

  await t.test("OPR-AC1 screenshot replay shares the two-stage schedule", async () => {
    await setOwnerPaymentFlags(db, true, ["tenant_payment_screenshots"]);
    const f = await fixture();
    const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
    const prepared = await prepareScreenshot(payer, { requestId: randomUUID(), leaseId: f.lease, mime: "image/png", size: png.length });
    const intent = prepared.intentId as string;
    await uploadScreenshot(payer, intent, async () => png, { seal: async () => {} });
    const form = { leaseId: f.lease, screenshotIntentId: intent, amountMajor: 100, paidOn: "2026-12-18", last5: "12345", reference: "" };
    const original = await recordPayment(payer, form);
    const before = await stages(original.paymentId);
    assert.equal(before.length, 2);
    assert.equal((await recordPayment(payer, form)).paymentId, original.paymentId);
    assert.deepEqual(await stages(original.paymentId), before);
  });

  await t.test("OPR-AC4 proxy confirmation and rejection invalidate existing claims", async () => {
    for (const confirm of [true, false]) {
      const f = await fixture(), payment = await f.report();
      const [first] = await stages(payment);
      const token = (await claim(first.id))[0].claim_id;
      if (confirm) await confirmPayment(manager, payment, { proxyOwnerConfirmed: true, proxyOwnerContactId: owner.contact });
      else await rejectPayment(manager, payment, "Synthetic correction", { quiet: true, bell: true });
      assert.equal(await authorized(first.id, payment, token), false);
      assert.deepEqual((await stages(payment)).map(r => r.state), ["suppressed", "suppressed"]);
    }
  });

  await t.test("OPR-AC4 direct owner confirmation closes both stages", async () => {
    const payment = await (await fixture()).report();
    const view = await ownerPendingPayments(owner.session, payment);
    assert.equal(view.state, "ready");
    if (view.state !== "ready" || !view.rows[0]?.preview) throw Error("missing confirmation preview");
    assert.equal((await decideOwnerPayment(owner.session, "confirm", { paymentId: payment, version: view.rows[0].preview.version })).ok, true);
    assert.deepEqual((await stages(payment)).map(r => r.state), ["suppressed", "suppressed"]);
  });

  await t.test("OPR-AC2 exact boundary across DST and stale initial", async () => {
    const payment = await (await fixture()).report();
    await db.query("SET TIME ZONE 'America/Los_Angeles'");
    try {
      await db.query("UPDATE app.owner_payment_reminders SET reported_at='2026-03-07 12:00:00-08',due_at='2026-03-07 12:00:00-08'::timestamptz+CASE stage WHEN 'reported' THEN interval '0 hours' ELSE interval '72 hours' END WHERE payment_id=$1", [payment]);
      const result = (await db.query("SELECT due_at>reported_at+interval '71 hours 59 minutes 59 seconds' AS before, due_at=reported_at+interval '72 hours' AS exact, extract(epoch FROM due_at-reported_at)::int AS seconds FROM app.owner_payment_reminders WHERE payment_id=$1 AND stage='day3'", [payment])).rows[0];
      assert.deepEqual(result, { before: true, exact: true, seconds: 259200 });
      const [first, second] = await stages(payment);
      assert.equal((await claim(first.id)).length, 0);
      assert.equal((await stages(payment))[0].state, "suppressed");
      assert.equal((await claim(second.id)).length, 1);
    } finally {
      await db.query("RESET TIME ZONE");
    }
  });

  await t.test("OPR-AC2 day3 claim at 71:59:59 and exactly 72:00:00", async () => {
    const payment = await (await fixture()).report();
    const [, second] = await stages(payment);
    await db.query("BEGIN");
    try {
      // Freeze only the claim's clock in the disposable clone, preserving its
      // eligibility logic and rolling back the function change after the test.
      const { definition } = (await db.query<{ definition: string }>(
        "SELECT pg_get_functiondef('app.owner_payment_reminder_claim(uuid,uuid)'::regprocedure) AS definition")).rows[0];
      const frozen = definition.replaceAll("clock_timestamp()", "current_setting('test.owner_reminder_clock')::timestamptz");
      assert.notEqual(frozen, definition);
      await db.query(frozen);
      await db.query("SELECT set_config('test.owner_reminder_clock',(reported_at+interval '71 hours 59 minutes 59 seconds')::text,true) FROM app.owner_payment_reminders WHERE id=$1", [second.id]);
      assert.equal((await claim(second.id)).length, 0);
      assert.equal((await stages(payment))[1].state, "pending");
      await db.query("SELECT set_config('test.owner_reminder_clock',(reported_at+interval '72 hours')::text,true) FROM app.owner_payment_reminders WHERE id=$1", [second.id]);
      assert.equal((await claim(second.id)).length, 1);
    } finally {
      await db.query("ROLLBACK");
    }
  });

  await t.test("OPR-AC5 concurrent claim skips a locked report", async () => {
    const payment = await (await fixture()).report();
    const [first] = await stages(payment);
    const worker = new Client({ connectionString: process.env.DATABASE_URL });
    await worker.connect();
    try {
      await worker.query("BEGIN");
      assert.equal((await worker.query("SELECT * FROM app.owner_payment_reminder_claim($1,$2)", [ORG_ID, first.id])).rowCount, 1);
      assert.equal((await claim(first.id)).length, 0);
      await worker.query("COMMIT");
      assert.equal((await claim(first.id)).length, 0);
    } finally {
      await worker.end();
    }
  });

  await t.test("OPR-AC3 edit keeps stage identity and withdrawal closes the cycle", async () => {
    const f = await fixture(), payment = await f.report();
    const before = await stages(payment);
    await setOwnerPaymentFlags(db, true, ["tenant_report_edit"]);
    const edit = await changeTenantReport(payer, { paymentId: payment, requestId: randomUUID(), kind: "edit", amountMajor: 200, paidOn: "2026-12-18", last5: "54321" });
    assert.equal(edit.state, "changed");
    if (edit.state !== "changed" || !edit.newPaymentId) throw Error("missing successor");
    assert.deepEqual(await stages(edit.newPaymentId), before);
    await changeTenantReport(payer, { paymentId: edit.newPaymentId, requestId: randomUUID(), kind: "withdraw" });
    assert.deepEqual((await stages(edit.newPaymentId)).map(r => r.state), ["suppressed", "suppressed"]);
    assert.equal((await stages(await f.report())).length, 2);
  });

  await t.test("OPR-AC4 current collector change and management-only report", async () => {
    const f = await fixture(), payment = await f.report();
    const [first] = await stages(payment);
    const token = (await claim(first.id))[0].claim_id;
    await db.query("UPDATE leases SET payee_bank_account_id=NULL WHERE org_id=$1 AND id=$2", [ORG_ID, f.lease]);
    assert.equal(await authorized(first.id, payment, token), false);
    assert.deepEqual((await stages(payment)).map(r => r.state), ["suppressed", "suppressed"]);
    assert.equal((await stages(await (await fixture(false)).report())).length, 0);
  });

  await t.test("OPR-AC4 ownership expires on the org-local date", async () => {
    const f = await fixture(), payment = await f.report();
    const [first] = await stages(payment);
    await db.query("UPDATE property_owners po SET effective_to=(clock_timestamp() AT TIME ZONE o.timezone)::date FROM organizations o WHERE po.org_id=o.id AND po.org_id=$1 AND po.property_id=$2 AND po.owner_contact_id=$3", [ORG_ID, f.property, owner.contact]);
    assert.equal((await claim(first.id)).length, 0);
    assert.equal((await stages(payment))[0].state, "suppressed");
  });

  await t.test("OPR-AC6 flag OFF after scheduling refuses existing due rows and claims", async () => {
    const pendingPayment = await (await fixture()).report();
    const [pending] = await stages(pendingPayment);
    const claimedPayment = await (await fixture()).report();
    const [claimed] = await stages(claimedPayment);
    const due = async () => (await db.query<{ id: string }>(
      "SELECT app.owner_payment_reminder_due($1,100) AS id", [ORG_ID])).rows.map(row => row.id);
    assert.ok((await due()).includes(pending.id));
    const claims = await claim(claimed.id);
    assert.equal(claims.length, 1);
    const token = claims[0].claim_id;
    assert.equal(await authorized(claimed.id, claimedPayment, token), true);
    await setOwnerPaymentFlags(db, false, ["owner_payment_reminders"]);
    try {
      assert.deepEqual(await due(), []);
      assert.equal((await claim(pending.id)).length, 0);
      assert.equal(await authorized(claimed.id, claimedPayment, token), false);
    } finally {
      await setOwnerPaymentFlags(db, true, ["owner_payment_reminders"]);
    }
  });

  await t.test("OPR-AC6 targeted lookup denies unrelated org and never scans a limited batch", async () => {
    await setOwnerPaymentFlags(db, true, ["line_platform", "line_push", "notification_delivery_v2", "line_owner_portal"]);
    await db.query("UPDATE platform_settings SET value=jsonb_set(value,'{allowed_contact_ids}',jsonb_build_array($1::text)) WHERE key='line_push'", [owner.contact]);
    const f = await fixture();
    const form = { leaseId: f.lease, amountMajor: 1, paidOn: "2026-12-18", last5: "12345", reference: "" };
    for (let i = 0; i < 101; i++) await recordPayment(payer, form);
    const payment = await f.report(), [first] = await stages(payment);
    const lookup = async (org: string, id: string) => (await db.query(
      "SELECT app.owner_payment_reminder_reported_due($1,$2) AS id", [org, id])).rows;
    assert.deepEqual(await lookup(ORG2_ID, payment), []);
    assert.deepEqual(await lookup(ORG_ID, first.id), []);
    assert.deepEqual(await lookup(ORG_ID, payment), [{ id: first.id }]);
    assert.deepEqual(await claim(first.id).then(rows => rows.length), 1);
    assert.deepEqual(await lookup(ORG_ID, payment), []);
  });

  await t.test("OPR-AC6 flag OFF and private ACL", async () => {
    await setOwnerPaymentFlags(db, false, ["owner_payment_reminders"]);
    assert.equal((await stages(await (await fixture()).report())).length, 0);
    const rights = (await db.query("SELECT relrowsecurity AS rls, has_table_privilege('anon','app.owner_payment_reminders','SELECT') AS anon, has_table_privilege('authenticated','app.owner_payment_reminders','SELECT') AS auth, has_table_privilege('service_role','app.owner_payment_reminders','SELECT') AS service FROM pg_class WHERE oid='app.owner_payment_reminders'::regclass")).rows[0];
    assert.deepEqual(rights, { rls: true, anon: false, auth: false, service: false });
    for (const signature of ["owner_payment_reminder_reported_due(uuid,uuid)", "owner_payment_reminder_due(uuid,integer)", "owner_payment_reminder_claim(uuid,uuid)", "owner_payment_reminder_authorized(uuid,uuid,uuid,uuid)", "owner_payment_reminder_finish(uuid,uuid,uuid,text)"]) {
      const acl = (await db.query("SELECT has_function_privilege('anon',$1,'EXECUTE') AS anon, has_function_privilege('authenticated',$1,'EXECUTE') AS auth, has_function_privilege('service_role',$1,'EXECUTE') AS service", ["app." + signature])).rows[0];
      assert.deepEqual(acl, { anon: false, auth: false, service: true });
    }
  });
});
