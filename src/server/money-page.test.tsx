// F1 harness only (no assertion changed): page.tsx now routes ?error= through the real banner mapper.
import { moneyConfirmBannerError } from "../components/v3/m/money/confirm-panel";
import { normalizeStatusTags } from "./b131-render-fixtures";
import { WideStatus } from "../components/v3/m/wide-status";
// Spec-Change: 07-brand/brand-3.0-1113/data-components-spec.md §5 (PLT-58-AC4 D2 icons).
import { ResponsiveList } from "../components/v3/m/responsive-list";
import { MonthSwitch } from "../components/v3/month-switch";
import { moneyViews, renderFixture } from "./b131-render-fixtures";
import { billActionCell } from "../components/v3/m/money/action-cell";
import { WideMoneyTable } from "../components/v3/m/money/wide-money";
import { leaseEndUi, billName } from "../components/v3/m/money/lease-end";
import { parseRecordHistoryAfter } from "./b076-record-history";
import { BillHistoryLink, BillHistoryPanel } from "../components/v3/m/money/bill-history";
import assert from "node:assert/strict";
import { MoneyRejectFeedback, MoneyRejectReadResult } from "../components/v3/m/money/reject-feedback";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import postcss from "postcss";
import * as i18n from "../i18n";
import * as copy from "../i18n/lanes/brand-v3-money";
import * as brand from "../i18n/lanes/brand-v3";
import * as ownStatus from "../i18n/lanes/brand-v3-own-status";
import * as payConfirmCopy from "../i18n/lanes/brand-v3-pay-confirm";
import * as mgt169 from "../i18n/lanes/brand-v3-mgt169";
import * as mgt226 from "../i18n/lanes/brand-v3-mgt226";
import * as center from "../i18n/lanes/notification-center";
import * as format from "./format";
import * as perms from "./perms";
import { FlowError } from "./errors";
import { RoleAvatar } from "../components/v3/role-avatar";
import { CompletionCheck } from "../components/v3/completion-check";
import type { MoneyPage as View } from "../components/v3/m/money/money";
import type * as Model from "./money-page";
import type { MoneyMonthBills, MoneyMonthReports, MoneyMonthBill, MoneyMonthReport } from "./b3-money-month";
import { moneyMonthStatus } from "./b3-money-month";
import type { Session } from "./types";

const source = (file: string) => readFileSync(file, "utf8");
const requireHere = createRequire(import.meta.url);
function compile(text: string, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name === "next/link") name = "@/components/link"; // Historical source uses the original module.
    if (name in mocks) return mocks[name];
    if (["react", "react/jsx-runtime"].includes(name)) return requireHere(name);
    throw new Error(`Unmocked: ${name}`);
  }, exports);
  return exports;
}
const model = compile(source("src/server/money-page.ts"), {
  "./b3-money-month": {}, "./errors": { FlowError, logServerError: () => {} }, "./perms": perms, "./repair-rules": requireHere("./repair-rules"),
  // B-117: the change-line reader is only the default dependency; these tests pass their own readers.
  "./b117-money-lines": { moneyMonthChangeLines: async () => assert.fail("tests pass explicit readers") },
}) as typeof Model;
const session: Session = { kind: "staff", role: "admin", orgId: "org", liveOrgId: "org", userId: "user", sessionId: "session", name: "王怡君", email: "fixture@example.invalid", locale: "zh-TW", environment: "live", calendar: "gregorian", leaseId: null };
const confirm = async () => {};
const view = compile(source("src/components/v3/m/money/money.tsx"), {
  "../../month-switch": { MonthSwitch },
  "@/components/link": { __esModule: true, default: "a" }, "../../../../i18n": i18n,
  "../responsive-list": { ResponsiveList }, "./wide-money": { WideMoneyTable }, "./action-cell": { billActionCell }, "../../../../i18n/lanes/brand-v3-money": copy, "../../../../i18n/lanes/brand-v3": brand,
  "../../../../i18n/lanes/notification-center": center,
  "../../../../server/actions": { actionConfirmPayment: confirm }, "../../../../server/money-page": model,
  "../../../../server/perms": perms, "../../../../server/format": format, "../../../../server/sandbox-data": { displaySampleName: (name: string) => name },
  "../../../ui": { ErrorBanner: ({ error }: { error?: string }) => error ? <p>{error}</p> : null },
  "../../role-avatar": { RoleAvatar }, "../../completion-check": { CompletionCheck }, "../wide-status": { WideStatus },
  // MGT-169-AC3: the 來源 line and read recovery are flag-gated.
  "../../../../i18n/lanes/brand-v3-own-status": ownStatus, "../../../../i18n/lanes/brand-v3-pay-confirm": payConfirmCopy,
  "./reject-feedback": { MoneyRejectReadResult },
  "../../../../i18n/lanes/brand-v3-mgt169": mgt169, "../../../../i18n/lanes/brand-v3-mgt226": mgt226, "./rejected-toast": { RejectedToast: () => null }, "./screenshot": { ConfirmScreenshot: () => null }, "../status-tag": { ManagerStatusTag: ({ children }: { children?: React.ReactNode }) => children },
}).MoneyPage as typeof View;
function bill(status: MoneyMonthBill["status"], leaseId: string = status): MoneyMonthBill {
  return { leaseId, status, month: "2026-11", place: `Property ${leaseId}`, tenantName: `Tenant ${leaseId}`, currency: "TWD", dueDate: "2026-11-10", propertyToday: "2026-11-14", totalMinor: "3200000", confirmedMinor: status === "paid" ? "3200000" : "1000000", remainingMinor: status === "paid" ? "0" : "2200000" };
}
function report(id: string, other = false): MoneyMonthReport {
  return { id, leaseId: "reported", place: "Property reported", tenantName: "Tenant reported", amountMinor: "50000", currency: "TWD", paidOn: "2026-10-01", submittedAt: `2026-11-${id === "r1" ? "10" : "11"}T18:00:00Z`, source: "tenant_portal", bankTransactionId: null, proofFileId: null, billRows: other ? [] : [{ leaseId: "reported", month: "2026-11" }], attachment: other ? "other" : "oldest_unpaid" };
}
const bills: Extract<MoneyMonthBills, { state: "ready" }> = {
  state: "ready", month: "2026-11", today: "2026-11-14", timezone: "Asia/Taipei", population: "rent_roll_active_unarchived",
  counts: { all: 5, paid: 1, reported: 1, overdue: 1, due_today: 1, future: 1 }, filteredCount: 5, totals: [],
  outstanding: { leaseCount: 3, currencies: [{ currency: "TWD", amountMinor: "9000000", leaseCount: 3 }] },
  rows: [bill("overdue"), bill("reported"), bill("future"), bill("paid"), bill("due_today")], nextCursor: null,
};
const reports: Extract<MoneyMonthReports, { state: "ready" }> = {
  state: "ready", month: "2026-11", today: "2026-11-14", timezone: "Asia/Taipei", yourTurn: 3, attachedCount: 2, otherCount: 1, otherScope: "all_pending",
  attached: [report("r2"), report("r1")], other: [report("other", true)], nextCursor: null,
};
function render(extra: Partial<React.ComponentProps<typeof View>> = {}) {
  return renderToStaticMarkup(React.createElement(view, { session, month: "2026-11", tab: "all", bills, reports, ...extra }));
}
const deps = { bills: async () => bills as MoneyMonthBills, reports: async () => reports as MoneyMonthReports, now: () => new Date("2026-11-14T00:00:00Z") };

test("MGT-126: only the localized due date and label stay together, even without a tenant", () => {
  const html = render({ bills: { ...bills, rows: [bill("paid"), { ...bill("future"), tenantName: null }] } });
  const due = '<span class="v3-money-due-date">2026年11月10日 到期</span>';
  assert.ok(html.includes(`Tenant paid・${due}`));
  assert.ok(html.includes(`<span class="v3-money-sub">${due}</span>`));
  let wrap: string | undefined;
  postcss.parse(source("public/brand/v3/money.css")).walkRules('html[data-brand="v2"][data-brand-v3] .v3-money-due-date', rule => {
    rule.walkDecls("white-space", d => { wrap = d.value; });
  });
  assert.equal(wrap, "nowrap");
});

test("approved headline, remaining amount, outstanding, and all five tabs (counts use reader totals)", () => {
  for (const [tab, expected] of [["all", 5], ["yours", 1], ["overdue", 1], ["future", 1], ["paid", 1]] as const) {
    const html = render({ tab });
    assert.equal((html.match(/data-testid="money-bill"/g) ?? []).length, expected);
    assert.match(html, /11 月 5 筆應繳，1 筆已確認繳款。/);
    // Spec-Change: MGT-127-AC2 (Design, 2026-12-24): the open balance says that it counts all months, and leases.
    assert.match(html, /<p data-testid="money-supporting">3 筆待你核對・所有月份未結餘額 NT\$90,000（3 份租約）<\/p>/);
    assert.match(html, new RegExp(`aria-current="page" data-testid="money-tab-${tab}"`));
    if (tab === "overdue") { assert.match(html, /NT\$22,000/); assert.doesNotMatch(html, /NT\$32,000/); }
  }
  const html = render({ reports: { ...reports, yourTurn: 145 }, bills: { ...bills, counts: { ...bills.counts, all: 123 } } });
  assert.match(html, /123 筆應繳/); assert.match(html, /145 筆待你核對/);
  assert.match(html, /money-tab-yours">待你處理 <span>145<\/span>/);
});

test("其他回報 only at top of 輪到你; multiple attached reports oldest first, each confirms its own id", () => {
  const html = render({ tab: "yours" });
  assert.ok(html.indexOf('data-testid="money-other"') < html.indexOf('data-testid="money-bill"'));
  assert.ok(html.indexOf('data-report-id="r1"') < html.indexOf('data-report-id="r2"'));
  for (const id of ["other", "r1", "r2"]) assert.ok(html.includes(`name="paymentId" value="${id}"`));
  assert.equal((html.match(/data-testid="confirm-payment"/g) ?? []).length, 3);
  assert.match(html, /2026年11月11日/); // report r1 uses the organization's date, not the paid date
  assert.doesNotMatch(render(), /money-other|其他回報/);
  assert.doesNotMatch(html, /復原|匯出對帳表|btn pri|銀行明細/);
  assert.match(render({ reports: { ...reports, attached: [{ ...report("r1"), bankTransactionId: "bank" }] } }), /銀行明細/);
});

test("paid is the only state with the existing completion mark; unpaid rows never animate confirmation", () => {
  assert.match(render({ tab: "paid" }), /v3-check-tick/);
  assert.match(render({ tab: "paid" }), /data-status-icon="i-ok"/);
  for (const tab of ["yours", "overdue", "future"] as const) { assert.doesNotMatch(render({ tab }), /v3-check-tick/); assert.doesNotMatch(render({ tab }), /data-status-icon="i-ok"/); }
});

test("MGT-141: due-state tab membership, remaining line, headline and completion across the due boundary", () => {
  const due = "2026-11-15";
  for (const [today, bucket] of [["2026-11-14", "future"], [due, "due_today"], ["2026-11-16", "overdue"]] as const) {
    for (const full of [false, true]) for (const pending of [false, true]) {
      const confirmed = full ? "3200000" : "1000000";
      const status = moneyMonthStatus("3200000", confirmed, pending, due, today);
      const row = { ...bill(status), dueDate: due, propertyToday: today, confirmedMinor: confirmed, remainingMinor: full ? "0" : "2200000" };
      const expectedBucket = full ? "paid" : pending ? "reported" : bucket;
      const counts = { all: 1, paid: 0, reported: 0, overdue: 0, due_today: 0, future: 0, [expectedBucket]: 1 };
      const snapshot = { ...bills, today, counts, rows: [row], totals: [{ currency: "TWD", totalMinor: "3200000", confirmedMinor: confirmed, billedRows: 1, paidRows: full ? 1 : 0 }] };
      for (const tab of ["all", "yours", "overdue", "future", "paid"] as const) {
        const visible = tab === "all" || (tab === "yours" ? expectedBucket === "reported" : expectedBucket === tab);
        assert.equal(model.moneyBillMatchesTab(row, tab), visible);
        const html = render({ tab, bills: snapshot, reports: { ...reports, attached: [], other: [], yourTurn: 0 } });
        assert.equal((html.match(/data-testid="money-bill"/g) ?? []).length, visible ? 1 : 0);
        assert.match(html, new RegExp(`11 月 1 筆應繳，${full ? 1 : 0} 筆已確認繳款。`));
        if (visible) {
          assert.match(html, new RegExp(`data-status="${status}"`));
          if (full) { assert.match(html, /v3-check-tick/); assert.match(html, /data-status-icon="i-ok"/); assert.doesNotMatch(html, /money-partial-amounts/); }
          else {
            assert.doesNotMatch(html, /v3-check-tick/);
            assert.doesNotMatch(html, /data-status-icon="i-ok"/);
            assert.match(html, /已繳 NT\$10,000・還差 NT\$22,000/);
            if (!pending && bucket !== "overdue") { assert.match(html, /部分已繳/); assert.match(html, /等租客繳款/); }
          }
        }
      }
    }
  }
});

test("PLT-54: a partial row's tab bucket follows its own property date, not the snapshot's organization date", () => {
  const due = "2026-11-15";
  for (const [orgToday, propertyToday, bucket] of [["2026-11-15", "2026-11-14", "future"], ["2026-11-14", "2026-11-15", "due_today"]] as const) {
    const row = { ...bill("partial"), dueDate: due, propertyToday };
    for (const tab of ["all", "future", "overdue", "paid"] as const) {
      assert.equal(model.moneyBillMatchesTab(row, tab), tab === "all" || tab === bucket);
      const html = render({ tab, bills: { ...bills, today: orgToday, rows: [row] } });
      assert.equal((html.match(/data-testid="money-bill"/g) ?? []).length, tab === "all" || tab === bucket ? 1 : 0);
    }
  }
});

test("MGT-141 partial amounts use existing formatting in both locales and currencies; unpaid has no paid line", () => {
  for (const locale of ["zh-TW", "en"] as const) for (const currency of ["TWD", "USD"] as const) {
    const row = { ...bill("partial"), dueDate: "2026-11-15", currency };
    const html = render({ session: { ...session, locale }, bills: { ...bills, rows: [row] } });
    const line = locale === "en"
      ? `Paid ${format.moneyLabel(row.confirmedMinor, currency, locale)} · Remaining ${format.moneyLabel(row.remainingMinor, currency, locale)}`
      : `已繳 ${format.moneyLabel(row.confirmedMinor, currency, locale)}・還差 ${format.moneyLabel(row.remainingMinor, currency, locale)}`;
    assert.ok(html.includes(line));
    assert.ok(html.includes(locale === "en" ? "Partially paid" : "部分已繳"));
    assert.equal((html.match(/data-testid="money-tab-/g) ?? []).length, 5);
  }
  assert.doesNotMatch(render({ bills: { ...bills, rows: [{ ...bill("due_today"), confirmedMinor: "0", remainingMinor: "3200000" }] } }), /money-partial-amounts|部分已繳/);
});

// MGT-157-AC9
test("a bill that the deposit settled, wholly or for the rest: no 還差 line, and 已繳 shows only the one with money received", () => {
  for (const confirmedMinor of ["0", "1000000"]) {
    const row = { ...bill("settled"), confirmedMinor, remainingMinor: "0" }, received = confirmedMinor !== "0";
    for (const tab of ["all", "yours", "overdue", "future", "paid"] as const) assert.equal(model.moneyBillMatchesTab(row, tab), tab === "all" || tab === "paid" && received, `${confirmedMinor}, ${tab}`);
    const html = render({ bills: { ...bills, rows: [row] } }); assert.match(html, /已用押金扣抵/); assert.doesNotMatch(html, /money-partial-amounts|還差|v3-check-tick/);
    assert.equal((render({ tab: "paid", bills: { ...bills, rows: [row] } }).match(/data-testid="money-bill"/g) ?? []).length, received ? 1 : 0);
  }
});

test("no pay.record: bills remain, but no report source, turn count, row action, or reported-state disclosure", async () => {
  const limited: Session = { ...session, customRole: { orgId: "org", userId: "user", sessionId: "session", nativeRole: "admin", assigned: true, keys: ["stmt.view"], photos: false, audit: false } };
  const data = await model.readMoneyPage(limited, {}, { ...deps, reports: async () => assert.fail("must not read reports") });
  assert.equal(data.reports.state, "forbidden");
  const html = render({ session: limited, ...data });
  assert.match(html, /5 筆應繳/);
  assert.match(html, /class="v3-money-status">—<\/span>/);
  assert.doesNotMatch(html, /money-tab-yours|待你核對|confirm-payment|租客回報|已回報|data-status="reported"|v3-money-reported|party-/);
});

test("forbidden, off and unavailable readers remain independent and never become a zero count", async () => {
  for (const state of ["off", "unavailable"] as const) {
    const unavailableBills = await model.readMoneyPage(session, {}, { ...deps, bills: async () => ({ state }) });
    const html = render({ ...unavailableBills, tab: "yours" });
    assert.match(html, /3 筆待你核對/); assert.doesNotMatch(html, /0 筆應繳|未結餘額/);
    assert.match(html, /money-tab-all">全部 <span>—<\/span>/);
    assert.equal((html.match(/confirm-payment/g) ?? []).length, 3);
    const unavailableReports = await model.readMoneyPage(session, {}, { ...deps, reports: async () => ({ state }) });
    const partial = render(unavailableReports);
    assert.match(partial, /5 筆應繳/); assert.match(partial, /money-tab-yours">待你處理 <span>—<\/span>/);
    assert.doesNotMatch(partial, /待你核對|confirm-payment/);
  }
  for (const key of ["bills", "reports"] as const) {
    const denied = await model.readMoneyPage(session, {}, { ...deps, [key]: async () => { throw new FlowError("errors.forbidden"); } });
    assert.equal(denied[key].state, "forbidden");
    const broken = await model.readMoneyPage(session, {}, { ...deps, [key]: async () => { throw new Error("offline"); } });
    assert.equal(broken[key].state, "unavailable");
  }
  const payOnly: Session = { ...session, customRole: { orgId: "org", userId: "user", sessionId: "session", nativeRole: "admin", assigned: true, keys: ["pay.record"], photos: false, audit: false } };
  const data = await model.readMoneyPage(payOnly, {}, { ...deps, bills: async () => assert.fail("no stmt.view") });
  assert.equal(data.bills.state, "forbidden"); assert.equal(data.reports.state, "ready");
});

test("zero omits supporting clauses, but ready tab counts can truthfully be zero", () => {
  const html = render({ bills: { ...bills, counts: { all: 0, paid: 0, reported: 0, overdue: 0, due_today: 0, future: 0 }, rows: [], outstanding: { leaseCount: 0, currencies: [] } }, reports: { ...reports, yourTurn: 0, attachedCount: 0, otherCount: 0, attached: [], other: [] } });
  assert.doesNotMatch(html, /money-supporting/); assert.match(html, /money-empty/);
  assert.match(html, /money-tab-yours">待你處理 <span>0<\/span>/);
});

test("month links preserve the tab, cross years, and invalid input uses the reader's org calendar", async () => {
  const html = render({ month: "2026-01", tab: "overdue" });
  assert.match(html, /month=2025-12&amp;tab=overdue/); assert.match(html, /month=2026-02&amp;tab=overdue/);
  assert.equal(model.adjacentMoneyMonth("2026-12", 1), "2027-01");
  for (const value of ["2026-13", "0000-01", "2026-1", "bad"]) assert.equal(model.validMoneyMonth(value), false);
  const seen: string[] = [];
  const result = await model.readMoneyPage(session, { month: "bad", tab: "injected" }, { ...deps,
    now: () => new Date("2026-10-31T18:00:00Z"), bills: async (_session, input) => { seen.push(input.month); return bills; },
  });
  assert.deepEqual(seen, ["2026-10", "2026-11"]); assert.equal(result.month, "2026-11"); assert.equal(result.tab, "all");
});

test("one call per reader uses the selected status and only the primary cursor; summary and rows stay together", async () => {
  for (const tab of ["all", "yours", "overdue", "future", "paid"] as const) {
    const billInputs: unknown[] = [], reportInputs: unknown[] = [];
    const data = await model.readMoneyPage(session, { month: "2026-11", tab, cursor: "opaque+/=?" }, { ...deps,
      bills: async (_session, input) => { billInputs.push(input); return { ...bills, rows: [bill("paid")], nextCursor: "bill-next" }; },
      reports: async (_session, input) => { reportInputs.push(input); return { ...reports, attached: [], nextCursor: "report-next" }; },
    });
    assert.deepEqual(billInputs, [{ month: "2026-11", status: tab === "all" ? undefined : tab === "yours" ? "reported" : tab, cursor: tab === "yours" ? undefined : "opaque+/=?" }]);
    assert.deepEqual(reportInputs, [{ month: "2026-11", cursor: tab === "yours" ? "opaque+/=?" : undefined }]);
    assert.equal(data.bills.state, "ready");
    if (data.bills.state === "ready") { assert.equal(data.bills.counts.paid, 1); assert.equal(data.bills.rows.length, 1); }
    assert.match(render(data), /5 筆應繳，1 筆已確認繳款/);
    assert.match(render(data), new RegExp(`cursor=${tab === "yours" ? "report" : "bill"}-next`));
  }
});

test("paging links preserve month/tab, encode opaque cursors and reuse shipped bilingual words", () => {
  for (const locale of ["zh-TW", "en"] as const) for (const tab of ["all", "yours"] as const) {
    const html = render({ session: { ...session, locale }, tab, cursor: "current",
      bills: { ...bills, nextCursor: "bill+/=?" }, reports: { ...reports, nextCursor: "report+/=?" } });
    assert.match(html, new RegExp(`href="/m/payments\\?month=2026-11&amp;tab=${tab}&amp;cursor=${tab === "yours" ? "report" : "bill"}%2B%2F%3D%3F"`));
    assert.match(html, new RegExp(`href="/m/payments\\?month=2026-11&amp;tab=${tab}">${locale === "en" ? "Back to first page" : "返回第一頁"}`));
    assert.ok(html.includes(locale === "en" ? "Next page" : "下一頁"));
  }
  assert.doesNotMatch(render(), /下一頁|返回第一頁/);
});

test("invalid primary cursors fail only that reader and retain a first-page/retry path", async () => {
  for (const tab of ["all", "yours"] as const) for (const cursor of ["", "!invalid"]) {
    const data = await model.readMoneyPage(session, { month: "2026-11", tab, cursor }, { ...deps,
      bills: async (_s, input) => input.cursor !== undefined ? { state: "unavailable" } : bills,
      reports: async (_s, input) => input.cursor !== undefined ? { state: "unavailable" } : reports,
    });
    assert.equal(data[tab === "yours" ? "reports" : "bills"].state, "unavailable");
    assert.equal(data[tab === "yours" ? "bills" : "reports"].state, "ready");
    assert.match(render(data), /返回第一頁/); assert.match(render(data), /再試一次/);
  }
});

test("pay.record-only and bill failure still select the org month; both reads are bounded to one retry", async () => {
  for (const mode of ["payOnly", "failure", "billCalendar"] as const) {
    const limited = mode === "payOnly" ? { ...session, customRole: { orgId: "org", userId: "user", sessionId: "session", nativeRole: "admin" as const, assigned: true, keys: ["pay.record"] as perms.PermKey[], photos: false, audit: false } } : session;
    const billMonths: string[] = [], reportMonths: string[] = [];
    const data = await model.readMoneyPage(limited, {}, { ...deps, now: () => new Date("2026-10-31T18:00:00Z"),
      bills: async (_s, input) => { billMonths.push(input.month); return mode === "failure" ? { state: "unavailable" } : { ...bills, today: "2026-11-01" }; },
      reports: async (_s, input) => { reportMonths.push(input.month); return { ...reports, today: reportMonths.length === 1 ? "2026-11-01" : "2026-12-01" }; },
    });
    assert.equal(data.month, "2026-11"); assert.deepEqual(reportMonths, ["2026-10", "2026-11"]);
    assert.deepEqual(billMonths, mode === "payOnly" ? [] : ["2026-10", "2026-11"]);
  }
  let calls = 0;
  const explicit = await model.readMoneyPage(session, { month: "2026-09" }, { ...deps,
    bills: async () => { calls++; return bills; }, reports: async () => { calls++; return reports; } });
  assert.equal(explicit.month, "2026-09"); assert.equal(calls, 2);
});

test("list link follows pay.record permission; confirmation and retry preserve month/tab", () => {
  const html = render({ month: "2026-09", tab: "yours", error: "errors.generic" });
  assert.match(html, /href="\/m\/payments\/list">待確認繳款<\/a>/);
  assert.match(html, /name="returnTo" value="\/m\/payments\?month=2026-09&amp;tab=yours"/);
  assert.match(html, /href="\/m\/payments\?month=2026-09&amp;tab=yours">再試一次/);
  const limited: Session = { ...session, customRole: { orgId: "org", userId: "user", sessionId: "session", nativeRole: "admin", assigned: true, keys: ["stmt.view"], photos: false, audit: false } };
  assert.doesNotMatch(render({ session: limited, reports: { state: "forbidden" } }), /\/m\/payments\/list/);
});

test("scoped CSS uses tokens only", () => {
  const css = postcss.parse(source("public/brand/v3/money.css"));
  css.walkRules(rule => assert.ok(rule.selector.startsWith('html[data-brand="v2"][data-brand-v3]')));
  css.walkDecls(decl => assert.doesNotMatch(decl.value, /#[0-9a-f]{3,8}\b|rgba?\(/i));
});

test("/m/payments and /m/rent OFF render byte-identical legacy markup; ON renders the same new tree", async () => {
  type Page = (props: { searchParams: Promise<Model.MoneyParams> }) => Promise<React.ReactNode>;
  const baseline = (file: string) => execFileSync("git", ["show", `e1cd98f:${file}`], { encoding: "utf8" });
  for (const locale of ["zh-TW", "en"] as const) for (const empty of [false, true]) for (const role of ["admin", "accountant"] as const) {
    let v3 = false, reads = 0, allowLegacy = false;
    const read = <T,>(value: T) => async () => { reads++; if (v3 && !allowLegacy) assert.fail("v3 must not use old readers"); return value; };
    const node = ({ children, title }: { children?: React.ReactNode; title?: React.ReactNode }) => <div>{title}{children}</div>;
    const mocks = {
      "react": React, "@/components/link": { __esModule: true, default: "a" }, "@/i18n": i18n,
      "@/i18n/lanes/brand-v3-money": requireHere("../i18n/lanes/brand-v3-money"),
      "@/server/brand-v3": { brandV3EnabledForOrg: async () => v3 },
      // Harness only: daily_ops_pay_confirm is OFF here; ON is in payment-list-panel.test.tsx.
      "@/server/b057-daily-ops-flags": { dailyOpsPayConfirmEnabledForOrg: async () => v3 ? false : assert.fail("2.0 must not read the switch") },
      "@/server/payment-panel-links": { paymentPanelLinks: () => assert.fail("OFF must not look for the panel") },
      "@/components/v3/m/money/page": { MoneyMonthPage: ({ params }: { params: Model.MoneyParams }) => <div data-month={params.month} data-tab={params.tab}>money</div> },
      "@/components/v3/completion-check": { CompletionCheck }, "@/components/management-empty-state": { ManagementEmptyState: () => <div>empty</div> },
      "@/server/consent-gate": { requireCurrentConsent: async () => {} },
      "@/components/ui": { PageHeader: node, ErrorBanner: () => null, statusClass: (s: string) => s, statusKey: () => "i_paid_up" },
      "@/components/rf": { Cell: node, RfTable: node },
      "@/server/auth-actions": { actionReversePayment: confirm }, "@/server/actions": { actionConfirmPayment: confirm, actionRejectPayment: confirm },
      "@/server/format": format, "@/server/perms": perms,
      "@/server/queries": {
        listPayments: read(empty ? [] : [{ id: "pending", tenant: "Tenant", place: "Property", paid_on: "2026-11-10", last5: "12345", amount: "50000", currency: "TWD", status: "submitted" }, { id: "paid", tenant: "Tenant", place: "Property", paid_on: "2026-11-09", amount: "50000", currency: "TWD", status: "confirmed" }]),
        rentRoll: read(empty ? [] : [{ property_id: "p", property_name: "Property", space_id: "s", space_label: "3F", lease_id: "l", tenant: "Tenant", currency: "TWD", balance: "10000", due: "50000", received: "40000", rent: "50000", due_date: "2026-11-10" }]),
      },
      "@/server/sandbox-data": { displaySampleName: (value: string) => value },
      "@/server/session": { getSession: async () => ({ ...session, locale, role }) },
      "@/server/monthly-billing-plan": { monthlyBillingAvailable: read(false) },
      "@/i18n/monthly-billing-preview": { monthlyBillingCopy: () => ({ title: "Preview" }) },
      "@/server/manual-reminders": { manualRemindersEnabled: read(false) }, "@/server/money": { taipeiToday: () => "2026-11-14" },
      // B-010 fix-forward: with payment results OFF no row is owner-collected, so the proxy-owner field never renders.
      "@/components/proxy-owner-confirm": { ProxyOwnerConfirmField: () => { throw new Error("OFF renders proxy-owner field"); } },
      "@/server/payment-request-status": { ownerCollectedPaymentIds: async () => new Set<string>() },
      "@/components/v4/payment-list-route": {}, "@/server/brand-v4": {}, "@/server/b169-reject": {}, "@/components/recorded-row": { recordedStep: () => undefined }, "@/server/waiting-report-rows": { recordedReportIds: async (_s: unknown, ids: string[]) => { assert.deepEqual(ids, []); return new Set<string>(); } },
    };
    Object.assign(mocks, { "@/components/legacy-payments-list": compile(source("src/components/legacy-payments-list.tsx"), mocks) });
    const trees: string[] = [];
    for (const path of ["src/app/m/payments/page.tsx", "src/app/m/rent/page.tsx"]) {
      v3 = false;
      const old = compile(baseline(path), mocks).default as Page, current = compile(source(path), mocks).default as Page;
      const props = { searchParams: Promise.resolve({ month: "2026-09", tab: "yours", error: "errors.generic" }) };
      const before = renderToStaticMarkup(await old(props)); const beforeReads = reads; reads = 0;
      assert.equal(renderToStaticMarkup(await current(props)), before); assert.equal(reads, beforeReads); reads = 0;
      v3 = true;
      trees.push(renderToStaticMarkup(await current(props)));
    }
    allowLegacy = true;
    for (const flag of [false, true]) {
      v3 = flag;
      const list = compile(source("src/app/m/payments/list/page.tsx"), mocks).default as Page;
      const html = renderToStaticMarkup(await list({ searchParams: Promise.resolve({ error: "errors.generic" }) }));
      // Design N6 / B-010: the list can include any status, even when empty today.
      const title = i18n.makeT(locale)(flag ? "s_81c4aab" : "i_nav_inbox");
      assert.ok(html.startsWith(`<div>${title}</div>`), title);
      if (!flag) {
        const before = (file: string) => execFileSync("git", ["show", `092dbc28:${file}`], { encoding: "utf8" });
        const oldList = compile(before("src/app/m/payments/list/page.tsx"), {
          ...mocks, "@/components/legacy-payments-list": compile(before("src/components/legacy-payments-list.tsx"), mocks),
        }).default as Page;
        assert.equal(html, renderToStaticMarkup(await oldList({ searchParams: Promise.resolve({ error: "errors.generic" }) })));
      }
      assert.doesNotMatch(html, /money-v3/);
      if (!empty) {
        assert.match(html, /name="returnTo" value="\/m\/payments\/list"/);
        assert.match(html, /confirm-payment/); assert.match(html, /name="reason"/);
        if (perms.can({ ...session, role }, "pay.reverse")) assert.match(html, /reverse-form/);
        else assert.match(html, /reverse-disabled/);
      }
    }
    assert.equal(trees[0], trees[1]); assert.match(trees[0], /data-month="2026-09" data-tab="yours"/);
  }
});

test("v3 layout admits either reader only on the two exact money routes; OFF/nested route gates stay unchanged", async () => {
  type Layout = (p: { children: React.ReactNode }) => Promise<React.ReactNode>;
  for (const flag of [false, true]) for (const keys of [["stmt.view"], ["pay.record"], []] as perms.PermKey[][]) {
    const limited: Session = { ...session, customRole: { orgId: "org", userId: "user", sessionId: "session", nativeRole: "admin", assigned: true, keys, photos: false, audit: false } };
    for (const path of ["/m/payments", "/m/rent", "/m/rent/monthly-preview", "/m/payments/list"]) {
      const stub = () => null;
      const Layout = compile(source("src/app/m/layout.tsx"), {
        "@/i18n/lanes/brand-v3": brand, "@/server/brand-v3": { brandV3EnabledForOrg: async () => flag },
        "@/server/nav-v3": { areasFor: () => [], tabsFor: () => [] }, "@/components/v3/shell/manager-shell": { ManagerShellV3: stub }, "@/server/b074-quick-action-access": { loadQuickActions: async () => [] }, "@/server/staff-bell-v4": { staffBellV4: async () => false }, "@/server/bank-menu-v4": { bankMenuOffV4: async () => false }, "@/server/lease-menu": { leaseListClosed: async () => false }, "@/server/owner-group-setup": { ownerGroupMenu: async () => false },
        "@/server/b059-maint-unit-assign": { maintUnitAssignEnabledForOrg: async () => false }, // B-059 nav row flag (v3 branch only)
        "next/headers": { headers: async () => ({ get: () => path }), cookies: async () => ({ get: () => undefined }) },
        "next/navigation": { redirect: (href: string) => { throw new Error(href); } }, "@/build-info": { BUILD_SHA: "fixture" },
        "@/components/chrome": { Sidebar: stub, TaskPanel: stub }, "@/server/consent-gate": { requireCurrentConsent: async () => {} },
        "@/server/demo": { demoModeEnabled: () => false }, "@/server/perms": perms,
        "@/server/queries": { loadManagerChrome: async () => ({ flags: {}, firm: { name: "Company" }, badge: {} }) },
        "@/server/company-switches": { loadShellV3: async () => ({ flags: {}, firm: { name: "Company" }, badge: {} }) },
        "@/server/session": { getSession: async () => limited }, "@/server/b056-trial": { trialBannerFor: async () => null }, "@/components/b056-trial-banner": { TrialBanner: stub },
      }).default as Layout;
      const oldDenied = perms.noPermHref(path, limited);
      const allowed = flag && ["/m/payments", "/m/rent"].includes(path) && keys.length > 0 || !oldDenied;
      if (allowed) await Layout({ children: null });
      else await assert.rejects(() => Layout({ children: null }), /\/m\/noperm/);
    }
  }
});

test("visible report-to-bill conflicts fail closed, while paid precedence and off-page targets remain valid", async () => {
  for (const status of ["overdue", "due_today", "future", "reported", "paid"] as const) {
    const data = await model.readMoneyPage(session, {}, { ...deps, bills: async () => ({ ...bills, rows: [bill(status, "reported")] }) });
    assert.equal(data.reports.state, ["reported", "paid"].includes(status) ? "ready" : "unavailable");
    if (status === "paid") assert.match(render(data), /data-status="paid"/);
    else if (status !== "reported") assert.doesNotMatch(render(data), /confirm-payment/);
  }
  const offPage = await model.readMoneyPage(session, { tab: "yours" }, { ...deps, bills: async () => ({ ...bills, rows: [], nextCursor: "beyond" }) });
  assert.equal(offPage.reports.state, "ready");
  assert.equal((render(offPage).match(/data-testid="money-report-only"/g) ?? []).length, 2);
});

test("reported bills need an attached report only when the report list is complete; no invented buttons", async () => {
  for (const [tab, cursor, nextCursor, expected] of [
    ["all", undefined, null, "unavailable"], ["all", "bill-page-2", null, "unavailable"],
    ["all", undefined, "report-page-2", "ready"], ["yours", "report-page-2", null, "ready"],
  ] as const) {
    const data = await model.readMoneyPage(session, { tab, cursor }, { ...deps,
      reports: async () => ({ ...reports, attached: [], other: [], nextCursor }),
    });
    assert.equal(data.reports.state, expected); assert.doesNotMatch(render(data), /confirm-payment/);
    if (expected === "ready") assert.match(render(data), /data-manager-status="已回報・待確認"/);
    if (expected === "unavailable") { assert.doesNotMatch(render(data), /data-manager-status="已回報・待確認"/); assert.match(render(data), /class="v3-money-status">—<\/span>/); }
  }
});

test("輪到你 without report access falls back to 全部: no `reported` bill filter, no foreign cursor (Codex r2 I1)", async () => {
  const billOnly: Session = { ...session, customRole: { orgId: "org", userId: "user", sessionId: "session", nativeRole: "admin", assigned: true, keys: ["stmt.view"], photos: false, audit: false } };
  for (const [actor, reportsRead] of [[billOnly, undefined], [session, "forbidden"]] as const) {
    const billInputs: unknown[] = [];
    const data = await model.readMoneyPage(actor, { month: "2026-11", tab: "yours", cursor: "report-cursor" }, { ...deps,
      bills: async (_session, input) => { billInputs.push(input); return { ...bills, rows: [bill("paid")], nextCursor: null }; },
      reports: async () => { if (reportsRead === "forbidden") throw new FlowError("errors.forbidden"); return assert.fail("bill-only viewer must not read reports"); },
    });
    assert.deepEqual(billInputs, [{ month: "2026-11", status: undefined, cursor: undefined }]);
    assert.equal(data.tab, "all"); assert.equal(data.cursor, undefined); assert.equal(data.reports.state, "forbidden");
    assert.doesNotMatch(render(data), /money-tab-yours/);
  }
});

// ---------- B-117 (TEN-53-AC9b R10-PAY-WD-ROW; Round 10 batch 2 Q35 R10-PAY-EDITED) ----------
// Spec-Change: 07-brand/brand-3.0-1113/stories.md TEN-53-AC9b (suppressed only by a later report for that row, or after 7
// days; Codex code r1 BLOCKING): an earlier report still pending on the row no longer hides the notice.
test("B-117 AC9b: a withdrawn report's row reads 「租客撤回了回報・{日期} {時間}」 in 來源, no action; an earlier pending report on the row keeps its line and the notice shows beside it", () => {
  const changes = { withdrawn: { overdue: "2026-11-15T12:41:00.000000Z", reported: "2026-11-15T12:41:00.000000Z" }, edited: {} };
  const html = render({ changes });
  const row = html.slice(html.indexOf('id="bill-overdue"'), html.indexOf("</tr>", html.indexOf('id="bill-overdue"')));
  assert.match(row, /<span data-testid="money-withdrawn">租客撤回了回報・2026年11月15日 20:41<\/span>/, "org calendar (Asia/Taipei), 24-hour time");
  assert.doesNotMatch(row, /confirm-payment/, "no action on that line");
  const reported = html.slice(html.indexOf('id="bill-reported"'), html.indexOf("</tr>", html.indexOf('id="bill-reported"')));
  // Earlier-pending case: the row's reports (r1 Nov 10, r2 Nov 11) predate the Nov 15 withdrawal and nothing later exists.
  assert.match(reported, /租客回報[^]*?<span class="v3-money-sub" data-testid="money-withdrawn">租客撤回了回報・2026年11月15日 20:41<\/span>/,
    "the earlier pending report keeps its 來源 line and the withdrawal notice still shows (AC9b)");
  assert.equal((reported.match(/data-testid="confirm-payment"/g) ?? []).length, 2, "actions only for the pending reports, none for the notice");
  assert.doesNotMatch(render(), /租客撤回了回報|money-withdrawn/, "no change lines: unchanged page");
});

test("B-117 Q35: an edited pending report reads 「租客修改了回報・{日期} {時間}」 in place of 「租客回報 {日期}」 (bill row, report details and 其他回報)", () => {
  const changes = { withdrawn: {}, edited: { r1: "2026-11-12T01:05:00.000000Z", other: "2026-11-12T01:05:00.000000Z" } };
  const html = render({ tab: "yours", changes });
  assert.equal((html.match(/租客修改了回報・2026年11月12日 09:05/g) ?? []).length, 4, "r1 on its row and in its details; 其他回報 likewise");
  const r2 = html.slice(html.indexOf('data-report-id="r2"'), html.indexOf("</div>", html.indexOf('data-report-id="r2"')));
  assert.match(r2, /租客回報 2026年11月12日/, "a report that replaced nothing keeps 「租客回報 {日期}」");
  assert.doesNotMatch(r2, /租客修改了回報/);
  assert.match(render({ tab: "yours", changes: { withdrawn: {}, edited: { r1: "2026-11-12T01:05:00Z" } }, reports: { ...reports, attached: [{ ...report("r1"), bankTransactionId: "b" }] } }), /租客修改了回報・2026年11月12日 09:05・銀行明細/);
});

test("B-117: readMoneyPage passes the shown report ids to the change-line reader; a failed read only drops the lines", async () => {
  const seen: unknown[] = [];
  const data = await model.readMoneyPage(session, { month: "2026-11", tab: "yours" }, { ...deps,
    changes: async (_s, input) => { seen.push(input); return { withdrawn: { overdue: "2026-11-15T12:41:00Z" }, edited: {} }; } });
  assert.deepEqual(seen, [{ month: "2026-11", reportIds: ["r2", "r1", "other"] }]);
  assert.deepEqual(data.changes, { withdrawn: { overdue: "2026-11-15T12:41:00Z" }, edited: {} });
  const failed = await model.readMoneyPage(session, { month: "2026-11" }, { ...deps, changes: async () => { throw new Error("down"); } });
  assert.deepEqual(failed.changes, { withdrawn: {}, edited: {} });
  assert.equal(failed.bills.state, "ready");
  assert.equal("changes" in await model.readMoneyPage(session, { month: "2026-11" }, deps), false, "no reader: no key");
});

// B-127 / MGT-165-AC1–AC3: approved Round 25 summary, using the same monthly bill population.
const summaryBills = { ...bills, overdue: [{ currency: "TWD", amountMinor: "2200000" }] };
const summaryDeps = { ...deps, bills: async () => summaryBills };
const summaryGroup = (html: string) => html.match(/<form[^>]*aria-label="需要處理"[^>]*>[\s\S]*?<\/form>/)?.[0] ?? "";
function summarySubmit(html: string, state: string) {
  const group = summaryGroup(html);
  const button = group.match(new RegExp(`<button[^>]*data-testid="money-summary-${state}"[^>]*>`))?.[0];
  assert.ok(button, `missing ${state} button`);
  return { month: group.match(/name="month" value="([^"]+)"/)![1], tab: button.match(/value="([^"]+)"/)![1] };
}

test("MGT-165-AC1: verbatim summary counts bill rows, amount is month overdue remainder, never reports or all-period balance", () => {
  const html = render({ bills: summaryBills });
  const group = summaryGroup(html).replace(/<[^>]*>/g, "");
  // Spec-Change: MGT-127-AC2 (Design, 2026-12-24): the late amount names its month, and the bold part is still the amount.
  assert.equal(group, "11 月逾期未繳 NT$22,000・1 筆已回報・待確認 1 筆待繳 1 筆");
  assert.deepEqual([...summaryGroup(html).matchAll(/<span>([^<]*)<\/span> <b>([^<]*)<\/b>/g)].map(match => [match[1], match[2]]),
    [["11 月逾期未繳", "NT$22,000・1 筆"], ["已回報・待確認", "1 筆"], ["待繳", "1 筆"]]);
  assert.doesNotMatch(group, /90,000|32,000|未到期|已繳|錢包|餘額/);
  assert.equal((summaryGroup(html).match(/<button/g) ?? []).length, 3);
  assert.ok(html.indexOf('class="v3-money-lead"') < html.indexOf('aria-label="需要處理"'));
  assert.ok(html.indexOf('aria-label="需要處理"') < html.indexOf('class="card v3-money-card"'));
  const paged = summaryGroup(render({ bills: { ...summaryBills, rows: [], nextCursor: "next", counts: { ...bills.counts, overdue: 61 } } }));
  assert.match(paged, /NT\$22,000・61 筆/);
});

test("MGT-165-AC2: native GET button toggles, switches exclusively, and keeps the selected bucket through paging", async () => {
  let data = await model.readMoneyPage(session, { month: "2026-11" }, summaryDeps);
  for (const state of ["overdue", "reported", "due_today"] as const) {
    const params = summarySubmit(render(data), state);
    const inputs: unknown[] = [];
    data = await model.readMoneyPage(session, params, { ...summaryDeps, bills: async (_s, input) => { inputs.push(input); return summaryBills; } });
    assert.deepEqual(inputs, [{ month: "2026-11", status: state, cursor: undefined }]);
    const html = render(data);
    assert.equal((summaryGroup(html).match(/aria-pressed="true"/g) ?? []).length, 1);
    assert.equal((html.match(/data-testid="money-bill"/g) ?? []).length, 1);
    assert.match(html, new RegExp(`data-status="${state}"`));
    assert.doesNotMatch(html, /data-testid="money-other"|data-testid="money-report-only"/);
    const paging = render({ ...data, bills: { ...summaryBills, nextCursor: "next" } });
    assert.ok(paging.includes(`tab=${params.tab}&amp;cursor=next`));
  }
  data = await model.readMoneyPage(session, summarySubmit(render(data), "due_today"), summaryDeps);
  assert.equal(data.tab, "all");
  assert.equal((summaryGroup(render(data)).match(/aria-pressed="true"/g) ?? []).length, 0);
  assert.equal((render(data).match(/data-testid="money-bill"/g) ?? []).length, 5);
});

test("MGT-165-AC2: changing month clears every summary selection and cursor", async () => {
  for (const state of ["overdue", "reported", "due_today"]) {
    const data = await model.readMoneyPage(session, summarySubmit(render({ bills: summaryBills }), state), summaryDeps);
    const html = render({ ...data, cursor: "old" });
    const nav = html.match(/<nav class="v3-money-month"[\s\S]*?<\/nav>/)![0];
    for (const month of ["2026-10", "2026-12"]) assert.ok(nav.includes(`month=${month}&amp;tab=all`));
    assert.doesNotMatch(nav, /needs_|cursor=/);
    const next = await model.readMoneyPage(session, { month: "2026-12", tab: "all" }, summaryDeps);
    assert.doesNotMatch(summaryGroup(render(next)), /aria-pressed="true"/);
  }
});

test("MGT-165-AC3: zero selected rows uses the approved month sentence and keeps the clear button", async () => {
  for (const state of ["overdue", "reported", "due_today"] as const) {
    const empty = { ...summaryBills, counts: { ...bills.counts, [state]: 0 }, rows: [], overdue: [] };
    const data = await model.readMoneyPage(session, summarySubmit(render({ bills: summaryBills }), state), { ...deps, bills: async () => empty });
    const html = render(data);
    assert.match(html, /11 月沒有應繳的帳單。/);
    assert.equal(summarySubmit(html, state).tab, "all");
    assert.match(summaryGroup(html).replace(/<[^>]*>/g, ""), new RegExp(state === "overdue" ? "NT\\$0・0 筆" : `${state === "reported" ? "已回報・待確認" : "待繳"} 0 筆`));
  }
});

test("MGT-165-AC1 permission parity: accountant/manager/admin and custom effective denial", async () => {
  for (const role of ["admin", "manager", "accountant"] as const) {
    const data = await model.readMoneyPage({ ...session, role }, { month: "2026-11" }, summaryDeps);
    assert.equal((summaryGroup(render({ ...data, session: { ...session, role } })).match(/<button/g) ?? []).length, 3);
  }
  const billOnly: Session = { ...session, customRole: { orgId: "org", userId: "user", sessionId: "session", nativeRole: "admin", assigned: true, keys: ["stmt.view"], photos: false, audit: false } };
  for (const actor of [session, billOnly]) {
    let inputStatus: unknown = "not called";
    const data = await model.readMoneyPage(actor, { month: "2026-11", tab: "needs_reported", cursor: "private" }, {
      ...summaryDeps, bills: async (_s, input) => { inputStatus = input.status; assert.equal(input.cursor, undefined); return summaryBills; },
      reports: async () => { assert.notEqual(actor, billOnly); throw new FlowError("errors.forbidden"); },
    });
    assert.equal(inputStatus, undefined); assert.equal(data.tab, "all");
    const html = render({ ...data, session: actor });
    assert.doesNotMatch(html, /money-summary-reported|已回報|data-status="reported"/);
    assert.match(summaryGroup(html), /money-summary-overdue/);
  }
  const denied = render({ bills: { state: "forbidden" }, reports });
  assert.equal(summaryGroup(denied), "");
});

test("MGT-165-AC1: unavailable reports never expose the reported summary or apply a hidden-status filter", async () => {
  for (const state of ["off", "unavailable"] as const) {
    const inputs: unknown[] = [];
    const data = await model.readMoneyPage(session, { tab: "needs_reported", cursor: "old" }, { ...summaryDeps,
      bills: async (_s, input) => { inputs.push(input); return summaryBills; }, reports: async () => ({ state }),
    });
    assert.equal(data.tab, "all");
    assert.deepEqual(inputs, [{ month: "2026-11", status: undefined, cursor: undefined }]);
    assert.doesNotMatch(summaryGroup(render(data)), /已回報|money-summary-reported/);
  }
  assert.equal(summaryGroup(render({ bills: { state: "unavailable" } })), "");
});

test("MGT-165-AC1: unapproved translations and non-TWD overdue presentation are omitted", () => {
  assert.equal(summaryGroup(render({ session: { ...session, locale: "en" }, bills: summaryBills })), "");
  assert.doesNotMatch(summaryGroup(render({ bills: { ...summaryBills, overdue: [{ currency: "USD", amountMinor: "2200000" }] } })), /money-summary-overdue|NT\$/);
});

test("MGT-165-AC2: due-today includes partial due today, excludes partial future and stopped rows", () => {
  const rows = [
    { ...bill("partial"), leaseId: "partial-due", dueDate: "2026-11-14" },
    { ...bill("partial"), leaseId: "partial-future", dueDate: "2026-11-15" }, bill("stopped"),
  ];
  const html = render({ tab: "needs_due_today", bills: { ...summaryBills, rows } });
  assert.equal((html.match(/data-testid="money-bill"/g) ?? []).length, 1);
  assert.match(html, /id="bill-partial-due"/); assert.doesNotMatch(html, /id="bill-partial-future"|id="bill-stopped"/);
});

test("MGT-165-AC1: conflicting reports snapshot hides the selected reported list and summary", async () => {
  const data = await model.readMoneyPage(session, { month: "2026-11", tab: "needs_reported" }, {
    ...summaryDeps, reports: async () => ({ ...reports, attached: [], nextCursor: null }),
  });
  assert.equal(data.reports.state, "unavailable"); assert.equal(data.bills.state, "unavailable");
  const html = render(data);
  assert.doesNotMatch(html, /money-summary-reported|data-testid="money-bill"|data-status="reported"|沒有應繳的帳單/);
  assert.match(html, /再試一次/);
});

test("MGT-165-AC1/AC2: summary buttons have the approved mobile wrap, 44px target and visible selected/focus states", () => {
  const css = postcss.parse(source("public/brand/v3/money.css"));
  const declarations = (selector: string) => {
    const values: Record<string, string> = {};
    css.walkRules(rule => { if (rule.selector === `html[data-brand="v2"][data-brand-v3] ${selector}`)
      rule.walkDecls(decl => { values[decl.prop] = decl.value; }); });
    return values;
  };
  assert.equal(declarations(".v3-money-summary")["flex-wrap"], "wrap");
  assert.equal(declarations(".v3-money-summary button")["min-height"], "44px");
  assert.equal(declarations('.v3-money-summary button[aria-pressed="true"]')["border-color"], "var(--c-primary)");
  assert.ok(declarations(".v3-money :is(a, button):focus-visible").outline);
});


// Spec-Change: Ron PR-092 a / MGT-166-AC7 permits data-focus-key only; hub #135: preserve original tabs; SSR carries both projections until measurement.
// Spec-Change: Design 12/21 (c). Require the date wrapper in the v3 fixture, preserving every other byte.
// Spec-Change: MGT-127-AC2 (Design, 2026-12-24). The balance of all months and its leases, preserving every other byte.
function withDueDateSpan(html: string) {
  return html.replace(/未結餘額 (NT\$[\d,]+)・(\d+) 位租客/, "所有月份未結餘額 $1（$2 份租約）").replace(/・Outstanding (NT\$[\d,]+)・(\d+) tenants/, " · Outstanding, all months: $1 ($2 leases)").replace(/(2026年11月10日 到期|Due Nov 10, 2026)<\/span>/g, '<span class="v3-money-due-date">$1</span></span>');
}
test("MGT-166-AC7: narrow MoneyPage retains the historical tabs and corners with an unbroken due date", () => {
  for (const locale of ["zh-TW", "en"] as const) for (const panel of [null, <aside key="panel">panel</aside>]) {
    const props = { session: { ...session, locale }, month: "2026-11", tab: "yours" as const, bills, reports, panel, payConfirm: true, highlight: "reported" };
    const [current, baseline] = moneyViews.map(view => renderFixture(view, props));
    assert.equal(normalizeStatusTags(current.replace(/ data-focus-key="[^"]*"/g, "")), normalizeStatusTags(withDueDateSpan(baseline)));
    assert.doesNotMatch(current, /v3-wide-filters|money-wide/);
    assert.equal((current.match(/id="bill-reported"/g) ?? []).length, 1);
  }
  const html = render({ bills: { ...bills, filteredTotals: [] } });
  assert.match(html, /money-wide/); // CSS selects the first paint before measurement.
  assert.doesNotMatch(html, /v3-wide-filters/);
  const props = { session, month: "2026-11", tab: "yours" as const, bills: { ...bills, filteredTotals: [] }, reports };
  const node = moneyViews[0](props);
  const ssr = renderFixture(moneyViews[0], props);
  function narrowOnly(node: React.ReactNode): React.ReactNode {
    if (!React.isValidElement(node)) return node;
    const element = node as React.ReactElement<React.ComponentProps<typeof ResponsiveList>>;
    if (element.type === ResponsiveList) return React.cloneElement(element, { wide: null });
    return React.cloneElement(element, {}, React.Children.map(element.props.children, narrowOnly));
  }
  assert.match(ssr, /money-wide/);
  assert.match(ssr.match(/<table[^>]*data-testid="money-wide"[\s\S]*?<\/table>/)?.[0] ?? "", /paymentId" value="other"/);
  const narrow = renderToStaticMarkup(narrowOnly(node));
  assert.equal(normalizeStatusTags(narrow.replace(" v3-wide-container", "").replaceAll(" v3-narrow-only", "").replace(/ data-focus-key="[^"]*"/g, "")), normalizeStatusTags(withDueDateSpan(renderFixture(moneyViews[1], props))));
  assert.match(html, /<table class="v3-money-table v3-narrow-only"/);
});

// Spec-Change: docs/j32/C-design.md § Bill-level 看紀錄; MGT-136-AC1 (hub #336); row rule agreed by Design 12/06.
test("MGT-136-AC1: live mount uses only the single recurring invoice projection, skips marks when OFF or unknown", async () => {
  const id = "00000000-0000-4000-8000-000000000001";
  const hiddenId = "00000000-0000-4000-8000-000000000002";
  const paid = { ...bill("paid", "single"), billInvoiceId: id };
  // The reader projects null for both zero and multiple non-void recurring invoices.
  const multiple = { ...bill("paid", "multiple"), billInvoiceId: null };
  const none = { ...bill("paid", "none"), billInvoiceId: null };
  const hidden = { ...bill("future"), billInvoiceId: hiddenId };
  const batch: string[][] = [];
  const opened: string[] = [];
  const cursors: (string | undefined)[] = [];
  const viewDeps = { ...deps, bills: async () => ({ ...bills, rows: [paid, multiple, none, hidden], filteredTotals: [] }),
    reports: async () => ({ ...reports, attached: [] }), fullBill: async () => true,
    marks: async (_session: Session, ids: readonly string[]) => { batch.push([...ids]); return new Set(ids); } };
  const params = { month: "2026-11", tab: "paid" };
  let readerDeps: Parameters<typeof model.readMoneyPage>[2] = viewDeps;
  let leaseEndOn = false;
  let ways: { key: string; href: string; label: string }[] = [];
  const asked: unknown[][] = [];
  const page = compile(source("src/components/v3/m/money/page.tsx"), {
    "next/navigation": { redirect: () => assert.fail("no bill= link here") },
    "../../../../server/b086-screenshots": {}, "./screenshot": {}, "./money": { MoneyPage: view },
    "./open-topups": { OpenTopupLine: () => null }, "../../../../server/open-topups": { openTopups: async () => ({ state: "off" }) },
    "../../../../server/money-ways": { moneyWays: async (...given: unknown[]) => { asked.push(given); return ways; } }, "../../../../server/company-switches": { companySwitchOn: async () => false }, "./month-note": { MonthNote: () => null }, "../../../../server/brand-v4": { pageBrandV4: async () => false }, "../../../v4/staff-money": { moneyParamsV4: (params: unknown) => params, StaffMoneyV4: () => null },
    "../../../../server/line/staff-note": { paymentLineNotes: async () => new Map() }, "../../../../server/mgt195-after-confirm": {}, "./confirmed-line": {},
    "./reject-feedback": { MoneyRejectFeedback },
    "../../../../server/money-page": { ...model, readMoneyPage: (s: Session, p: Model.MoneyParams) => model.readMoneyPage(s, p, readerDeps) },
    "../../../../server/b124-lease-end": { leaseEndReadForOrg: async () => leaseEndOn, canStopBills: () => false, canReadStops: () => true },
    "../../../../server/manual-reminders": { manualRemindersEnabled: async () => false }, "../../../../server/repair-rules": {},
    "./lease-end": { leaseEndUi, billName }, "../../notifications/notifications": {},
    "../../../../lib/notification-context": { fromNotification: () => false }, "../../../../server/actions": {},
    "../../../../server/b010-f1-audit": { proxyMoneyAudit: async () => assert.fail("OFF") },
    "../../../../server/b057-pay-confirm": {}, "../../../../server/b057-daily-ops-flags": { dailyOpsPayConfirmEnabledForOrg: async () => false },
    "../../../../server/errors": {}, "./confirm-panel": { moneyConfirmBannerError }, "../../../../i18n/lanes/brand-v3-pay-confirm": {},
    "../../../../server/b169-reject": {}, "../../../../server/b169-history": {},
    "./action-cell": { billActionCell },
    "./bill-history": { BillHistoryLink, BillHistoryPanel, LoadedBillHistory: (props: Omit<React.ComponentProps<typeof BillHistoryPanel>, "data">) => {
      opened.push(props.invoiceId);
      cursors.push(props.after);
      return <BillHistoryPanel {...props} data={{ state: "ready", kind: "invoice", projection: "staff", currency: "TWD", rows: [], next: null }} />;
    } },
    "../../../../server/sandbox-data": { displaySampleName: (name: string) => name },
    "../../../../server/b076-record-history": { parseRecordHistoryAfter },
  }).MoneyMonthPage as (props: { session: Session; params: Model.MoneyParams }) => Promise<React.ReactElement>;
  const html = renderToStaticMarkup(await page({ session, params }));
  assert.deepEqual(batch, [[id]]);
  // MGT-232: the page hands its own month, and the way back to month and tab, to the links; and draws them, in each of its three forms.
  ways = [{ key: "bills", href: "/m/payments/bills?month=2026-11", label: "帳單預覽" }];
  const linked = renderToStaticMarkup(await page({ session, params })); ways = []; batch.length = 1;
  assert.deepEqual(asked.at(-1), [session, "2026-11", "/m/payments?month=2026-11&tab=paid"]);
  assert.match(linked, /<a[^>]*href="\/m\/payments\/bills\?month=2026-11"[^>]*>帳單預覽<\/a>/); assert.doesNotMatch(html, /money-to-bills/);
  assert.equal(source("src/components/v3/m/money/page.tsx").split("{...(ways.length ? { ways } : {})}").length, 4);
  assert.equal((html.match(/data-testid="money-bill-history-link"/g) ?? []).length, 2);
  assert.equal((html.match(new RegExp("billLog=" + id, "g")) ?? []).length, 2);
  for (const key of ["multiple", "none"]) {
    const row = html.match(new RegExp('<tr[^>]*id="bill-' + key + '"[\\s\\S]*?</tr>'))?.[0];
    assert.ok(row);
    assert.doesNotMatch(row, /看紀錄|billLog=/);
  }
  assert.deepEqual(opened, []);
  const panel = renderToStaticMarkup(await page({ session, params: { ...params, billLog: id } }));
  assert.match(panel, /data-testid="money-bill-history-panel"/);
  assert.deepEqual(opened, [id]);
  const notVisible = renderToStaticMarkup(await page({ session, params: { ...params, billLog: hiddenId } }));
  assert.doesNotMatch(notVisible, /money-bill-history-panel/);
  assert.deepEqual(opened, [id]);
  batch.length = 0;
  for (const fullBill of [async () => false, async () => { throw new Error("flag unavailable"); }]) {
    readerDeps = { ...viewDeps, fullBill };
    const off = renderToStaticMarkup(await page({ session, params: { ...params, billLog: id } }));
    assert.doesNotMatch(off, /money-bill-history-link|money-bill-history-panel|billLog=/);
    assert.deepEqual(batch, [], "OFF/failed lookup never calls marks");
    assert.deepEqual(opened, [id]);
    assert.equal(off, renderToStaticMarkup(await page({ session, params })));
  }
  readerDeps = { ...viewDeps, bills: async () => ({ ...bills, rows: [multiple, none], filteredTotals: [] }) };
  const noCandidates = renderToStaticMarkup(await page({ session, params }));
  assert.doesNotMatch(noCandidates, /money-bill-history-link|billLog=/);
  assert.deepEqual(batch, [], "zero/multiple recurring invoices never reach marks");
  readerDeps = viewDeps;
  const allParams = { ...params, tab: "all" };
  const all = renderToStaticMarkup(await page({ session, params: allParams }));
  const suppressed = renderToStaticMarkup(await page({ session, params: { ...allParams, billLog: hiddenId } }));
  assert.equal(suppressed, all, "visible future row has no bill-history action");
  assert.deepEqual(opened, [id]);
  for (const [raw, expected] of [["9223372036854775807", "9223372036854775807"], ["0", undefined], ["9223372036854775808", undefined]] as const) {
    const html = renderToStaticMarkup(await page({ session, params: { ...params, billLog: id, billAfter: raw } }));
    assert.match(html, /money-bill-history-panel/);
    assert.equal(cursors.at(-1), expected);
  }
  // Both an attached report and B-124's existing history suppress the panel, not just the link.
  const reported = { ...bill("reported"), billInvoiceId: id };
  const stopped: MoneyMonthBill = { ...bill("stopped"), billInvoiceId: id,
    leaseEnd: { ended: true, endDate: "2026-11-01", counted: false, canStop: false, canVoid: false, bills: [],
      stop: { kind: "written_off", count: 1, amountMinor: "3200000", items: [{ charge: "bill", kind: "written_off" }] } } };
  const opensBefore = opened.length;
  for (const row of [reported, stopped]) {
    leaseEndOn = row === stopped;
    readerDeps = { ...viewDeps, bills: async () => ({ ...bills, rows: [row], filteredTotals: [] }),
      reports: async () => ({ ...reports, attached: row === reported ? [report("r1")] : [] }) };
    const baseline = renderToStaticMarkup(await page({ session, params: allParams }));
    assert.match(baseline, row === stopped ? /data-testid="money-history"/ : /data-testid="confirm-payment"/);
    const ignored = renderToStaticMarkup(await page({ session, params: { ...allParams, billLog: id } }));
    assert.doesNotMatch(ignored, /money-bill-history-panel|money-bill-history-link/);
    assert.equal(ignored, baseline);
    assert.equal(opened.length, opensBefore);
  }
});

test("MGT-136-AC1: marked action cells only, desktop and phone; no mark leaves today's markup", () => {
  const marked = { ...bill("paid"), leaseId: "marked" }, unmarked = { ...bill("paid"), leaseId: "unmarked" }, pending = { ...bill("overdue"), leaseId: "waiting" };
  const fixture = { ...bills, rows: [marked, unmarked, pending], filteredTotals: [] };
  const props = { bills: fixture, reports: { ...reports, attached: [] } };
  const base = render(props);
  assert.equal(render({ ...props, billHistory: { links: {} } }), base);
  const link = (id: string) => <a data-testid="bill-history-link" href={`?billLog=${id}`}>看紀錄</a>;
  const html = render({ ...props, billHistory: { links: { marked: link("marked"), waiting: link("waiting") } } });
  assert.equal((html.match(/data-testid="bill-history-link"/g) ?? []).length, 2);
  assert.equal((html.match(/billLog=marked/g) ?? []).length, 2);
  assert.doesNotMatch(html, /billLog=waiting|billLog=unmarked/);
});

test("MGT-136-AC1: a marked row with 寄提醒 retains its existing action on both layouts", () => {
  const row: MoneyMonthBill = { ...bill("overdue"), leaseEnd: { ended: true, endDate: "2026-11-01", counted: true, canStop: false, canVoid: false, stop: null, bills: [] } };
  const fixture = { ...bills, rows: [row], filteredTotals: [] };
  const leaseEnd = { canStop: false, canRead: false, remind: true, history: null,
    ui: { status: () => null, Chip: () => null, subline: () => null, amount: () => null, received: () => undefined, Actions: () => <a href="#remind">寄提醒</a> } };
  const props = { bills: fixture, reports: { ...reports, attached: [] }, leaseEnd };
  const before = render(props);
  assert.equal(render({ ...props, billHistory: { links: { [row.leaseId]: <a href="?billLog=marked">看紀錄</a> } } }), before);
  assert.equal((before.match(/寄提醒/g) ?? []).length, 2);
});


test("MGT-136-AC1 / R11-STOPPED-ROW: B-124's existing 看紀錄 wins over marked bill history on both layouts", () => {
  for (const kind of ["void", "written_off"] as const) {
    const row: MoneyMonthBill = { ...bill("stopped"), billInvoiceId: "00000000-0000-4000-8000-000000000001",
      leaseEnd: { ended: true, endDate: "2026-11-01", counted: false, canStop: false, canVoid: false, bills: [],
        stop: { kind, count: 1, amountMinor: "3200000", items: [{ charge: "bill", kind }] } } };
    const fixture = { ...bills, rows: [row], filteredTotals: [] };
    const props = { bills: fixture, reports: { ...reports, attached: [] }, leaseEnd: { ui: leaseEndUi, canStop: false, canRead: true, remind: false, history: null } };
    const before = render(props);
    assert.equal((before.match(/data-testid="money-history"/g) ?? []).length, 2);
    assert.equal((before.match(/log=stopped/g) ?? []).length, 2);
    const after = render({ ...props, billHistory: { links: { [row.leaseId]: <BillHistoryLink locale="zh-TW" invoiceId={row.billInvoiceId!} href="?billLog=marked" /> } } });
    assert.equal(after, before);
    assert.doesNotMatch(after, /billLog=|money-bill-history-link/);
  }
});

test("MGT-136-AC1: future and non-actionable ended rows suppress the new link in both layouts without changing legacy cells", () => {
  const future = bill("future"), ended: MoneyMonthBill = { ...bill("overdue", "ended"),
    leaseEnd: { ended: true, endDate: "2026-11-01", counted: false, canStop: false, canVoid: false, stop: null, bills: [] } };
  const leaseEnd = { ui: leaseEndUi, canStop: false, canRead: true, remind: false, history: null };
  for (const [row, wideWaiting, narrowWaiting] of [[future, true, false], [ended, false, true]] as const) {
    const props = { bills: { ...bills, rows: [row], filteredTotals: [] }, reports: { ...reports, attached: [] }, leaseEnd };
    const before = render(props);
    const wideCell = before.match(/<td class="v3-wide-action">([\s\S]*?)<\/td>/)?.[1];
    const narrowCell = before.match(/<td data-label="輪到誰">([\s\S]*?)<\/td>/)?.[1];
    assert.notEqual(wideCell, undefined);
    assert.notEqual(narrowCell, undefined);
    assert.equal(wideCell!.includes("等租客繳款"), wideWaiting);
    assert.equal(narrowCell!.includes("等租客繳款"), narrowWaiting);
    const marked = render({ ...props, billHistory: { links: { [row.leaseId]: <a href="?billLog=marked">看紀錄</a> } } });
    assert.equal(marked, before, "existing content in either layout blocks the link in both");
    assert.doesNotMatch(marked, /billLog=/);
  }
});

test("MGT-200-AC6: a visit from 月結 keeps its month in every link and offers 「前往月結」", () => {
  const from = render({ tab: "yours", close: "2025-12" });
  assert.match(from, /<a href="\/m\/close\?month=2025-12" data-testid="money-to-close">前往月結<\/a>/);
  const links = [...from.matchAll(/href="(\/m\/payments\?[^"]*)"/g)].map(found => found[1]);
  assert.ok(links.length > 5);
  for (const link of links) assert.match(link, /&amp;close=2025-12(&amp;|$)/, link);
  assert.match(from, /<input type="hidden" name="close" value="2025-12"\/>/, "the summary buttons keep it too");
  for (const value of [...from.matchAll(/name="returnTo" value="([^"]*)"/g)]) assert.match(value[1], /&amp;close=2025-12$/);
  assert.doesNotMatch(render({ tab: "yours" }), /前往月結|close=/, "without a visit from 月結 the page is unchanged");
  assert.doesNotMatch(render({ close: "2025-12", session: { ...session, role: "manager" } }), /前往月結/, "a manager can't close a month");
});

test("after-start 12/23: nothing due today is no filter, but the one that is chosen stays so that it can be left", () => {
  const none = { ...summaryBills, counts: { ...bills.counts, due_today: 0 } };
  assert.doesNotMatch(render({ bills: none }), /money-summary-due_today/);
  assert.match(render({ bills: none, tab: "needs_due_today" }), /aria-pressed="true"[^>]*data-testid="money-summary-due_today"/);
  assert.match(render({ bills: summaryBills }), /money-summary-due_today/);
});
