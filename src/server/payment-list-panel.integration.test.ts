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
import { changeTenantReport } from "./b117-report-change";
import { buildStoredConsent } from "./consent";
import { confirmPayment } from "./domain";
import { FlowError } from "./errors";
import { readMoneyPage } from "./money-page";
import { paymentPanelLinks } from "./payment-panel-links";
import { PAYMENT_PAGE_SIZE, paymentListPage, type PaymentListPage } from "./payment-list-page";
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

/** All pages from the first one on, by their own links; `between` runs after the first page was read. */
async function pages(between?: (first: PaymentListPage) => Promise<void>) {
  const all = [await paymentListPage(staff(), null)]; await between?.(all[0]);
  while (all[all.length - 1].next) all.push(await paymentListPage(staff(), all[all.length - 1].next));
  return all;
}
const ids = (all: PaymentListPage[]) => all.flatMap(page => page.rows.map(row => row.id));
const waitingNow = async () => (await h.db.query("SELECT id::text FROM payments WHERE org_id=$1 AND source='tenant_portal' AND status='submitted' ORDER BY created_at DESC,id DESC", [ORG_ID])).rows.map(row => row.id as string);
const total = async () => (await h.db.query("SELECT count(*)::int AS n FROM payments WHERE org_id=$1", [ORG_ID])).rows[0].n as number;
/** Copies of one payment, three at each moment; `payer`: another one of the lease's people. */
const copies = (payment: string, n: number, status: "submitted" | "rejected", from: string, payer: string | null = null) => h.db.query(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by,rejected_reason,created_at,updated_at)
  SELECT org_id,property_id,lease_id,coalesce($5::uuid,payer_contact_id),currency,100+n,paid_on,method,$3::payment_status,source,submitted_by,'synthetic',$4::timestamptz+(n/3)*interval '1 minute',$4::timestamptz+(n/3)*interval '1 minute'
  FROM payments, generate_series(1,$2::int) n WHERE id=$1`, [payment, n, status, from, payer]);

test("4.0's pages: waiting reports first however old they are, then newest first; three at one moment are neither listed twice nor left out", async () => {
  // One old report and then more answered payments than a page holds: today's list of the newest 40 doesn't show the report.
  const old = await reported("2026-01"); await h.db.query("UPDATE payments SET created_at='2025-01-01' WHERE id=$1", [old.payment]);
  await copies(old.payment, 95, "rejected", "2026-02-01");
  assert.ok(!(await listPayments(staff())).some(row => row.id === old.payment));
  const all = await pages(), waits = await waitingNow(), seen = ids(all), count = await total();
  assert.deepEqual([all[0].rows.length, all[0].waiting, all[0].here, all[0].previous], [PAYMENT_PAGE_SIZE, waits.length, null, null]);
  assert.deepEqual(all[0].rows.slice(0, waits.length).map(row => row.id), waits); assert.ok(waits.includes(old.payment));
  assert.deepEqual([seen.length, new Set(seen).size, all.length], [count, count, Math.ceil(count / PAYMENT_PAGE_SIZE)]);
  assert.deepEqual(seen.slice(waits.length), (await h.db.query("SELECT id::text FROM payments WHERE org_id=$1 AND status<>'submitted' ORDER BY created_at DESC,id DESC", [ORG_ID])).rows.map(row => row.id));
  // Back again: the same pages.
  const second = await paymentListPage(staff(), all[2].previous); assert.deepEqual(second.rows.map(row => row.id), all[1].rows.map(row => row.id));
  assert.deepEqual((await paymentListPage(staff(), second.previous)).rows.map(row => row.id), all[0].rows.map(row => row.id)); assert.deepEqual((await paymentListPage(staff(), second.next)).rows.map(row => row.id), all[2].rows.map(row => row.id));
  // The same columns as today's list; the payment whose panel is open is found on another page too.
  const same = (await listPayments(staff()))[0], last = seen[seen.length - 1]; assert.deepEqual((await paymentListPage(staff(), null, same.id)).picked, same);
  assert.equal((await paymentListPage(staff(), null, last)).picked?.id, last); assert.equal((await paymentListPage(staff(), null, randomUUID())).picked, null);
  await assert.rejects(paymentListPage({ ...staff(), role: "maintenance" }, null), (error: unknown) => error instanceof FlowError && error.key === "errors.forbidden");
});

test("4.0's pages: reports answered and money recorded after the first page was opened: no entry twice, none left out", async () => {
  // The copies are reports of the seeded tenant, who can withdraw them.
  const f = await reported("2026-05"), me = (await h.db.query("SELECT id::text FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant", [ORG_ID, USERS.tenant])).rows[0].id as string;
  const tenant: Session = { ...staff(), userId: USERS.tenant, sessionId: h.sessions.tenant, kind: "tenant", role: null };
  await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID, f.lease, me]);
  await copies(f.payment, 60, "submitted", "2026-03-01", me); await flag("tenant_report_edit", true);
  const waits = await waitingNow(), count = await total(), shown = waits[3], later = waits[50]; let added = "";
  const all = await pages(async first => {
    assert.ok(first.rows.some(row => row.id === shown) && !first.rows.some(row => row.id === later) && first.rows.every(row => row.status === "submitted"));
    // One of the first page and one of the second are answered in each way there is, and the last one of the page too: the next page starts there.
    for (const id of [shown, later]) await h.db.query("UPDATE payments SET status='confirmed',confirmed_by=$2,confirmed_at=now() WHERE id=$1", [id, USERS.admin]);
    for (const id of [waits[4], waits[51]]) await h.db.query("UPDATE payments SET status='rejected',rejected_reason='synthetic' WHERE id=$1", [id]);
    for (const paymentId of [waits[30], waits[52], first.next!.id]) await changeTenantReport(tenant, { kind: "withdraw", paymentId, requestId: randomUUID() });
    added = (await reported("2026-06")).payment;
  });
  const seen = ids(all).filter(id => id !== added); assert.deepEqual([seen.length, new Set(seen).size], [count, count]);
  assert.equal(all[1].rows.find(row => row.id === later)?.status, "confirmed", "the status is the one of now"); assert.equal(all[1].waiting, waits.length - 7 + 1);
  assert.deepEqual((await paymentListPage(staff(), null)).rows.slice(0, 40).map(row => row.id), (await waitingNow()).slice(0, 40), "opened again, the first page is in the order of now");
});

test("4.0's pages: a page mark that is wrong, old or of another company is the first page", async () => {
  const first = await paymentListPage(staff(), null), next = first.next!, list = (page: PaymentListPage) => [page.here, page.rows.map(row => row.id)];
  // A payment of a second company is in no page, and its address opens no panel.
  const second = randomUUID();
  await h.db.query("INSERT INTO organizations(id,name,country_code,default_currency,timezone) VALUES($1,'Second synthetic','TW','TWD','Asia/Taipei')", [second]);
  const elsewhere = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Elsewhere','TW','TWD','Asia/Taipei')", [second]);
  const unit = await insert("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'A','whole_unit')", [second, elsewhere]);
  const lease = await insert("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported','2025-01-01','TWD',1200000)", [second, elsewhere, unit]);
  const theirs = await insert("INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source) VALUES($1,$2,$3,'TWD',1200000,'2026-01-10','bank_transfer','submitted','tenant_portal')", [second, elsewhere, lease]);
  for (const mark of [{ ...next, id: theirs }, { ...next, id: randomUUID() }, { ...next, way: "before" as const, id: theirs }, { ...next, at: "9999999999999999" }, { ...next, at: String(BigInt(next.at) - BigInt(2 * 86_400e6)).padStart(16, "0") }, { ...next, way: "before" as const, id: first.rows[2].id }])
    assert.deepEqual(list(await paymentListPage(staff(), mark)), [null, first.rows.map(row => row.id)]);
  const after = await paymentListPage(staff(), null, theirs); assert.deepEqual([after.picked, after.waiting], [null, first.waiting]);
  assert.ok(!ids(await pages()).includes(theirs));
});
