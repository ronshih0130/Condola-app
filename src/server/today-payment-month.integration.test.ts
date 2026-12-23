import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { todayRowHref } from "../lib/b3-today";
import { stopLeaseEndBill } from "./b124-lease-end";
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
import { readMgt180Bills } from "./mgt180-lease-page";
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
  const bill = async (month: string, due: string, on = lease, amount = 1200000, charge = "rent") => {
    const invoice = await one(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status)
      VALUES($1,$2,$3,$4,'TWD',$5,$6,'open') RETURNING id::text`, [org, property, on, randomUUID(), due, `${month}-01`]);
    await db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,$3::charge_type,'Synthetic',$4::bigint,$4::bigint)`, [org, invoice, charge, amount]);
    return invoice;
  };
  /** Another lease in the building with one bill. */
  const neighbour = async (month: string, due: string) => {
    const space = await one(`INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'whole_unit') RETURNING id::text`, [org, property, randomUUID().slice(0, 8)]);
    const other = await one(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor,due_day)
      VALUES($1,$2,$3,$3,'active','imported','2027-01-01','2027-12-31','TWD',1200000,29) RETURNING id::text`, [org, property, space]);
    await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [org, other, tenant]);
    await bill(month, due, other);
    return other;
  };
  const report = (amount = 1200000, on = lease) => one(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,payer_account_last5,status,source)
    VALUES($1,$2,$3,$4,'TWD',$5,'2026-12-22','bank_transfer','54321','submitted','tenant_portal') RETURNING id::text`, [org, property, on, tenant, amount]);
  const january = await bill("2027-01", "2026-12-29");
  return { org, staff, property, lease, tenant, january, bill, neighbour, report };
}
/** The one payment row this viewer sees on 今天, and where it goes. */
async function row(session: Session, group: "mine" | "others") {
  const turns = await staffPaymentTurns(session, ON);
  if (turns.state !== "ready") return assert.fail(turns.state);
  assert.equal(turns[group].length, 1);
  return todayRowHref({ type: "payment", row: turns[group][0] }, {}, can(session, "pay.record"));
}
/** The money page's own readers, for the address the row opens. */
const open = (session: Session, href: string, leaseEnd = false) => readMoneyPage(session, Object.fromEntries(new URL(href, "http://127.0.0.1").searchParams),
  { bills: (s, input, deps) => moneyMonthBills(s, input, { ...ON, ...deps }), reports: (s, input, deps) => moneyMonthReports(s, input, { ...ON, ...deps }),
    position: (s, month, lease, deps) => moneyMonth.moneyMonthBillCursor(s, month, lease, { ...ON, ...deps }), leaseEnd, now: ON.now });
async function overdueHref(session: Session) {
  const turns = await staffOverdueTurns(session, { ...ON, gates: async () => ({ enabled: true }) });
  if (turns.state !== "ready") return assert.fail(turns.state);
  assert.equal(turns.others.length, 1);
  return todayRowHref({ type: "overdue", row: turns.others[0] }, {});
}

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
  assert.equal(todayRowHref({ type: "payment", row: turns.mine[0] }, {}, can(f.staff.maintenance, "pay.record")), `/m/payments?month=2027-01&tab=all&bill=${f.lease}#bill-${f.lease}`);
});

test("a report larger than its bill opens the oldest month without the panel, and confirming it does pay two months", async () => {
  const f = await fixture(), manager = f.staff.manager, february = await f.bill("2027-02", "2027-01-29"), report = await f.report(2400000);
  assert.equal((await db.query("SELECT 1 FROM payment_allocations WHERE payment_id=$1", [report])).rowCount, 0, "a pending report has no allocation");
  assert.equal(await row(manager, "mine"), `/m/payments?month=2027-01&tab=all&bill=${f.lease}#bill-${f.lease}`);
  await confirmPayment(manager, report, { source: "staff_ui" });
  const paid = (await db.query("SELECT invoice_id::text AS id FROM payment_allocations WHERE payment_id=$1", [report])).rows.map(r => r.id);
  assert.deepEqual(paid.sort(), [f.january, february].sort());
});

test("rent and a utility bill in one month: the panel opens only when confirming pays that month and no other", async () => {
  // Confirming pays by due date. February's rent (29 January) stands before or after January's utility bill.
  for (const [due, panel] of [["2027-01-31", false], ["2027-01-20", true]] as const) {
    const f = await fixture(), manager = f.staff.manager;
    const utility = await f.bill("2027-01", due, f.lease, 50000, "utility"), february = await f.bill("2027-02", "2027-01-29");
    const report = await f.report(1250000);
    assert.equal(await row(manager, "mine"), panel ? `/m/payments?month=2027-01&tab=yours&confirm=${report}`
      : `/m/payments?month=2027-01&tab=all&bill=${f.lease}#bill-${f.lease}`, `utility bill due ${due}`);
    await confirmPayment(manager, report, { source: "staff_ui" });
    const paid = (await db.query("SELECT invoice_id::text AS id, amount_minor::int AS amount FROM payment_allocations WHERE payment_id=$1 ORDER BY amount_minor DESC", [report])).rows;
    assert.deepEqual(paid, [{ id: f.january, amount: 1200000 }, { id: panel ? utility : february, amount: 50000 }], `utility bill due ${due}: what confirming pays`);
  }
});

test("a part-paid bill: only a report of up to the amount still open offers the panel", async () => {
  const f = await fixture(), manager = f.staff.manager; await f.bill("2027-02", "2027-01-29");
  await confirmPayment(manager, await f.report(700000), { source: "staff_ui" }); // 500000 of January is still open
  const exact = await f.report(500000);
  assert.equal(await row(manager, "mine"), `/m/payments?month=2027-01&tab=yours&confirm=${exact}`);
  await rejectPayment(manager, exact, "Synthetic reason", { quiet: true });
  await f.report(500001);
  assert.equal(await row(manager, "mine"), `/m/payments?month=2027-01&tab=all&bill=${f.lease}#bill-${f.lease}`);
});

test("重新回報: after the manager rejects the report, the waiting row opens January", async () => {
  const f = await fixture(), report = await f.report();
  await rejectPayment(f.staff.manager, report, "Synthetic reason", { quiet: true });
  const href = await row(f.staff.manager, "others");
  assert.equal(href, `/m/payments?month=2027-01&tab=all&bill=${f.lease}#bill-${f.lease}`);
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
  assert.equal(await row(f.staff.manager, "others"), "/m/payments?tab=yours");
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
  const href = await overdueHref(manager);
  assert.equal(href, `/m/payments?month=2026-11&tab=all&bill=${f.lease}#bill-${f.lease}`);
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

/** The lease page's 繳款 tab: does it list this month? */
const leaseMonths = async (session: Session, lease: string, leaseEnd = false) => {
  const bills = await readMgt180Bills(session, lease, { now: ON.now, leaseEnd: async () => leaseEnd });
  return bills.state === "ready" ? bills.months.map(m => m.month) : assert.fail(bills.state);
};

test("逾期未繳 on an ended lease or an archived property: the money page does not list the bill, so its link opens the lease's 繳款 tab", async () => {
  for (const [what, sql] of [["ended lease", "UPDATE leases SET status='ended' WHERE id=$1"],
    ["archived property", "UPDATE properties SET archived_at=now() WHERE id=(SELECT property_id FROM leases WHERE id=$1)"]]) {
    const f = await fixture(), manager = f.staff.manager; await f.bill("2026-11", "2026-10-29");
    const href = await overdueHref(manager);
    assert.equal((await open(manager, href)).elsewhere, undefined, `${what}: still listed before`);
    await db.query(sql, [f.lease]);
    assert.equal(await overdueHref(manager), href, `${what}: 今天 still shows the debt`);
    const page = await open(manager, href);
    assert.ok(page.bills.state === "ready" && page.bills.rows.length === 0, `${what}: the month is empty`);
    assert.equal(page.elsewhere, `/m/leases/${f.lease}?tab=ledger#bill-2026-11`, what);
    assert.ok((await leaseMonths(manager, f.lease)).includes("2026-11"), `${what}: the lease page lists it`);
    assert.equal((await open(manager, `${href.split("#")[0]}&via=n`)).elsewhere, undefined, "the bell keeps its own landing");
    if (what === "ended lease") { // lease_end_invoices ON lists it, so the link stays
      const on = await open(manager, href, true);
      assert.ok(on.elsewhere === undefined && on.bills.state === "ready" && on.bills.rows[0]?.leaseId === f.lease);
    }
  }
});

test("重新回報 for a bill voided since: the link opens the lease's 繳款 tab, or the month where the money page lists the stop", async () => {
  const f = await fixture(), manager = f.staff.manager;
  const february = await f.bill("2027-02", "2027-01-29"); // keeps the lease owing, so the row stays on 今天
  assert.ok(february);
  await rejectPayment(manager, await f.report(), "Synthetic reason", { quiet: true });
  const href = await row(manager, "others");
  await db.query(`UPDATE organizations SET feature_flags = feature_flags || '{"brand_v2":true,"brand_v3":true,"lease_end_invoices":true}' WHERE id=$1`, [f.org]);
  await db.query(`INSERT INTO platform_settings(key,value) VALUES('lease_end_invoices',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [f.org]);
  await db.query("UPDATE leases SET moved_out_on='2026-12-01' WHERE id=$1", [f.lease]);
  assert.deepEqual(await stopLeaseEndBill(manager, { requestId: randomUUID(), leaseId: f.lease, month: "2027-01", kind: "void", reason: "Synthetic reason", invoiceIds: [f.january] },
    { enabled: async () => true }), { ok: true, status: "stopped", replayed: false });
  assert.equal(await row(manager, "others"), href);
  assert.equal((await open(manager, href)).elsewhere, `/m/leases/${f.lease}?tab=ledger#bill-2027-01`);
  // Known limit: with lease_end_invoices off the 繳款 tab does not list the voided bill either, only what is still owed.
  assert.deepEqual([await leaseMonths(manager, f.lease), await leaseMonths(manager, f.lease, true)], [["2027-02"], ["2027-02", "2027-01"]]);
  const on = await open(manager, href, true);
  assert.ok(on.elsewhere === undefined && on.bills.state === "ready");
  assert.deepEqual(on.bills.rows.map(r => [r.leaseId, r.status]), [[f.lease, "stopped"]]);
});

test("a bill past the first page: the link opens the list at that bill, with lease_end_invoices off and on", async () => {
  const f = await fixture(), manager = f.staff.manager;
  await rejectPayment(manager, await f.report(), "Synthetic reason", { quiet: true });
  for (let n = 0; n < moneyMonth.MONEY_MONTH_LIST_LIMIT; n++) await f.neighbour("2027-01", "2026-12-01");
  const href = await row(manager, "others");
  for (const leaseEnd of [false, true]) {
    const first = await open(manager, "/m/payments?month=2027-01&tab=all", leaseEnd);
    assert.ok(first.bills.state === "ready" && first.bills.nextCursor && !first.bills.rows.some(r => r.leaseId === f.lease), "not on the first page");
    const page = await open(manager, href, leaseEnd);
    assert.ok(page.elsewhere === undefined && page.bills.state === "ready" && page.cursor);
    assert.deepEqual(page.bills.rows.map(r => r.leaseId), [f.lease]);
  }
});

test("the bill month reads the payments of the listed reports' leases only, not the organization's history", async () => {
  const f = await fixture(), manager = f.staff.manager, other = await f.neighbour("2027-01", "2026-12-01");
  await confirmPayment(manager, await f.report(100000), { source: "staff_ui" });
  await confirmPayment(manager, await f.report(100000, other), { source: "staff_ui" });
  const report = await f.report(100000);
  const scanned = async (leases: string[]) => {
    const plan = (await db.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${moneyMonth.reportBillsSql(false)}`, [f.org, "2026-12-01", ON.now().toISOString(), [report], leases])).rows[0]["QUERY PLAN"][0].Plan;
    type Node = { "Subplan Name"?: string; "Actual Rows": number; Plans?: Node[] };
    const find = (node: Node): Node | undefined => node["Subplan Name"] === "CTE confirmed_allocations" ? node : node.Plans?.map(find).find(Boolean);
    return find(plan)?.["Actual Rows"];
  };
  assert.equal(await scanned([f.lease]), 1);
  assert.equal(await scanned([f.lease, other]), 2, "the probe does see the other lease's payment when it is asked for");
});
