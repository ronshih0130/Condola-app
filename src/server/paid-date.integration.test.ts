import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { changeTenantReport } from "./b117-report-change";
import { buildStoredConsent } from "./consent";
import { recordPayment } from "./domain";
import { ORG_ID, USERS } from "./ids";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// Real writers on a cloned disposable database: the staff form, the tenant's report, and the tenant's correction.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
let admin: Session;
const key = (name: string) => (error: unknown) => (error as { key?: string }).key === name;
const text = async (sql: string, values: unknown[] = []) => (await db.query<{ v: string }>(sql, values)).rows[0].v;
const zone = (name: string) => db.query("UPDATE organizations SET timezone = $2 WHERE id = $1", [ORG_ID, name]);
const dayIn = (name: string) => text("SELECT (clock_timestamp() AT TIME ZONE $1)::date::text AS v", [name]);
const paidDates = async (leaseId: string) => (await db.query<{ d: string }>("SELECT paid_on::text AS d FROM payments WHERE lease_id = $1 ORDER BY created_at, id", [leaseId])).rows.map((row) => row.d);

async function login(userId: string) {
  const sessionId = randomUUID();
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, userId, randomUUID()]);
  return sessionId;
}
async function lease() {
  const userId = randomUUID(), consent = buildStoredConsent("signup");
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [userId, `${userId}@example.test`]);
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [userId, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  const contact = await text("INSERT INTO contacts(org_id,user_id,is_tenant,display_name) VALUES($1,$2,true,'Synthetic tenant') RETURNING id::text AS v", [ORG_ID, userId]);
  const property = await text("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text AS v", [ORG_ID, `Paid date ${userId}`]);
  const unit = await text("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'A') RETURNING id::text AS v", [ORG_ID, property]);
  const id = await text("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported','2026-01-01','TWD',0) RETURNING id::text AS v", [ORG_ID, property, unit]);
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, id, contact]);
  const invoice = await text("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,status) VALUES($1,$2,$3,$4,'TWD','2026-03-01','open') RETURNING id::text AS v", [ORG_ID, property, id, randomUUID()]);
  await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',100000,100000)", [ORG_ID, invoice]);
  const tenant: Session = { userId, sessionId: await login(userId), email: "", name: "Synthetic", kind: "tenant", role: null, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent };
  return { id, tenant };
}
const pay = (session: Session, leaseId: string, paidOn: string, requestId: string = randomUUID()) =>
  recordPayment(session, { leaseId, amountMajor: 100, paidOn, last5: "12345", reference: "", requestId });
const close = (month: string) => db.query("INSERT INTO month_closes(org_id,period_month,closed_by) VALUES($1,$2,$3)", [ORG_ID, month, USERS.admin]);

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  await db.query(`UPDATE organizations SET feature_flags = feature_flags || '{"brand_v2":true,"brand_v3":true,"tenant_report_edit":true,"tenant_payment_history":true,"payment_results_v2":true,"notification_events_v2":false,"notification_center_v2":false}'::jsonb WHERE id = $1`, [ORG_ID]);
  for (const name of ["tenant_report_edit", "tenant_payment_history", "payment_results_v2"]) {
    await db.query("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [name, ORG_ID]);
  }
  await db.query("DELETE FROM month_closes WHERE org_id = $1", [ORG_ID]);
  admin = { userId: USERS.admin, sessionId: await login(USERS.admin), email: "", name: "admin", kind: "staff", role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
});
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

test("a date after today where the company is saves nothing, from staff or the tenant", async () => {
  // It is already tomorrow on Kiritimati whenever it is today in Pago Pago.
  const ahead = await dayIn("Pacific/Kiritimati");
  const f = await lease();
  await zone("Pacific/Pago_Pago");
  await assert.rejects(pay(admin, f.id, ahead), key("errors.paidFuture"));
  await assert.rejects(pay(f.tenant, f.id, ahead), key("errors.paidFuture"));
  await assert.rejects(pay(admin, f.id, "12/31/2099"), key("errors.date"));
  assert.deepEqual(await paidDates(f.id), []);
  await zone("Pacific/Kiritimati");
  await pay(admin, f.id, ahead);
  await pay(f.tenant, f.id, ahead);
  assert.deepEqual(await paidDates(f.id), [ahead, ahead]);
  await zone("Asia/Taipei");
});

test("a tenant's correction follows the same rule, and other corrections stay possible after the month closes", async () => {
  const f = await lease();
  const { paymentId } = await pay(f.tenant, f.id, "2026-08-31");
  const edit = (id: string, paidOn: string, requestId: string = randomUUID()) => changeTenantReport(f.tenant, { kind: "edit", paymentId: id, requestId, amountMajor: 100, paidOn, last5: "54321", reference: "" });
  await assert.rejects(edit(paymentId, "2099-01-01"), key("errors.paidFuture"));
  await close("2026-08-01");
  await assert.rejects(edit(paymentId, "2026-08-30"), key("errors.paidMonthClosedTenant"));
  assert.deepEqual(await paidDates(f.id), ["2026-08-31"]);
  const same = await edit(paymentId, "2026-08-31");
  assert.equal(same.state, "changed");
  assert.deepEqual(await paidDates(f.id), ["2026-08-31", "2026-08-31"]);
  // A correction to September, saved before September closes, answers the same afterwards.
  const next = (same as { newPaymentId: string }).newPaymentId, request = randomUUID();
  const moved = await edit(next, "2026-09-01", request);
  await close("2026-09-01");
  assert.deepEqual(await edit(next, "2026-09-01", request), { ...moved, replayed: true });
  await db.query("DELETE FROM month_closes WHERE org_id = $1 AND period_month = '2026-09-01'", [ORG_ID]);
});

test("a date in a closed month is refused, and a repeat of a saved payment still returns it", async () => {
  const f = await lease(), request = randomUUID();
  const saved = await pay(admin, f.id, "2026-09-30", request);
  await close("2026-09-01");
  await assert.rejects(pay(admin, f.id, "2026-09-30"), key("errors.paidMonthClosed"));
  await assert.rejects(pay(admin, f.id, "2026-07-15"), key("errors.paidMonthClosed"));
  await assert.rejects(pay(f.tenant, f.id, "2026-09-30"), key("errors.paidMonthClosedTenant"));
  assert.equal((await pay(admin, f.id, "2026-09-30", request)).paymentId, saved.paymentId);
  await pay(admin, f.id, "2026-10-01");
  assert.deepEqual(await paidDates(f.id), ["2026-09-30", "2026-10-01"]);
});

test("a payment waits for a month close under way, then sees it", async () => {
  // The tenant's report takes no other lock on the company, so only the date check can make it wait.
  const f = await lease();
  const closing = new Client({ connectionString: process.env.DATABASE_URL });
  await closing.connect();
  try {
    await closing.query("BEGIN");
    await closing.query("SELECT 1 FROM organizations WHERE id = $1 FOR UPDATE", [ORG_ID]);
    await closing.query("INSERT INTO month_closes(org_id,period_month,closed_by) VALUES($1,'2026-10-01',$2)", [ORG_ID, USERS.admin]);
    let settled = false;
    const late = pay(f.tenant, f.id, "2026-10-15").then(() => null, (error: unknown) => error).finally(() => { settled = true; });
    await new Promise((done) => setTimeout(done, 700));
    assert.equal(settled, false, "it waits");
    await closing.query("COMMIT");
    assert.ok(key("errors.paidMonthClosedTenant")(await late));
  } finally {
    await closing.end();
  }
  assert.deepEqual(await paidDates(f.id), []);
});
