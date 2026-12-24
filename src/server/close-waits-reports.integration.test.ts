import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { closeStatus, monthCloseReadiness, monthToClose } from "./b3-month-close";
import { quietRejectAvailable, rejectReport } from "./b169-reject";
import { buildStoredConsent } from "./consent";
import { closeMonth, confirmPayment, recordPayment } from "./domain";
import { readMoneyPage } from "./money-page";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { reportedCostStands } from "./vendor-repair-rules";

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
/** One company and one tenant whose only bill is November 2025, NT$10,000; or no bill at all. */
async function company(billed = true) {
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
  if (billed) {
    const invoice = await insert("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,'TWD','2025-11-05','2025-11-01','open')", [org, property, lease, randomUUID()]);
    await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',1000000,1000000)", [org, invoice]);
  }
  const report = async (paidOn: string, amountMajor = 1000) =>
    (await recordPayment(tenant, { leaseId: lease, amountMajor, paidOn, last5: "12345", reference: "" })).paymentId;
  const checks = async (month: string) => { const read = await monthCloseReadiness(accountant, month); assert.ok(read); return read; };
  const closed = async (month: string) => (await db.query("SELECT 1 FROM month_closes WHERE org_id=$1 AND period_month=$2::date", [org, `${month}-01`])).rowCount === 1;
  /** A repair whose vendor reported a cost at that moment. */
  const repair = async (reportedAt: string, more: { status?: string; saved?: number | null; cost?: number | null; revoked?: boolean } = {}) => {
    const { status = "closed", saved = null, cost = 180000, revoked = false } = more;
    const ticket = await insert(`INSERT INTO maintenance_tickets(org_id,ticket_number,property_id,category,priority,status,title,currency,final_cost_minor)
      VALUES($1,(SELECT coalesce(max(ticket_number),0)+1 FROM maintenance_tickets WHERE org_id=$1),$2,'other','normal',$3::ticket_status,'Synthetic repair','TWD',$4)`, [org, property, status, saved]);
    await db.query(`INSERT INTO repair_vendor_jobs(org_id,ticket_id,vendor_name,vendor_phone,contact_window,token_hash,expires_at,created_at,reported_at,reported_cost_minor,active,revoked_at)
      VALUES($1,$2,'Synthetic vendor','+886900000218','daytime',$3,$4::timestamptz+interval '7 days',$4::timestamptz-interval '1 day',$4,$5,NOT $6::boolean,CASE WHEN $6::boolean THEN now() END)`,
    [org, ticket, `${randomUUID()}${randomUUID()}`.replaceAll("-", ""), reportedAt, cost, revoked]);
    return ticket;
  };
  return { org, accountant, report, repair, checks, closed };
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

test("MGT-218-AC4: 月結 names the reported costs up to the end of the month that nobody booked, and closes all the same", async () => {
  const c = await company(), other = await company();
  assert.deepEqual((await c.checks("2025-11")).unbooked, { count: 0, repairId: null });
  // The last moment of November and the first of December in Taipei.
  const last = await c.repair("2025-11-30T15:59:59Z"), next = await c.repair("2025-11-30T16:00:00Z"), first = await c.repair("2025-10-02T04:00:00Z");
  await other.repair("2025-11-10T04:00:00Z");
  await c.repair("2025-11-10T04:00:00Z", { revoked: true });
  assert.deepEqual((await c.checks("2025-11")).unbooked, { count: 2, repairId: first }, "the one reported first");
  assert.deepEqual((await c.checks("2025-12")).unbooked, { count: 3, repairId: first });
  assert.equal(closeStatus(await c.checks("2025-11")).enabled, true);
  await closeMonth(c.accountant, "2025-11", "");
  assert.equal(await c.closed("2025-11"), true);
  assert.equal((await c.checks("2025-11")).unbooked, undefined, "nothing left to warn about");
  await db.query("UPDATE maintenance_tickets SET status='cancelled' WHERE id=ANY($1::uuid[])", [[first, last]]);
  assert.deepEqual((await c.checks("2025-12")).unbooked, { count: 1, repairId: next });
});

test("MGT-218-AC4: 月結 counts exactly the repairs that show 「核對費用」, in every status", async () => {
  const c = await company(), statuses = (await db.query<{ v: string }>("SELECT unnest(enum_range(NULL::ticket_status))::text AS v")).rows.map(row => row.v);
  assert.ok(statuses.length >= 8);
  let expected = 0;
  for (const status of statuses) for (const saved of [null, 0, 180000]) for (const cost of [null, 180000]) {
    await c.repair("2025-11-10T04:00:00Z", { status, saved, cost });
    if (reportedCostStands({ status, cost: saved === null ? null : String(saved), hasExpense: false }, cost === null ? null : String(cost)) === "check") expected += 1;
    assert.equal((await c.checks("2025-11")).unbooked?.count, expected, `${status}, saved ${saved}, reported ${cost}`);
  }
  assert.ok(expected > 0);
});

test("MGT-193-AC2: 月結 without a month opens the earliest ended month that is open, else last month if anything is recorded before this month, else this month", async () => {
  const { org, accountant, checks } = await company();
  const at = (day: string) => monthToClose(accountant, new Date(`${day}T04:00:00Z`));
  const close = (month: string) => db.query("INSERT INTO month_closes(org_id,period_month,closed_by) VALUES($1,$2::date,$3)", [org, `${month}-01`, accountant.userId]);
  // The only money is November 2025's bill. Null is the page's own default, this month.
  assert.equal(await at("2025-10-15"), null, "the first money is still to come");
  assert.equal(await at("2025-11-20"), null, "first money in this month: never the empty month before it");
  assert.equal(await at("2025-12-02"), "2025-11", "the same company one month later");
  assert.equal(await at("2026-03-15"), "2025-11", "an older month comes first");
  assert.equal((await checks("2026-03")).earlier, "2025-11", "the page asks for the same month");
  // Taipei is already in December while UTC is still in November.
  assert.equal(await monthToClose(accountant, new Date("2025-11-30T17:00:00Z")), "2025-11");
  await close("2025-11");
  assert.equal(await at("2025-12-15"), "2025-11", "all closed: last month, which reads as closed");
  assert.equal(await at("2026-03-15"), "2026-02", "nothing recorded since: last month");

  const other = await company();
  assert.equal(await monthToClose(other.accountant, new Date("2026-03-15T04:00:00Z")), "2025-11", "another company's close counts nothing");
  // Nothing at all: this month, which says itself that it isn't over.
  const none = await company(false), now = new Date(), thisMonth = new Date(now.getTime() + 8 * 3600_000).toISOString().slice(0, 7);
  assert.deepEqual([await monthToClose(none.accountant, new Date("2026-03-15T04:00:00Z")), await monthToClose(none.accountant, now)], [null, null]);
  assert.equal((await none.checks(thisMonth)).notEnded, true);
  // A closed month counts as recorded, also without money.
  await db.query("INSERT INTO month_closes(org_id,period_month,closed_by) VALUES($1,'2025-12-01',$2)", [none.org, none.accountant.userId]);
  assert.deepEqual([await monthToClose(none.accountant, new Date("2025-12-20T04:00:00Z")), await monthToClose(none.accountant, new Date("2026-03-15T04:00:00Z"))], [null, "2026-02"]);

  await db.query("UPDATE organizations SET feature_flags=feature_flags-'brand_v3' WHERE id=$1", [org]);
  assert.equal(await at("2026-03-15"), null, "the older design keeps its own default");
  await assert.rejects(monthToClose(await person(other.org, "staff", "maintenance")), { key: "errors.forbidden" });
});
