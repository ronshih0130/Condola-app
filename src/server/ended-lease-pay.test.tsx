import assert from "node:assert/strict";
import test from "node:test";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TenantPayState, type TenantPayMode } from "../components/v3/tenant/pay";
import { TenantPayV4 } from "../components/v4/tenant-pay";
import { endedLeaseHome, tenantPayHome } from "../lib/tenant-pay-home";
import { tenantPayView, type TenantPayView } from "./b090-tenant-pay";
import type { TenantHomeBill } from "./b090-tenant-home-rules";
import { tenantHomeFacts } from "./b090-tenant-home-rules";
import type { TenantPaymentHistory } from "./tenant-payment-history";
import type { Session } from "./types";

// TEN-59-AC1: the payment page of an ended lease. Its links and forms lead back to it, never to 繳款 of the current lease.
(globalThis as { React?: typeof React }).React = React;
const LEASE = "00000000-0000-4000-8000-0000000000a1", REPORT = "00000000-0000-4000-8000-0000000000b1", HOME = `/t/history/${LEASE}`;
type Ready = Extract<TenantPayView, { state: "ready" }>;
const session = { kind: "tenant", locale: "zh-TW", userId: "u", orgId: "o" } as Session;

async function view(ended: boolean, { balance = 100000, pending = 0, canReReport = false } = {}) {
  const asked: unknown[] = [], accounts: string[] = [];
  const bill: TenantHomeBill = { state: balance ? "due" : "paid", currency: "TWD", paidMinor: 0, balanceMinor: balance, overdue: false };
  const facts = tenantHomeFacts(balance ? [{ status: "open", balance, dueOn: "2026-11-05", periodStart: "2026-11-01" }] : [], "2026-11-05", pending);
  const result = await tenantPayView(session, LEASE, {
    read: async (...args: unknown[]) => { asked.push(args.slice(1)); return { state: "ready" as const, bill, facts, redo: false,
      pay: { today: "2026-11-05", lastLast5: null, months: [], olderMonths: false, redoReason: canReReport ? "Synthetic reason" : null, billMonths: [], ...(ended ? { canReReport } : {}),
        ownPending: pending ? [{ id: REPORT, amountMinor: pending, currency: "TWD", paidOn: "2026-11-04", last5: "12345", reference: null }] : [] } } as never; },
    history: async (_s: Session, _l: string, options: unknown): Promise<TenantPaymentHistory> => { asked.push(options); return {
      state: "ready", lease: { id: LEASE, status: ended ? "ended" : "active", currency: "TWD", canReport: !ended && balance > 0, legacyPayeeVisible: !ended && balance > 0 },
      bill: { ...bill, pending: !!pending, lines: [] }, monthlyDue: [], reports: [], nextCursor: null, turn: { waiting: null, reReport: false } } as never; },
    payee: async (_s: Session, lease: string) => { accounts.push(lease); return { enabled: true, last5: null,
      account: { id: "a", holder_name: "示範物業", bank_name: "示範銀行", bank_code: "000", branch_code: null, account_number: "000000000000", owner_contact_id: null, details: {} } } as never; },
    switches: async () => ({ edit: true, ownerConfirms: false }),
  } as never, ended);
  assert.equal(result.state, "ready");
  return { view: result as Ready, asked, accounts };
}
const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never;
const html = (node: React.ReactNode) => renderToStaticMarkup(<AppRouterContext.Provider value={router}>{node}</AppRouterContext.Provider>);
const owner = { userId: "u", orgId: "o", leaseId: LEASE }, change = { edit: async () => {}, withdraw: async () => {} };
const mode = (extra: Partial<TenantPayMode> = {}): TenantPayMode => ({ report: false, errorKey: undefined, renderId: "r1", ...extra });
const v3 = (v: TenantPayView, m = mode()) => html(<TenantPayState view={v} locale="zh-TW" place="示範物業 A" company="示範物業" brand="租多啦" owner={owner} mode={m}
  action={async () => {}} change={change} screenshots={false} existingScreenshot={false} legacy={null} anchorMonth={undefined} />);

test("TEN-59-AC1 the ended lease's own page is the only place a form can name", () => {
  const form = (value?: string) => { const f = new FormData(); if (value !== undefined) f.set("endedLease", value); return f; };
  assert.equal(endedLeaseHome(LEASE.toUpperCase()), HOME);
  assert.equal(tenantPayHome(form(LEASE)), HOME); assert.equal(tenantPayHome(form(LEASE.toUpperCase())), HOME);
  for (const value of [undefined, "", "x", "//example.test", `${LEASE}/../x`, `${LEASE}?a=b`, "../pay"]) assert.equal(tenantPayHome(form(value)), "/t/pay");
});

test("TEN-59-AC1 an open bill decides the account and the form of an ended lease", async () => {
  const open = await view(true);
  assert.deepEqual(open.asked, [[LEASE, true], { view: "ended", turn: true }]);
  assert.deepEqual([open.view.pay.canReport, open.view.account?.kind, open.view.home], [true, "account", HOME]);
  const paid = await view(true, { balance: 0 });
  assert.deepEqual([paid.view.pay.canReport, paid.view.account, paid.accounts], [false, null, []], "the account isn't read either");
  const reported = await view(true, { pending: 100000 });
  assert.deepEqual([reported.view.pay.canReport, reported.view.account?.kind], [false, "account"]);
  assert.ok((await view(true, { canReReport: true })).view.redo, "a refused report can be sent again"); assert.equal((await view(true)).view.redo, null);
  // The payment page of a current lease asks and answers as before.
  const current = await view(false);
  assert.deepEqual(current.asked, [[LEASE], { view: "current", turn: true }]); assert.equal("home" in current.view, false);
});

test("TEN-59-AC1 every link and form of the ended lease's page stays with it", async () => {
  const back = `name="endedLease" value="${LEASE}"`;
  const due = (await view(true)).view, waiting = (await view(true, { pending: 40000 })).view;
  const pages = { page: v3(due), form: v3(due, mode({ report: true })), waiting: v3(waiting), edit: v3(waiting, mode({ edit: REPORT })), withdraw: v3(waiting, mode({ withdraw: REPORT })),
    error: v3({ state: "error", home: HOME } as TenantPayView) };
  for (const [name, markup] of Object.entries(pages)) { assert.ok(!markup.includes("/t/pay"), name); assert.ok(markup.includes(HOME), name); }
  for (const name of ["form", "edit", "withdraw"] as const) assert.ok(pages[name].includes(back), name);
  assert.ok(pages.waiting.includes(`${HOME}?edit=${REPORT}`) && pages.waiting.includes(`${HOME}?withdraw=${REPORT}`));
  // Brand 4.0: the same page, with its own sheets for the report, 「修改」 and 「撤回」.
  const v4 = (v: Ready, m = mode()) => html(<TenantPayV4 view={v} locale="zh-TW" company="示範物業" brand="租多啦" owner={owner} mode={m} action={async () => {}} change={change} screenshots={false} />);
  const newer = { page: v4(due), form: v4(due, mode({ report: true })), waiting: v4(waiting), edit: v4(waiting, mode({ edit: REPORT })), withdraw: v4(waiting, mode({ withdraw: REPORT })),
    failed: v4(waiting, mode({ withdraw: REPORT, errorKey: "errors.generic" })), account: v4({ ...due, account: { kind: "error" } } as never) };
  for (const [name, markup] of Object.entries(newer)) { assert.ok(!markup.includes("/t/pay"), `4.0 ${name}`); assert.ok(markup.includes(HOME), `4.0 ${name}`); assert.equal(markup.includes(back), ["form", "edit", "withdraw", "failed"].includes(name), `4.0 ${name}`); }
  assert.ok(newer.waiting.includes(`${HOME}?edit=${REPORT}`) && newer.waiting.includes(`${HOME}?withdraw=${REPORT}`));
  // 繳款 names no ended lease.
  const current = (await view(false)).view;
  for (const m of [mode(), mode({ report: true })]) { const markup = v3(current, m); assert.ok(markup.includes("/t/pay") && !markup.includes("endedLease") && !markup.includes("/t/history")); }
  for (const m of [mode(), mode({ report: true })]) { const markup = v4(current, m); assert.ok(markup.includes("/t/pay") && !markup.includes("endedLease") && !markup.includes("/t/history")); }
});
