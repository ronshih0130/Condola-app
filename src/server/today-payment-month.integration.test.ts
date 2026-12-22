import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { todayRowHref } from "../lib/b3-today";
import { brandPayConfirm } from "./b057-pay-confirm";
import * as moneyMonth from "./b3-money-month";
import { staffOverdueTurns } from "./b3-overdue-turns";
import { staffPaymentTurns } from "./b3-payment-turns";
import { TODAY_KIND_FLAGS, todayReplyTurn } from "./b3-today-kinds";
import { changeTenantReport } from "./b117-report-change";
import { buildStoredConsent } from "./consent";
import { tx } from "./db";
import { confirmPayment, rejectPayment } from "./domain";
import { FlowError } from "./errors";
import { readMoneyPage } from "./money-page";
import { can } from "./perms";
import { threadMessages } from "./queries";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// 今天 payment rows open the month the money page lists the bill under (MGT-125, MGT-126, MGT-114), on a cloned disposable
// database. The lease starts 2027-01-01; January's bill is due 2026-12-29 and reported on 2026-12-22. Synthetic data only.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const { moneyMonthBills, moneyMonthReports } = moneyMonth;
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>;
let db: Client;
const saved = process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
test.before(async () => {
  clone = await cloneTestDatabase(); process.env.CUSTOM_ROLES_ORG_ALLOWLIST = "";
  db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect();
});
test.after(async () => {
  await db?.end(); await clone?.cleanup();
  if (saved === undefined) delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST; else process.env.CUSTOM_ROLES_ORG_ALLOWLIST = saved;
});
const ON = { v3: async () => true, now: () => new Date("2026-12-22T04:00:00Z") };
const forbidden = (e: unknown) => e instanceof FlowError && e.key === "errors.forbidden";
type Role = "manager" | "accountant" | "maintenance";
const one = async (sql: string, values: unknown[]) => (await db.query(sql, values)).rows[0].id as string;

async function fixture() {
  const org = await one(`INSERT INTO organizations(name,country_code,default_currency,timezone) VALUES('Today month','TW','TWD','Asia/Taipei') RETURNING id::text`, []);
  const staff = {} as Record<Role, Session>;
  for (const role of ["manager", "accountant", "maintenance"] as const) {
    const user = randomUUID(), sid = randomUUID();
    await db.query(`INSERT INTO auth.users(id,email,raw_user_meta_data,email_confirmed_at,role,aud) VALUES($1,$2,'{}',now(),'authenticated','authenticated')`, [user, `${user}@example.test`]);
    await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3::org_role,'active')", [org, user, role]);
    await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sid, user, randomUUID()]);
    staff[role] = { userId: user, sessionId: sid, orgId: org, liveOrgId: org, environment: "live", kind: "staff", role, locale: "zh-TW", calendar: "gregorian", leaseId: null, name: "Synthetic", email: "" };
  }
  const property = await one(`INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Road','TW','TWD','Asia/Taipei') RETURNING id::text`, [org]);
  const unit = await one(`INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'3F','whole_unit') RETURNING id::text`, [org, property]);
  const lease = await one(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor,due_day)
    VALUES($1,$2,$3,$3,'active','imported','2027-01-01','2027-12-31','TWD',1200000,29) RETURNING id::text`, [org, property, unit]);
  const tenant = await one("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic A',true) RETURNING id::text", [org]);
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [org, lease, tenant]);
  const bill = async (month: string, due: string) => {
    const invoice = await one(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status)
      VALUES($1,$2,$3,$4,'TWD',$5,$6,'open') RETURNING id::text`, [org, property, lease, randomUUID(), due, `${month}-01`]);
    await db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',1200000,1200000)`, [org, invoice]);
    return invoice;
  };
  const report = (amount = 1200000) => one(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,payer_account_last5,status,source)
    VALUES($1,$2,$3,$4,'TWD',$5,'2026-12-22','bank_transfer','54321','submitted','tenant_portal') RETURNING id::text`, [org, property, lease, tenant, amount]);
  const january = await bill("2027-01", "2026-12-29");
  return { org, staff, property, lease, tenant, january, bill, report };
}
/** The one payment row this viewer sees on 今天, and where it goes. */
async function row(session: Session, group: "mine" | "others") {
  const turns = await staffPaymentTurns(session, ON);
  if (turns.state !== "ready") return assert.fail(turns.state);
  assert.equal(turns[group].length, 1);
  return todayRowHref({ type: "payment", row: turns[group][0] }, {}, can(session, "pay.record"));
}
/** The money page's own readers, for the address the row opens. */
const open = (session: Session, href: string) => readMoneyPage(session, Object.fromEntries(new URL(href, "http://127.0.0.1").searchParams),
  { bills: (s, input) => moneyMonthBills(s, input, ON), reports: (s, input) => moneyMonthReports(s, input, ON), now: ON.now });

test("from 今天 to confirmed: January's bill, due and reported in December, opens January and is confirmed there", async () => {
  const f = await fixture(), report = await f.report();
  for (const role of ["manager", "accountant"] as const)
    assert.equal(await row(f.staff[role], "mine"), `/m/payments?month=2027-01&tab=yours&confirm=${report}`, role);
  const manager = f.staff.manager, href = await row(manager, "mine");
  const page = await open(manager, href);
  if (page.bills.state !== "ready" || page.reports.state !== "ready") assert.fail("the month must load");
  assert.deepEqual([page.month, page.tab], ["2027-01", "yours"]);
  assert.deepEqual(page.bills.rows.map(r => [r.leaseId, r.status]), [[f.lease, "reported"]]);
  assert.deepEqual(page.reports.attached.map(r => r.id), [report]);
  const december = await open(manager, "/m/payments");
  assert.ok(december.month === "2026-12" && december.bills.state === "ready" && december.bills.rows.length === 0, "the bill is not in the month the page opens by itself");
  const confirm = new URL(href, "http://127.0.0.1").searchParams.get("confirm")!;
  const panel = await brandPayConfirm(manager, confirm);
  assert.equal(panel.state === "ready" && panel.status, "submitted");
  await confirmPayment(manager, confirm, { source: "staff_ui" });
  assert.equal((await db.query("SELECT status::text FROM invoices WHERE id=$1", [f.january])).rows[0].status, "paid");
  const after = await staffPaymentTurns(manager, ON);
  assert.deepEqual(after.state === "ready" && [after.yourTurn, after.mine], [0, []]);
});

test("a viewer without pay.record gets no payment row, and the row's own link would not offer the panel", async () => {
  const f = await fixture(); await f.report();
  await assert.rejects(staffPaymentTurns(f.staff.maintenance, ON), forbidden);
  const turns = await staffPaymentTurns(f.staff.manager, ON);
  if (turns.state !== "ready") assert.fail(turns.state);
  assert.equal(todayRowHref({ type: "payment", row: turns.mine[0] }, {}, can(f.staff.maintenance, "pay.record")), `/m/payments?month=2027-01&tab=all#bill-${f.lease}`);
});

test("a report covering two months opens the oldest one without the panel", async () => {
  const f = await fixture(), february = await f.bill("2027-02", "2027-01-29"), report = await f.report(2400000);
  for (const invoice of [february, f.january])
    await db.query("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES($1,$2,$3,1200000)", [f.org, report, invoice]);
  assert.equal(await row(f.staff.manager, "mine"), `/m/payments?month=2027-01&tab=all#bill-${f.lease}`);
});

test("重新回報: after the manager rejects the report, the waiting row opens January", async () => {
  const f = await fixture(), report = await f.report();
  await rejectPayment(f.staff.manager, report, "Synthetic reason", { quiet: true });
  const href = await row(f.staff.manager, "others");
  assert.equal(href, `/m/payments?month=2027-01&tab=all#bill-${f.lease}`);
  const page = await open(f.staff.manager, href);
  assert.ok(page.bills.state === "ready" && page.bills.rows.some(r => r.leaseId === f.lease));
});

test("a rejection stored without a bill gets no month, and a failed month read leaves the rows and counts standing", async () => {
  const f = await fixture(), report = await f.report();
  const failing: typeof tx = (user, fn, scope, opts) => tx(user, client => {
    const run = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
    (client as unknown as { query: unknown }).query = (...a: unknown[]) => run(...(String(a[0]).includes("report_months") ? ["SELECT 1/0"] : a));
    return fn(client);
  }, scope, opts);
  const turns = await staffPaymentTurns(f.staff.manager, { ...ON, transaction: failing });
  assert.ok(turns.state === "ready" && turns.yourTurn === 1 && turns.mine[0].bill === null);
  await db.query("UPDATE payments SET status='rejected', rejected_reason='Synthetic reason' WHERE id=$1", [report]);
  assert.equal(await row(f.staff.manager, "others"), "/m/payments");
});

test("bell: an edited report resolves to the live version's bill month; no permission, no answer; another organization, nothing", async () => {
  const f = await fixture(), user = randomUUID(), sid = randomUUID(), consent = buildStoredConsent("signup");
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [user, `${user}@example.test`]);
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sid, user, randomUUID()]);
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [user, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  await db.query("UPDATE contacts SET user_id=$2 WHERE id=$1", [f.tenant, user]);
  await db.query(`UPDATE organizations SET feature_flags = feature_flags || '{"brand_v2":true,"brand_v3":true,"tenant_report_edit":true,"tenant_payment_history":true}' WHERE id=$1`, [f.org]);
  for (const key of ["tenant_report_edit", "tenant_payment_history"]) await db.query(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [key, f.org]);
  const tenant: Session = { userId: user, sessionId: sid, orgId: f.org, liveOrgId: f.org, environment: "live", kind: "tenant", role: null, locale: "zh-TW", calendar: "gregorian", leaseId: null, name: "Synthetic", email: "", consent };
  const first = await f.report();
  await db.query("UPDATE payments SET submitted_by=$2 WHERE id=$1", [first, user]);
  const pending = async () => one("SELECT id::text FROM payments WHERE org_id=$1 AND status='submitted'", [f.org]);
  for (const amountMajor of [11000, 12000]) // the tenant's own edit path, twice
    await changeTenantReport(tenant, { requestId: randomUUID(), paymentId: await pending(), kind: "edit", amountMajor, paidOn: "2026-12-22", last5: "54321", reference: "" });
  const live = await pending();
  assert.notEqual(live, first);
  const manager = f.staff.manager;
  for (const version of [first, live]) assert.deepEqual(await moneyMonth.moneyReportBill(manager, version, ON), { lease: f.lease, month: "2027-01" });
  await assert.rejects(moneyMonth.moneyReportBill(f.staff.maintenance, first, ON), forbidden);
  assert.equal(await moneyMonth.moneyReportBill((await fixture()).staff.manager, first, ON), null);
  await confirmPayment(manager, live, { source: "staff_ui" });
  assert.equal(await moneyMonth.moneyReportBill(manager, first, ON), null, "no longer pending");
});

test("逾期未繳: a November bill due in October opens November, where the money page lists it as overdue", async () => {
  const f = await fixture(), manager = f.staff.manager;
  await f.bill("2026-12", "2026-11-29"); await f.bill("2026-11", "2026-10-29"); // the oldest one is not the first one written
  const turns = await staffOverdueTurns(manager, { ...ON, gates: async () => ({ enabled: true }) });
  if (turns.state !== "ready") assert.fail(turns.state);
  assert.equal(turns.others.length, 1);
  const href = todayRowHref({ type: "overdue", row: turns.others[0] }, {});
  assert.equal(href, `/m/payments?month=2026-11&tab=all#bill-${f.lease}`);
  const page = await open(manager, href);
  assert.ok(page.bills.state === "ready" && page.month === "2026-11");
  assert.deepEqual(page.bills.rows.map(r => [r.leaseId, r.status]), [[f.lease, "overdue"]]);
});

test("待你回覆: one waiting conversation opens itself; two open the list; the id needs the same messages.send", async () => {
  const f = await fixture(), manager = f.staff.manager;
  await db.query(`UPDATE organizations SET plan_tier='beta', feature_flags = feature_flags || jsonb_build_object($2::text, true, 'tenant_thread_create', true) WHERE id=$1`, [f.org, TODAY_KIND_FLAGS.reply]);
  await db.query(`INSERT INTO platform_settings(key,value) VALUES('tenant_thread_create',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [f.org]);
  const thread = async (lease: string, sender: string, body: string) => { // one lease thread per lease
    const made = await one("INSERT INTO message_threads(org_id,kind,lease_id,property_id) VALUES($1,'lease',$2,$3) RETURNING id::text", [f.org, lease, f.property]);
    await db.query("INSERT INTO messages(org_id,thread_id,sender_contact_id,body) VALUES($1,$2,$3,$4)", [f.org, made, sender, body]);
    return made;
  };
  const href = async () => {
    const reply = await todayReplyTurn(manager, ON);
    return reply.state === "ready" ? todayRowHref({ type: "reply", row: reply }, {}) : assert.fail(reply.state);
  };
  const waiting = await thread(f.lease, f.tenant, "Synthetic question");
  assert.equal(await href(), `/m/messages/${waiting}`);
  assert.deepEqual((await threadMessages(manager, waiting)).map(m => m.body), ["Synthetic question"]);
  await assert.rejects(todayReplyTurn(f.staff.accountant, ON), forbidden);
  const second = await one("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic B',true) RETURNING id::text", [f.org]);
  const unit = await one(`INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'4F','whole_unit') RETURNING id::text`, [f.org, f.property]);
  const lease = await one(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$3,'active','imported','2026-01-01','2026-12-31','TWD',1200000) RETURNING id::text`, [f.org, f.property, unit]);
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [f.org, lease, second]);
  await thread(lease, second, "Another question");
  assert.equal(await href(), "/m/messages");
});
