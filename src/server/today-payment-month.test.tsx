import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { TodayPage } from "../components/v3/m/today/today";
import { todayRowHref, type TodayTurns } from "../lib/b3-today";
import { sessionLanding } from "./b064-notification-landing";
import type { PaymentTurnMatter } from "./b3-payment-turns";
import type { CenterOpened } from "./notification-center";
import type { Session } from "./types";

// 今天 payment rows (MGT-125, MGT-126) and the bell (PLT-43-AC8) open the month the money page lists the bill under.
// Every fixture is January's bill, due and paid in December.
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const REPORT = id(1), LEASE = id(2), OLD = id(3);
const staff = (role: Session["role"]): Session => ({ kind: "staff", role, orgId: id(9), liveOrgId: id(9), userId: id(8), sessionId: id(7), name: "Synthetic",
  email: "", locale: "zh-TW", environment: "live", calendar: "gregorian", leaseId: null });
const report = (bill: PaymentTurnMatter["bill"], waiting = false): PaymentTurnMatter => ({ id: REPORT, rule: waiting ? "P2" : "P1", holder: waiting ? "tenant" : "manager",
  step: waiting ? "re_report" : "confirm_payment", since: "2026-12-22T00:00:00Z", sinceExact: !waiting, timezone: "Asia/Taipei", amountMinor: 1200000, currency: "TWD",
  paidOn: "2026-12-22", leaseId: LEASE, place: "Road 3F", tenantName: "Synthetic A", bill });
/** The link of the one payment row, as 今天 renders it for this viewer. */
function rowLink(row: PaymentTurnMatter, role: Session["role"] = "manager") {
  const mine = row.holder === "manager";
  const turns: TodayTurns = { payments: { state: "ready", counts: [{ holder: row.holder, step: row.step, count: 1 }], yourTurn: mine ? 1 : 0,
    mine: mine ? [row] : [], others: mine ? [] : [row] }, rentals: { state: "off" }, overdue: { state: "off" }, roomUnits: {} };
  const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} } as never;
  const html = renderToStaticMarkup(<AppRouterContext.Provider value={router}><TodayPage session={staff(role)} turns={turns} query={{}} now={new Date("2026-12-22T04:00:00Z")} /></AppRouterContext.Provider>);
  const links = [...html.matchAll(/href="(\/m\/payments[^"]*)"/g)].map(m => m[1].replaceAll("&amp;", "&"));
  assert.equal(links.length, 1);
  return links[0];
}
const january = { month: "2027-01", only: true };
const JANUARY = `/m/payments?month=2027-01&tab=all&bill=${LEASE}#bill-${LEASE}`;

test("確認已繳款: January's bill reported in December opens January with the confirm panel", () => {
  for (const role of ["admin", "manager", "accountant"] as const)
    assert.equal(rowLink(report(january), role), `/m/payments?month=2027-01&tab=yours&confirm=${REPORT}`, role);
});

test("without pay.record the row opens the bill's month and no confirm panel", () => {
  assert.equal(rowLink(report(january), "maintenance"), JANUARY);
  assert.equal(todayRowHref({ type: "payment", row: report(january) }, {}), JANUARY, "a caller that does not say so gets no panel");
});

test("a report larger than its bill opens the bill's month without the confirm panel", () => {
  assert.equal(rowLink(report({ month: "2027-01", only: false })), JANUARY);
});

test("重新回報: the waiting-for-tenant row opens the bill's month, never a confirm panel", () => {
  assert.equal(rowLink(report(january, true)), JANUARY);
});

test("a report with no known bill month is not given one from its dates", () => {
  assert.equal(rowLink(report(null)), "/m/payments?tab=yours");
  assert.equal(rowLink(report(undefined)), "/m/payments?tab=yours");
});

/** Every link 今天 renders for these sources. */
function links(turns: Partial<TodayTurns>) {
  const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} } as never;
  const all: TodayTurns = { payments: { state: "off" }, rentals: { state: "off" }, overdue: { state: "off" }, roomUnits: {}, ...turns };
  const html = renderToStaticMarkup(<AppRouterContext.Provider value={router}><TodayPage session={staff("manager")} turns={all} query={{}} now={new Date("2026-12-22T04:00:00Z")} /></AppRouterContext.Provider>);
  return [...html.matchAll(/href="(\/m\/(?:payments|rent|messages)[^"]*)"/g)].map(m => m[1].replaceAll("&amp;", "&"));
}
test("逾期未繳 opens the oldest overdue bill's own month at its row, not the current month or the due date's", () => {
  const overdue = { leaseId: LEASE, currency: "TWD", amountMinor: "1200000", oldestDueDate: "2026-10-29", oldestMonth: 11, oldestPeriod: "2026-11", singleRentInvoice: true,
    dayNumber: 54, tenantName: "Synthetic A", place: "Road 3F", reminderCount: null };
  assert.deepEqual(links({ overdue: { state: "ready", count: 1, others: [overdue] } }), [`/m/payments?month=2026-11&tab=all&bill=${LEASE}#bill-${LEASE}`]);
});
test("待你回覆 opens the conversation when one waits; several stay one row that opens the list (MGT-148-AC2)", () => {
  const oldest = "2026-12-21T00:00:00Z";
  assert.deepEqual(links({ reply: { state: "ready", threads: 1, oldest, onlyThread: id(5) } }), [`/m/messages/${id(5)}`]);
  assert.deepEqual(links({ reply: { state: "ready", threads: 3, oldest } }), ["/m/messages"]);
});

const opened = (kind: CenterOpened["item"]["kind"]): CenterOpened => ({
  item: { recipient_id: id(6), kind, occurred_at: "2026-12-22 19:00:00+08", read_at: "2026-12-22 20:00:00+08", place: "P", unit_label: null, org_timezone: "Asia/Taipei" },
  // What the gateway returns for a report with no allocation: the month it was paid, and no lease.
  destination: { kind: "payment", ref: OLD, lease: null, unit: null, room: null, property: null, month: "2026-12" } });

test("bell 租客已修改回報 opens the bill's month at its row, not the month the tenant paid", async () => {
  const asked: string[][] = [];
  const landing = await sessionLanding(staff("manager"), opened("payment_report_edited"), {
    billCursor: async (month, lease) => { asked.push([month, lease]); return { found: true }; },
    reportBill: async ref => { asked.push([ref]); return { lease: LEASE, month: "2027-01" }; } });
  assert.deepEqual(asked, [[OLD], ["2027-01", LEASE]]);
  assert.match(landing.location, /^\/m\/payments\?month=2027-01&tab=all&via=n&/);
  assert.ok(landing.location.endsWith(`&bill=${LEASE}`));
});

test("bell: no pending bill, a refusal, or another kind keeps the gateway's month", async () => {
  const billCursor = async () => ({ found: false });
  for (const reportBill of [async () => null, async () => { throw new Error("refused"); }])
    assert.match((await sessionLanding(staff("manager"), opened("payment_report_edited"), { billCursor, reportBill })).location, /^\/m\/payments\?month=2026-12&tab=all&via=n&/);
  const other = await sessionLanding(staff("manager"), opened("payment_confirmed"), { billCursor, reportBill: async () => assert.fail("only an edited report is looked up") });
  assert.match(other.location, /^\/m\/payments\?month=2026-12&tab=all&via=n&/);
});
