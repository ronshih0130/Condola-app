// The older payment list with daily_ops_pay_confirm ON, on the disposable database: every waiting payment it lists opens the panel,
// on the month the money page lists it under, and the panel's own button saves it. Synthetic data only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { LegacyPaymentsList } from "../components/legacy-payments-list";
import { PayConfirmDrawer } from "../components/v3/m/money/confirm-panel";
import { brandPayConfirm } from "./b057-pay-confirm";
import { buildStoredConsent } from "./consent";
import { confirmPayment } from "./domain";
import { FlowError } from "./errors";
import { readMoneyPage } from "./money-page";
import { paymentPanelLinks } from "./payment-panel-links";
import { PAYMENT_PAGE_SIZE, paymentListPage } from "./payment-list-page";
import { listPayments } from "./queries";
import { ORG_ID, scheduleHarness, USERS } from "./r34-handover-schedule-fixtures";
import type { Session } from "./types";

(globalThis as { React?: typeof React }).React = React; // the older list is compiled without its own import
let h: Awaited<ReturnType<typeof scheduleHarness>>, today: string;
test.before(async () => {
  h = await scheduleHarness();
  today = (await h.db.query("SELECT to_char(now() AT TIME ZONE 'Asia/Taipei','YYYY-MM') AS month")).rows[0].month;
});
test.after(async () => { await h?.cleanup(); });
const staff = (role: "admin" | "manager" | "accountant" = "admin"): Session => ({ userId: USERS[role], sessionId: h.sessions[role], email: "", name: "Synthetic", kind: "staff", role,
  orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("signup") });
const insert = async (sql: string, values: unknown[]) => (await h.db.query(`${sql} RETURNING id::text`, values)).rows[0].id as string;
const flag = async (key: string, on: boolean) => {
  await h.db.query(`INSERT INTO platform_settings(key,value) VALUES($2,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`, [ORG_ID, key]);
  await h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1", [ORG_ID, key, on]);
};
/** A lease with one bill for the month (or none) and a payment the tenant reported. */
async function reported(month: string | null, paidOn = "2026-01-10") {
  const property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic','TW','TWD','Asia/Taipei')", [ORG_ID]);
  const unit = await insert("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'A','whole_unit')", [ORG_ID, property]);
  const lease = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$3,'active','imported','2025-01-01','TWD',1200000)`, [ORG_ID, property, unit]);
  const payer = await insert("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic tenant',true)", [ORG_ID]);
  await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, payer]);
  if (month) {
    const invoice = await insert(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,issue_date,due_date,period_start,period_end,status,source,created_by)
      VALUES($1,$2,$3,$4,'TWD',$5,$5,$5::date,($5::date+interval '1 month - 1 day')::date,'open','recurring',$6)`, [ORG_ID, property, lease, randomUUID(), `${month}-01`, USERS.admin]);
    await h.db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','rent',1,1200000,1200000)", [ORG_ID, invoice]);
  }
  const payment = await insert(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by,payer_account_last5)
    VALUES($1,$2,$3,$4,'TWD',1200000,$5,'bank_transfer','submitted','tenant_portal',$6,'12345')`, [ORG_ID, property, lease, payer, paidOn, USERS.tenant]);
  return { lease, payment };
}
/** Where the list's button for the payment leads. */
async function button(payment: string, session = staff()) {
  const html = renderToStaticMarkup(await LegacyPaymentsList({ session, v3: true, returnTo: "/m/payments/list", panelLinks: paymentPanelLinks }));
  assert.doesNotMatch(html, /<button[^>]*data-testid="confirm-payment"/);
  const href = [...html.matchAll(/href="(\/m\/payments\?[^"]*)"/g)].map(([, href]) => href.replaceAll("&amp;", "&")).find(href => href.endsWith(`&confirm=${payment}`));
  return href ?? assert.fail("not in the list");
}
/** The page behind the address, then the fields the panel's 「確認已繳款」 sends. */
async function panel(href: string, session = staff()) {
  const query = Object.fromEntries(new URL(href, "http://127.0.0.1").searchParams);
  const page = await readMoneyPage(session, query), read = await brandPayConfirm(session, query.confirm);
  const html = renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never },
    React.createElement(PayConfirmDrawer, { session, panel: read, closeHref: "/m/payments?", retryHref: "/m/payments?", returnTo: "/m/payments?", action: async () => {} })));
  const field = (name: string) => html.match(new RegExp(`name="${name}" value="([^"]*)"`))?.[1].replaceAll("&amp;", "&");
  return { page, read, html, send: () => confirmPayment(session, field("paymentId")!, { source: "staff_ui", confirmPanel: true, confirmPlan: field("confirmPlan"),
    proxyOwnerConfirmed: field("proxyOwnerConfirmed") === "true", ...(field("proxyOwnerContactId") ? { proxyOwnerContactId: field("proxyOwnerContactId") } : {}) }) };
}
const status = async (payment: string) => (await h.db.query("SELECT status::text FROM payments WHERE id=$1", [payment])).rows[0].status;

test("a payment of an old month opens that month, for everyone who may confirm", async () => {
  const f = await reported("2026-02");
  for (const role of ["admin", "manager", "accountant"] as const) assert.equal(await button(f.payment, staff(role)), `/m/payments?month=2026-02&tab=yours&confirm=${f.payment}`, role);
  const p = await panel(await button(f.payment, staff("accountant")), staff("accountant"));
  assert.equal(p.page.month, "2026-02");
  assert.ok(p.page.reports.state === "ready" && p.page.reports.attached.some(row => row.id === f.payment));
  assert.deepEqual(p.read.state === "ready" && p.read.plan?.bills.map(bill => bill.month), ["2026-02"]);
  await p.send();
  assert.equal(await status(f.payment), "confirmed");
});

test("a lease that has ended: the panel shows the bill and confirms it, whether or not the page lists ended leases", async () => {
  for (const on of [false, true]) {
    await flag("lease_end_invoices", on);
    const f = await reported("2026-03");
    await h.db.query("UPDATE leases SET status='ended', end_date='2026-03-31', moved_out_on='2026-03-31' WHERE id=$1", [f.lease]);
    const href = await button(f.payment);
    assert.equal(href, `/m/payments?${on ? "month=2026-03&" : ""}tab=yours&confirm=${f.payment}`);
    const p = await panel(href);
    assert.equal(p.page.month, on ? "2026-03" : today);
    assert.deepEqual(p.read.state === "ready" && p.read.plan?.bills.map(bill => bill.month), ["2026-03"]);
    await p.send();
    assert.equal(await status(f.payment), "confirmed");
  }
  await flag("lease_end_invoices", false);
});

test("a payment without any open bill: the running month, the panel without bills, and the same refusal as on the list", async () => {
  const f = await reported(null), p = await panel(await button(f.payment));
  assert.equal(p.page.month, today);
  assert.ok(p.read.state === "ready" && p.read.status === "submitted" && p.read.plan === undefined);
  const tooHigh = (error: unknown) => error instanceof FlowError && error.key === "errors.amountTooHigh";
  await assert.rejects(p.send(), tooHigh);
  await assert.rejects(confirmPayment(staff(), f.payment, { source: "staff_ui" }), tooHigh, "the list's own button today");
  assert.equal(await status(f.payment), "submitted");
});

test("a payment the owner collected: the panel names the owner and confirms for them", async () => {
  await flag("payment_results_v2", true);
  try {
    const f = await reported("2026-04");
    const owner = await insert("INSERT INTO contacts(org_id,is_owner,display_name) VALUES($1,true,'Synthetic owner')", [ORG_ID]);
    await h.db.query("INSERT INTO app.b010_lease_collectors(org_id,lease_id,collector,owner_contact_id) VALUES($1,$2,'owner',$3)", [ORG_ID, f.lease, owner]);
    const old = renderToStaticMarkup(await LegacyPaymentsList({ session: staff(), v3: true, returnTo: "/m/payments/list" }));
    assert.match(old, /data-testid="proxy-owner-confirm"/, "switch OFF: the box on the list");
    const p = await panel(await button(f.payment));
    assert.match(p.html, /Synthetic owner/);
    await p.send();
    assert.equal(await status(f.payment), "confirmed");
    assert.deepEqual((await h.db.query("SELECT confirmed_via, on_behalf_of_owner_contact_id::text AS owner FROM app.b010_payment_confirmations WHERE payment_id=$1", [f.payment])).rows, [{ confirmed_via: "staff_proxy", owner }]);
  } finally { await flag("payment_results_v2", false); }
});

test("4.0's pages: the reports that wait come first however old they are, nothing is listed twice or left out, and another company's payments are never there", async () => {
  // One old report and then more confirmed payments than a page holds: today's list of the newest 40 doesn't show the report.
  const old = await reported("2026-01"), before = (await h.db.query("SELECT id::text FROM payments WHERE org_id=$1 AND status='submitted'", [ORG_ID])).rows.map(row => row.id as string);
  await h.db.query(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by,rejected_reason,created_at)
    SELECT org_id,property_id,lease_id,payer_contact_id,currency,100+n,paid_on,method,'rejected',source,submitted_by,'synthetic','2027-01-01T00:00:00Z'::timestamptz + (n/3)*interval '1 minute'
    FROM payments, generate_series(1,45) n WHERE id=$1`, [old.payment]);
  const total = (await h.db.query("SELECT count(*)::int AS n FROM payments WHERE org_id=$1", [ORG_ID])).rows[0].n as number;
  assert.ok(!(await listPayments(staff())).some(row => row.id === old.payment));
  const first = await paymentListPage(staff(), 1), seen: string[] = [];
  assert.deepEqual([first.rows.length, first.waiting, first.page, first.last, first.picked], [PAYMENT_PAGE_SIZE, before.length, 1, Math.ceil(total / PAYMENT_PAGE_SIZE), null]);
  assert.deepEqual(first.rows.slice(0, before.length).map(row => row.id).sort(), [...before].sort()); assert.ok(first.rows.slice(before.length).every(row => row.status !== "submitted"));
  for (let page = 1; page <= first.last; page++) seen.push(...(await paymentListPage(staff(), page)).rows.map(row => row.id));
  assert.deepEqual([seen.length, new Set(seen).size], [total, total]);
  assert.equal((await paymentListPage(staff(), 9999)).page, first.last, "a page that is gone is the last one");
  // The same columns as today's list.
  const today40 = await listPayments(staff()), same = today40[0]; assert.deepEqual((await paymentListPage(staff(), 1, same.id)).picked, same);
  // The payment whose panel is open is found on another page too; one of another company is not.
  const far = seen[seen.length - 1]; assert.equal((await paymentListPage(staff(), 1, far)).picked?.id, far); assert.equal((await paymentListPage(staff(), 1, randomUUID())).picked, null);
  // A payment of a second company is in no page, and its address opens no panel.
  const second = randomUUID();
  await h.db.query("INSERT INTO organizations(id,name,country_code,default_currency,timezone) VALUES($1,'Second synthetic','TW','TWD','Asia/Taipei')", [second]);
  const elsewhere = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Elsewhere','TW','TWD','Asia/Taipei')", [second]);
  const unit = await insert("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'A','whole_unit')", [second, elsewhere]);
  const lease = await insert("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported','2025-01-01','TWD',1200000)", [second, elsewhere, unit]);
  const theirs = await insert("INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source) VALUES($1,$2,$3,'TWD',1200000,'2026-01-10','bank_transfer','submitted','tenant_portal')", [second, elsewhere, lease]);
  const after = await paymentListPage(staff(), 1, theirs); assert.deepEqual([after.picked, after.waiting, after.rows.some(row => row.id === theirs)], [null, before.length, false]);
  // The right to record money is asked for in the read itself, not only by the page's frame.
  await assert.rejects(paymentListPage({ ...staff(), role: "maintenance" }, 1), (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden");
});
