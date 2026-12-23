import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { closeStatus, monthCloseReadiness } from "./b3-month-close";
import { quietRejectAvailable, rejectReport } from "./b169-reject";
import { buildStoredConsent } from "./consent";
import { closeMonth, confirmPayment, recordPayment } from "./domain";
import { readMoneyPage } from "./money-page";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// MGT-200-AC6 on synthetic, disposable data, with the settings the first partner uses: brand 3.0 and payment_results_v2 on.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  delete process.env.BRAND_V2;
});
test.after(async () => { try { if (db) await db.end(); } finally { await clone?.cleanup(); } });

const insert = async (sql: string, args: unknown[]) => (await db.query<{ id: string }>(`${sql} RETURNING id::text`, args)).rows[0].id;
async function person(orgId: string, kind: "staff" | "tenant", role: Session["role"]): Promise<Session> {
  const userId = randomUUID(), sessionId = randomUUID(), consent = buildStoredConsent("signup");
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [userId, `${userId}@example.test`]);
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, userId, randomUUID()]);
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [userId, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  if (role) await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3::org_role,'active')", [orgId, userId, role]);
  return { userId, sessionId, email: "", name: "Synthetic", kind, role, orgId, liveOrgId: orgId, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent };
}
/** One company and one tenant whose only bill is November 2025, NT$10,000. */
async function company() {
  const org = await insert("INSERT INTO organizations(name,country_code,default_currency,timezone,feature_flags) VALUES('Synthetic close','TW','TWD','Asia/Taipei',$1::jsonb)",
    [JSON.stringify({ brand_v2: true, brand_v3: true, payment_results_v2: true })]);
  await db.query(`INSERT INTO platform_settings(key,value) VALUES('payment_results_v2',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT (key) DO UPDATE SET value=jsonb_build_object('enabled',true,'allowed_org_ids',coalesce(platform_settings.value->'allowed_org_ids','[]'::jsonb)||jsonb_build_array($1::text))`, [org]);
  const accountant = await person(org, "staff", "accountant"), tenant = await person(org, "tenant", null);
  const contact = await insert("INSERT INTO contacts(org_id,user_id,is_tenant,display_name) VALUES($1,$2,true,'Synthetic tenant')", [org, tenant.userId]);
  const property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic','TW','TWD','Asia/Taipei')", [org]);
  const unit = await insert("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'Floor','by_room')", [org, property]);
  const room = await insert("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,'A')", [org, unit]);
  const lease = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,'active','imported','2025-11-01','2030-10-31','TWD',1000000)`, [org, property, unit, room]);
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [org, lease, contact]);
  const invoice = await insert("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,'TWD','2025-11-05','2025-11-01','open')", [org, property, lease, randomUUID()]);
  await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',1000000,1000000)", [org, invoice]);
  const report = async (paidOn: string, amountMajor = 1000) =>
    (await recordPayment(tenant, { leaseId: lease, amountMajor, paidOn, last5: "12345", reference: "" })).paymentId;
  const checks = async (month: string) => { const read = await monthCloseReadiness(accountant, month); assert.ok(read); return read; };
  const closed = async (month: string) => (await db.query("SELECT 1 FROM month_closes WHERE org_id=$1 AND period_month=$2::date", [org, `${month}-01`])).rowCount === 1;
  return { org, accountant, report, checks, closed };
}
const pending = { key: "errors.monthClosePending" };

test("MGT-200-AC6: a reported payment that never arrived blocks the close until staff press 「不通過」", async () => {
  const c = await company(), id = await c.report("2025-11-20");
  const waiting = await c.checks("2025-11");
  assert.equal(waiting.reports, 1);
  assert.deepEqual([closeStatus(waiting).pending, closeStatus(waiting).enabled], [1, false]);
  await assert.rejects(closeMonth(c.accountant, "2025-11", ""), pending, "the server refuses too");
  assert.equal(await c.closed("2025-11"), false);
  assert.equal(await quietRejectAvailable(c.org), true, "「不通過」 is offered with payment_results_v2 on");
  assert.deepEqual(await rejectReport(c.accountant, { paymentId: id, reason: "Synthetic: not received" }, { bell: false }), { ok: true });
  const clear = await c.checks("2025-11");
  assert.equal(clear.reports, 0);
  assert.equal(closeStatus(clear).enabled, true);
  await closeMonth(c.accountant, "2025-11", "");
  assert.equal(await c.closed("2025-11"), true);
});

test("MGT-200-AC6: a December payment for November's bill blocks December, and the link opens the page that shows it", async () => {
  const c = await company();
  await closeMonth(c.accountant, "2025-11", "");
  const id = await c.report("2025-12-03"), next = await c.report("2026-01-02");
  const checks = await c.checks("2025-12");
  assert.equal(checks.reports, 1, "a payment dated after December doesn't count");
  assert.equal(checks.reportsMonth, "2025-11", "收款 shows it under its bill's month");
  await assert.rejects(closeMonth(c.accountant, "2025-12", ""), pending);
  const page = await readMoneyPage(c.accountant, { month: checks.reportsMonth!, tab: "yours", close: "2025-12" });
  assert.equal(page.reports.state, "ready");
  assert.ok(page.reports.state === "ready" && page.reports.attached.some(row => row.id === id), "the counted report is on that page");
  const empty = await readMoneyPage(c.accountant, { month: "2025-12", tab: "yours" });
  assert.ok(empty.reports.state === "ready" && ![...empty.reports.attached, ...empty.reports.other].some(row => row.id === id), "the closing month alone would miss it");
  await confirmPayment(c.accountant, id);
  assert.equal((await c.checks("2025-12")).reports, 0);
  await closeMonth(c.accountant, "2025-12", "");
  assert.equal(await c.closed("2025-12"), true);
  assert.equal((await c.checks("2026-01")).reports, 1);
  assert.equal((await db.query("SELECT status::text FROM payments WHERE id=$1", [next])).rows[0].status, "submitted");
});

test("MGT-200-AC6: earlier dates count, other companies don't, and a report after the close doesn't reopen the month", async () => {
  const c = await company(), other = await company();
  await other.report("2025-11-10");
  assert.equal((await c.checks("2025-11")).reports, 0, "another company's report");
  await closeMonth(c.accountant, "2025-11", "");
  await c.report("2025-11-28");
  assert.notEqual((await c.checks("2025-11")).closedAt, null);
  assert.equal((await c.checks("2025-12")).reports, 1, "it waits in the next month instead");
  await assert.rejects(closeMonth(c.accountant, "2025-12", ""), pending);
});
