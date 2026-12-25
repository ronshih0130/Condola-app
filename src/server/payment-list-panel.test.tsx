import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { MoneyPage } from "../components/v3/m/money/money";
import { TodayPage } from "../components/v3/m/today/today";
import { makeT } from "../i18n";
import type { TodayTurns } from "../lib/b3-today";
import type { MoneyMonthBill, MoneyMonthReport } from "./b3-money-month";
import * as format from "./format";
import { paymentPanelLinks } from "./payment-panel-links";
import * as perms from "./perms";
import type { Session } from "./types";

// With daily_ops_pay_confirm ON every way to 確認已繳款 leads to the panel that shows the bills. OFF and 2.0 are as before.
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const session: Session = { kind: "staff", role: "admin", orgId: id(1), liveOrgId: id(1), userId: id(2), sessionId: id(3), name: "Synthetic", email: "fixture@example.invalid", locale: "zh-TW", environment: "live", calendar: "gregorian", leaseId: null };
const requireHere = createRequire(import.meta.url);
function compile(file: string, mocks: Record<string, unknown>) {
  const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } });
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", outputText)((name: string) => name.startsWith("react") ? requireHere(name) : mocks[name] ?? assert.fail(`Unmocked: ${name}`), exports);
  return exports;
}
const payment = (n: number, status = "submitted") => ({ id: id(n), tenant: `Tenant ${n}`, place: "Property", paid_on: "2026-12-10", last5: "12345", amount: "1200000", currency: "TWD", status });
/** /m/payments/list itself, with its rows, switches and months given here. */
async function list({ v3 = true, panel = true, role = "admin" as Session["role"], months = async () => new Map<string, string>(), owned = [] as string[] } = {}) {
  const calls: string[] = [];
  const mocks: Record<string, unknown> = {
    "@/components/link": { default: ({ children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => <a {...props}>{children}</a> },
    "@/components/management-empty-state": { ManagementEmptyState: () => null }, "@/i18n": { makeT }, "@/components/proxy-owner-confirm": { ProxyOwnerConfirmField: () => <b>代屋主</b> },
    "@/components/ui": { PageHeader: () => null, ErrorBanner: () => null, statusClass: (s: string) => s, statusKey: () => "i_status" },
    "@/server/auth-actions": { actionReversePayment: action }, "@/server/actions": { actionConfirmPayment: action, actionRejectPayment: action }, "@/server/format": format, "@/server/perms": perms,
    "@/server/payment-request-status": { ownerCollectedPaymentIds: async () => { calls.push("owned"); return new Set(owned); } },
    "@/server/queries": { listPayments: async () => [payment(11), payment(12), payment(13, "confirmed"), payment(14, "withdrawn")] },
    "@/server/sandbox-data": { displaySampleName: (name: string) => name }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => v3 }, "@/server/consent-gate": { requireCurrentConsent: async () => {} },
    "@/server/session": { getSession: async () => ({ ...session, role }) }, "@/server/b057-daily-ops-flags": { dailyOpsPayConfirmEnabledForOrg: async () => { calls.push("switch"); return panel; } },
    "@/components/recorded-row": { recordedStep: () => undefined }, "@/components/v4/payment-list-route": {}, "@/server/brand-v4": { pageBrandV4: async () => false }, "@/server/b169-reject": {}, "@/server/waiting-report-rows": { recordedReportIds: async () => new Set() },
    "@/server/payment-panel-links": { paymentPanelLinks: (s: Session, ids: string[]) => { calls.push(ids.join()); return paymentPanelLinks(s, ids, { months }); } },
  };
  mocks["@/components/legacy-payments-list"] = compile("src/components/legacy-payments-list.tsx", mocks);
  const Page = compile("src/app/m/payments/list/page.tsx", mocks).default as (props: unknown) => Promise<React.ReactElement>;
  const tree = await Page({ searchParams: Promise.resolve({}) });
  return { html: renderToStaticMarkup(tree), calls };
}
const action = async () => {};
/** Forms that confirm a payment at once: one payment, no reason to type, not sent by the panel. */
const direct = (html: string) => [...html.matchAll(/<form[\s\S]*?<\/form>/g)].filter(([form]) => form.includes('name="paymentId"') && !form.includes('name="reason"') && !form.includes('name="confirmPanel"')).length;
const links = (html: string) => [...html.matchAll(/<a [^>]*href="([^"]*)"[^>]*data-testid="confirm-payment"[^>]*>([^<]*)</g)].map(([, href, label]) => [href.replaceAll("&amp;", "&"), label]);

test("switch ON: the list's button opens the panel, on the month the payment belongs to, or the running month", async () => {
  const { html, calls } = await list({ months: async () => new Map([[id(11), "2026-10"]]), owned: [id(12)] });
  assert.deepEqual(links(html), [[`/m/payments?month=2026-10&tab=yours&confirm=${id(11)}`, "確認已繳款"], [`/m/payments?tab=yours&confirm=${id(12)}`, "確認已繳款"]]);
  assert.equal(direct(html), 0);
  assert.equal(html.match(/name="reason"/g)?.length, 3, "rejecting two and reversing one, with a reason, stay here");
  assert.doesNotMatch(html, /代屋主/, "the panel asks for it");
  assert.deepEqual(calls, ["switch", `${id(11)},${id(12)}`], "only the waiting ones");
});
test("switch ON: the month can't be read: the panel still opens", async () => {
  const { html } = await list({ months: async () => { throw new Error("synthetic"); } });
  assert.deepEqual(links(html).map(([href]) => href), [11, 12].map(n => `/m/payments?tab=yours&confirm=${id(n)}`));
});
test("switch OFF, and 2.0: the direct button, its 代屋主 box, and no new read", async () => {
  for (const v3 of [true, false]) {
    const { html, calls } = await list({ v3, panel: false, owned: [id(12)] });
    assert.deepEqual(links(html), []);
    assert.equal(direct(html), 2);
    assert.equal(html.match(/代屋主/g)?.length, 1);
    assert.deepEqual(calls, v3 ? ["switch", "owned"] : ["owned"]);
  }
});

const bill = (n: number, status: MoneyMonthBill["status"]): MoneyMonthBill => ({ leaseId: id(n), status, month: "2026-12", place: "Property", tenantName: `Tenant ${n}`, currency: "TWD", dueDate: "2026-12-05", propertyToday: "2026-12-22",
  totalMinor: "1200000", confirmedMinor: "0", remainingMinor: "1200000", billInvoiceId: null } as unknown as MoneyMonthBill);
const report = (n: number, lease: number): MoneyMonthReport => ({ id: id(n), leaseId: id(lease), place: "Property", tenantName: `Tenant ${lease}`, amountMinor: "1200000", currency: "TWD", paidOn: "2026-12-10", submittedAt: "2026-12-10T04:00:00Z",
  source: "tenant_portal", bankTransactionId: null, billRows: lease === 21 ? [{ leaseId: id(21), month: "2026-12" }] : [] } as unknown as MoneyMonthReport);
const money = (payConfirm: boolean, tab: "all" | "yours" | "needs_reported") => renderToStaticMarkup(<MoneyPage session={session} month="2026-12" tab={tab} {...(payConfirm ? { payConfirm } : {})}
  bills={{ state: "ready", month: "2026-12", today: "2026-12-22", timezone: "Asia/Taipei", population: "rent_roll_active_unarchived", counts: { all: 2, paid: 0, reported: 1, overdue: 1, due_today: 0, future: 0 }, filteredCount: 2, totals: [],
    outstanding: { leaseCount: 2, currencies: [] }, rows: [bill(21, "reported"), bill(22, "overdue")], nextCursor: null }}
  reports={{ state: "ready", month: "2026-12", today: "2026-12-22", timezone: "Asia/Taipei", yourTurn: 2, attachedCount: 1, otherCount: 1, otherScope: "all_pending", attached: [report(31, 21)], other: [report(32, 23)], nextCursor: null }} />);
const today = () => {
  const turn = (n: number, only: boolean) => ({ id: id(n), rule: "P1", holder: "manager", step: "confirm_payment", since: "2026-12-10T00:00:00Z", sinceExact: true, timezone: "Asia/Taipei", amountMinor: 1200000, currency: "TWD", paidOn: "2026-12-10",
    leaseId: id(n + 10), place: "Property", tenantName: "Synthetic", bill: { month: "2026-12", only } });
  const turns = { payments: { state: "ready", counts: [{ holder: "manager", step: "confirm_payment", count: 2 }], yourTurn: 2, mine: [turn(41, true), turn(42, false)], others: [] }, rentals: { state: "ready", counts: { vacant: 0, renewalAsk: 0, earlyVacancy: 0 }, mine: [] },
    overdue: { state: "ready", count: 0, others: [] }, roomUnits: {} } as unknown as TodayTurns;
  return renderToStaticMarkup(<TodayPage session={session} turns={turns} monthly={{ rows: [], month: 12, defaultCurrency: "TWD" }} query={{}} />);
};
test("switch ON: nothing on 收租, the list or 今天 confirms a payment without the panel", async () => {
  for (const tab of ["all", "yours", "needs_reported"] as const) {
    assert.equal(direct(money(true, tab)), 0, tab);
    assert.ok(money(true, tab).includes(`confirm=${id(31)}`), tab);
    assert.ok(direct(money(false, tab)) > 0, `${tab}: OFF has the direct button, so this test would see one`);
  }
  assert.equal(direct((await list()).html), 0);
  const html = today();
  assert.equal(direct(html), 0);
  assert.ok(html.includes(`confirm=${id(41)}`));
  // A new place that uses the action has to be added to this test.
  const code = (file: string) => readFileSync(`src/${file}`, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, "");
  const users = readdirSync("src", { recursive: true, encoding: "utf8" }).filter(file => /\.tsx?$/.test(file) && !/\.test\.|fixtures/.test(file) && /\bactionConfirmPayment\b/.test(code(file)));
  assert.deepEqual(users.sort(), ["components/legacy-payments-list.tsx", "components/v3/m/money/money.tsx", "components/v3/m/money/page.tsx", "server/actions.ts"]);
});
