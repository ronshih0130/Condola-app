// F1 harness only (no assertion changed): page.tsx now routes ?error= through the real banner mapper.
import { moneyConfirmBannerError } from "../components/v3/m/money/confirm-panel";
import { MoneyRejectFeedback, MoneyRejectReadResult } from "../components/v3/m/money/reject-feedback";
import { ManagerStatusTag } from "../components/v3/m/status-tag";
import * as ownStatus from "../i18n/lanes/brand-v3-own-status";
import * as payConfirmCopy from "../i18n/lanes/brand-v3-pay-confirm";
import * as mgt169 from "../i18n/lanes/brand-v3-mgt169";
import * as mgt226 from "../i18n/lanes/brand-v3-mgt226";
// Spec-Change: 07-brand/brand-3.0-1113/data-components-spec.md §5 (PLT-58-AC4 overdue and icons).
import { ResponsiveList } from "../components/v3/m/responsive-list";
import { listSlots } from "./b131-render-fixtures";
import { WideStatus } from "../components/v3/m/wide-status";
import { billActionCell } from "../components/v3/m/money/action-cell";
import { WideMoneyTable } from "../components/v3/m/money/wide-money";
import { CompletionCheck } from "../components/v3/completion-check";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as i18n from "../i18n";
import * as moneyCopy from "../i18n/lanes/brand-v3-money";
import * as brand from "../i18n/lanes/brand-v3";
import * as center from "../i18n/lanes/notification-center";
import * as format from "./format";
import * as perms from "./perms";
import type { MoneyLeaseEnd } from "./b124-lease-end";
import * as money from "./b3-money-month";
import type { MoneyMonthBill } from "./b3-money-month";
import { PENDING_TENANT_REPORT_SQL } from "./b3-payment-eligibility";
import { FlowError } from "./errors";
import type { Session } from "./types";
import type { MoneyPage as View } from "../components/v3/m/money/money";
import { MonthSwitch } from "../components/v3/month-switch";
import { isMoneySummaryTab, moneyReadStatus } from "./money-page";
import { appReact, launchMountedBrowser } from "./mounted-browser";

// B-124 S2a (MGT-157-AC4/AC7/AC8; R11-PAY-LEASEEND, R11-STOP-COLLECT, R11-STOPPED-ROW). Unit level: the TS gates, the
// SQL variants, the render, the approved strings and the void-only reader tripwire. Messages start with "B-124 S2:".
// The new modules load lazily so this file also runs (red) on a base without them.
let b124 = {} as typeof import("./b124-lease-end");
let leaseEndLane = {} as typeof import("../i18n/lanes/brand-v3-lease-end");
let loaded = false;
test.before(async () => {
  try { b124 = await import("./b124-lease-end"); leaseEndLane = await import("../i18n/lanes/brand-v3-lease-end"); loaded = true; } catch { loaded = false; }
});
const need = () => assert.ok(loaded, "B-124 S2: lease-end module missing");
const { BILLS_LIST_SQL_FOR_TEST, BILLS_SUMMARY_SQL_FOR_TEST } = money;
const read = (file: string) => readFileSync(file, "utf8");
const requireHere = createRequire(import.meta.url);
function compile(file: string, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(read(file), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name in mocks) return mocks[name];
    if (["react", "react/jsx-runtime"].includes(name)) return requireHere(name);
    throw new Error(`Unmocked: ${name}`);
  }, exports);
  return exports;
}
const ORG = "10000000-0000-4000-8000-000000000001", LEASE = "30000000-0000-4000-8000-000000000001", REQ = "40000000-0000-4000-8000-000000000001";
const admin: Session = { kind: "staff", role: "admin", orgId: ORG, liveOrgId: ORG, userId: "20000000-0000-4000-8000-000000000001", sessionId: "50000000-0000-4000-8000-000000000001",
  name: "王怡君", email: "", environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
const INV1 = "60000000-0000-4000-8000-000000000001", INV2 = "60000000-0000-4000-8000-000000000002";
const valid = { leaseId: LEASE, month: "2026-11", kind: "written_off", reason: " 租客已搬走 ", requestId: REQ, invoiceIds: [INV2, INV1] };
const savedCustom = process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
test.before(() => { process.env.CUSTOM_ROLES_ORG_ALLOWLIST = ""; });
test.after(() => { if (savedCustom === undefined) delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST; else process.env.CUSTOM_ROLES_ORG_ALLOWLIST = savedCustom; });

test("the six pending answers keep their documented defaults in one place", () => {
  need();
  // Spec-Change: MGT-157-AC9 — a bill can now be settled from the deposit, by staff in 退租結算.
  assert.deepEqual(b124.B124_DEFAULTS, { ledgerPosting: "none", voidRequiresUnpaid: true, stopUnit: "bill", depositSettles: true, ownerWrittenOff: "exclude", paidPlusStopped: "chip" });
  const sql = read("supabase/migrations/20261121210000_b124_s2_bill_stop.sql");
  assert.match(sql, /MGT-157-AC11 \(Ron Q12 = A\): void only a bill with no money against it/); assert.match(sql, /\(MGT-157-AC12, Ron Q15 = A\)/);
  assert.match(sql, /p_reason text, p_invoices uuid\[\]\)/, "B-124 S2: the writer does not take the ticked bills (MGT-157-AC8 amended)");
  assert.doesNotMatch(sql, /ledger_(transactions|entries)|post_reversal/, "B-124 S2: the writer posts to the ledger (OQ-1 default is none)");
  assert.match(sql, /void_reason = CASE WHEN p_kind = 'void' THEN 'b124:stopped'/, "B-124 S2: void_reason must be the fixed marker");
  assert.doesNotMatch(sql, /void_reason = (p_reason|v_reason)/);
  assert.match(sql, /S1 \(20261121200000\) must be renumbered after this file/);
});

test("parseStopInput: strict uuid/month/kind/request, trimmed reason 1..500", () => {
  need();
  assert.deepEqual(b124.parseStopInput(valid), { ...valid, reason: "租客已搬走", invoiceIds: [INV1, INV2] });
  for (const bad of [{ ...valid, leaseId: "x" }, { ...valid, month: "2026-13" }, { ...valid, kind: "delete" }, { ...valid, requestId: "1" },
    { ...valid, invoiceIds: [] }, { ...valid, invoiceIds: [INV1, INV1] }, { ...valid, invoiceIds: ["x"] }, { ...valid, invoiceIds: undefined },
    { ...valid, invoiceIds: Array.from({ length: 51 }, (_, n) => `60000000-0000-4000-8000-${String(n).padStart(12, "0")}`) },
    { ...valid, reason: "   " }, { ...valid, reason: "字".repeat(501) }, null, "x"]) assert.equal(b124.parseStopInput(bad), null, JSON.stringify(bad));
  assert.ok(b124.parseStopInput({ ...valid, reason: "字".repeat(500) }));
});

test("OFF answers off before the input is read; denials and roles never reach the gateway", async () => {
  need();
  const never = (async () => { throw new Error("B-124 S2: transaction opened"); }) as never;
  const input = new Proxy({}, { get() { throw new Error("B-124 S2: input read while OFF"); } });
  assert.deepEqual(await b124.stopLeaseEndBill(admin, input, { enabled: async () => false, transaction: never }), { ok: false, reason: "off" });
  assert.deepEqual(await b124.stopLeaseEndBill(admin, input, { enabled: async () => { throw new Error("lookup"); }, transaction: never }), { ok: false, reason: "retry" });
  assert.equal(await b124.leaseEndEnabledForOrg(ORG, { v3: async () => { throw new Error("x"); } }), false);
  assert.equal(await b124.leaseEndEnabledForOrg(ORG, { v3: async () => true, item: async () => false }), false);
  assert.equal(await b124.leaseEndEnabledForOrg(ORG, { v3: async () => false, item: async () => true }), false);
  assert.equal(await b124.leaseEndEnabledForOrg(ORG, { v3: async () => true, item: async () => true }), true);
  for (const s of [{ ...admin, role: "accountant" as const }, { ...admin, role: "maintenance" as const }, { ...admin, kind: "tenant" as const, role: null }, { ...admin, kind: "owner" as const, role: null }])
    assert.deepEqual(await b124.stopLeaseEndBill(s, valid, { enabled: async () => true, transaction: never }), { ok: false, reason: "forbidden" }, `B-124 S2: ${s.kind}/${s.role} reached the writer`);
  assert.deepEqual(await b124.stopLeaseEndBill(admin, { ...valid, reason: "" }, { enabled: async () => true, transaction: never }), { ok: false, reason: "invalid" });
  assert.deepEqual(await b124.stopHistory({ ...admin, role: "maintenance" }, LEASE, "2026-11", { enabled: async () => true, transaction: never }), { state: "forbidden" });
});

test("the gateway call: pinned org/env, exact arguments, result mapping; 42501 is forbidden, a surprise is retry", async () => {
  need();
  const seen: unknown[][] = [];
  const tx = (result: unknown, fail?: unknown) => (async (user: string, fn: (c: unknown) => Promise<unknown>) => {
    assert.equal(user, admin.userId);
    return fn({ query: async (sql: string, args?: unknown[]) => {
      seen.push([sql, args]);
      if (fail && sql.includes("b124_stop_bill")) throw fail;
      return { rows: sql.includes("b124_stop_bill") ? [{ result }] : [] };
    } });
  }) as never;
  const deps = (result: unknown, fail?: unknown) => ({ enabled: async () => true, transaction: tx(result, fail) });
  assert.deepEqual(await b124.stopLeaseEndBill(admin, valid, deps({ status: "stopped", replayed: false })), { ok: true, status: "stopped", replayed: false });
  const call = seen.find(([sql]) => String(sql).includes("b124_stop_bill"))!;
  assert.deepEqual(call[1], [ORG, ORG, "live", admin.sessionId, REQ, LEASE, "2026-11-01", "written_off", "租客已搬走", [INV1, INV2]]);
  assert.ok(seen.some(([sql, args]) => String(sql).includes("app.active_org_id") && JSON.stringify(args) === JSON.stringify([ORG, "live"])));
  assert.deepEqual(await b124.stopLeaseEndBill(admin, valid, deps({ status: "already", replayed: true })), { ok: true, status: "already", replayed: true });
  assert.deepEqual(await b124.stopLeaseEndBill(admin, valid, deps({ status: "ineligible", code: "pending" })), { ok: false, reason: "ineligible", code: "pending" });
  assert.deepEqual(await b124.stopLeaseEndBill(admin, valid, deps({ status: "disabled" })), { ok: false, reason: "off" });
  assert.deepEqual(await b124.stopLeaseEndBill(admin, valid, deps(null, Object.assign(new Error("x"), { code: "42501" }))), { ok: false, reason: "forbidden" });
  assert.deepEqual(await b124.stopLeaseEndBill(admin, valid, deps({ status: "weird" })), { ok: false, reason: "retry" });
  await assert.doesNotReject(b124.stopLeaseEndBill(admin, valid, deps(null, new FlowError("errors.generic"))));
});

test("history parse is exact; an extra key (anything beyond the line) is a read failure", () => {
  need();
  const line = { kind: "void", reason: "r", amountMinor: "300000", currency: "TWD", month: "2026-11", charge: "rent", actor: "王怡君", at: "2026-12-02T10:15" };
  assert.deepEqual(b124.parseStopHistory([line]), [line]);
  for (const bad of [[{ ...line, extra: 1 }], [{ ...line, kind: "delete" }], [{ ...line, amountMinor: "0" }], [{ ...line, at: "x" }], {}]) assert.throws(() => b124.parseStopHistory(bad));
});

test("presentation: stopped-only is the status; paid or collectible keep theirs with the chip; lease-end replaces the due text", () => {
  need();
  const facts = (over: Partial<MoneyLeaseEnd>): MoneyLeaseEnd => ({ ended: true, endDate: "2026-11-30", stop: null, bills: [], canStop: true, canVoid: true, counted: true, ...over });
  const stop = { count: 1, amountMinor: "124000", kind: "void" as const, items: [{ charge: "utility" as const, kind: "void" as const }] };
  assert.deepEqual(b124.moneyStopPresentation("stopped", facts({ counted: false, stop })), { status: "stop", chip: null, history: true });
  assert.deepEqual(b124.moneyStopPresentation("paid", facts({ stop })), { status: "keep", chip: "void", history: true }, "B-124 S2: stop hidden behind paid");
  assert.deepEqual(b124.moneyStopPresentation("overdue", facts({ stop })), { status: "leaseEnd", chip: "void", history: true });
  assert.deepEqual(b124.moneyStopPresentation("overdue", facts({})), { status: "leaseEnd", chip: null, history: false });
  assert.deepEqual(b124.moneyStopPresentation("reported", facts({})), { status: "keep", chip: null, history: false });
  assert.deepEqual(b124.moneyStopPresentation("overdue", facts({ ended: false })), { status: "keep", chip: null, history: false });
  assert.deepEqual(b124.moneyStopPresentation("overdue", undefined), { status: "keep", chip: null, history: false });
});

test("SQL: OFF is the base text with written_off excluded; ON variants are read-only and carry the lease-end facts", () => {
  for (const sql of [BILLS_SUMMARY_SQL_FOR_TEST, BILLS_LIST_SQL_FOR_TEST]) {
    assert.match(sql, /i\.status NOT IN \('draft','void','written_off'\) AND i\.total_minor > 0/, "B-124 S2: written-off bill counted as receivable (money page)");
    assert.doesNotMatch(sql, /b124|lease_ended|'ended'/, "B-124 S2: the OFF text changed beyond the written_off exclusion");
  }
  for (const sql of [(money as unknown as Record<string, string>).B124_BILLS_SUMMARY_SQL_FOR_TEST, (money as unknown as Record<string, string>).B124_BILLS_LIST_SQL_FOR_TEST]) {
    assert.ok(sql.includes(PENDING_TENANT_REPORT_SQL));
    assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|TRUNCATE|MERGE|CREATE|ALTER|DROP|GRANT|REVOKE)\b/i);
    assert.doesNotMatch(sql, /\bFOR\s+(UPDATE|SHARE|NO KEY UPDATE|KEY SHARE)\b/i);
    assert.match(sql, /app\.b124_lease_ended\(t\.lease_status, t\.terminated_on, t\.moved_out_on, \(SELECT c\.today FROM calendar c\)\)/);
    assert.match(sql, /l\.status IN \('pending_signature','active','ended','terminated','cancelled'\)/);
  }
  assert.match((money as unknown as Record<string, string>).B124_BILLS_LIST_SQL_FOR_TEST, /FROM b124_rows b/);
  assert.match((money as unknown as Record<string, string>).B124_BILLS_LIST_SQL_FOR_TEST, /ORDER BY b\.due_date, b\.lease_id LIMIT \$7/);
  // Spec-Change: MGT-157-AC15. A stopped month counts what was received before; without that it stays out, as before.
  assert.match((money as unknown as Record<string, string>).B124_BILLS_SUMMARY_SQL_FOR_TEST, /FROM b124_counted WHERE currency_count <> 1/);
  assert.match((money as unknown as Record<string, string>).B124_BILLS_SUMMARY_SQL_FOR_TEST, /b124_counted AS \(\s+SELECT \* FROM b124_rows WHERE counted OR filter_status = 'paid'/, "stopped-only rows stay out of counts and totals");
  assert.match((money as unknown as Record<string, string>).B124_BILLS_LIST_SQL_FOR_TEST, /sp\.status = 'submitted'/);
});

// The approved P52 strings, verbatim (stories.md § Round 11; screens.md R11-*).
const APPROVED = ["已退租・待收", "不再收這筆", "寄提醒", "不再收這筆帳單？", "帳單開錯了（作廢）", "收不回來了（轉呆帳）", "原因", "確定", "取消",
  "此筆將不再計入應收款項。租客會看到此筆已停止收取，但看不到原因。", "已作廢", "已轉呆帳", "看紀錄",
  // MGT-157-AC8a (CoS and Design 2026-12-23).
  "確定後無法復原，之後收到的款項也無法記錄在此筆帳單。",
  "{管理者}把{帳單}{作廢／轉呆帳}・原因：{原因}・{時間}"];
test("copy: every approved string is in the lane verbatim; the history line keeps the approved order", () => {
  need();
  const zh = leaseEndLane.leaseEndCopy("zh-TW");
  const values = Object.values(zh);
  for (const s of APPROVED.slice(0, -1)) assert.ok(values.includes(s), `B-124 S2: missing approved string ${s}`);
  assert.equal(zh.historyLine.replace("{actor}", "{管理者}").replace("{bill}", "{帳單}").replace("{action}", "{作廢／轉呆帳}").replace("{reason}", "{原因}").replace("{time}", "{時間}"), APPROVED.at(-1));
  assert.equal(zh.movedOut.replace("{date}", "11/30"), "11/30 已搬出");
  assert.deepEqual(Object.keys(leaseEndLane.leaseEndCopy("en")).sort(), Object.keys(zh).sort());
});

const stub = ({ line, bills }: { line: string; bills: { id: string; label: string; paid: boolean }[] }) =>
  <button data-testid="money-stop" data-line={line} data-bills={bills.map(b => `${b.id}|${b.label}|${b.paid}`).join(",")}>不再收這筆</button>;
const uiOf = () => compile("src/components/v3/m/money/lease-end.tsx", {
  "../status-tag": { ManagerStatusTag }, "../../../../i18n/lanes/brand-v3-money": moneyCopy,
  "@/components/link": { __esModule: true, default: "a" }, "../../../../i18n/lanes/b124-lease-end": leaseEndLane,
  "../../../../server/b124-lease-end": b124, "../../../../server/format": format, "./stop-dialog": { StopBillButton: stub },
}) as typeof import("../components/v3/m/money/lease-end");
const viewOf = () => compile("src/components/v3/m/money/money.tsx", {
  "../../month-switch": { MonthSwitch },
  "../wide-status": { WideStatus }, "../../completion-check": { CompletionCheck },
  "@/components/link": { __esModule: true, default: "a" }, "../../../../i18n": i18n,
  "../responsive-list": { ResponsiveList }, "./wide-money": { WideMoneyTable }, "./action-cell": { billActionCell }, "../../../../i18n/lanes/brand-v3-money": moneyCopy, "../../../../i18n/lanes/brand-v3": brand, "../../../../i18n/lanes/notification-center": center,
  "../../../../server/actions": { actionConfirmPayment: async () => {} },
  "../../../../server/money-page": { isMoneySummaryTab, moneyReadStatus, adjacentMoneyMonth: () => "2026-10", moneyBillMatchesTab: (row: MoneyMonthBill, tab: string) => tab === "all" || row.status === tab,
    moneyHref: (m: string, t: string) => `/m/payments?month=${m}&tab=${t}` },
  "../../../../server/perms": perms, "../../../../server/format": format, "../../../../server/sandbox-data": { displaySampleName: (n: string) => n },
  "../../../ui": { ErrorBanner: () => null }, "../../role-avatar": { RoleAvatar: () => null },
  "./reject-feedback": { MoneyRejectReadResult },
  "../../../../i18n/lanes/brand-v3-own-status": ownStatus, "../../../../i18n/lanes/brand-v3-pay-confirm": payConfirmCopy,
  "../../../../i18n/lanes/brand-v3-mgt169": mgt169, "../../../../i18n/lanes/brand-v3-mgt226": mgt226, "./rejected-toast": { RejectedToast: () => null }, "./screenshot": { ConfirmScreenshot: () => null }, "../status-tag": { ManagerStatusTag: ({ children }: { children?: React.ReactNode }) => children },
}).MoneyPage as typeof View;
const row = (status: MoneyMonthBill["status"], leaseId: string, leaseEnd?: MoneyLeaseEnd): MoneyMonthBill => ({ leaseId, status, month: "2026-11", place: "和平東路一段 5 樓",
  tenantName: "陳怡君", currency: "TWD", dueDate: "2026-11-05", propertyToday: "2026-12-02", totalMinor: "300000", confirmedMinor: status === "paid" ? "300000" : "0",
  remainingMinor: status === "paid" ? "0" : "300000", ...(leaseEnd ? { leaseEnd } : {}) });
const RENT = { id: INV1, charge: "rent" as const, amountMinor: "300000", paid: false };
const ended = (over: Partial<MoneyLeaseEnd> = {}): MoneyLeaseEnd => ({ ended: true, endDate: "2026-11-30", stop: null, bills: [RENT], canStop: true, canVoid: true, counted: true, ...over });
function page(rows: MoneyMonthBill[], leaseEnd?: Partial<import("../components/v3/m/money/lease-end").LeaseEndView>, session: Session = admin) {
  const bills = { state: "ready" as const, month: "2026-11", today: "2026-12-02", timezone: "Asia/Taipei", population: "rent_roll_active_unarchived" as const,
    counts: { all: rows.length, paid: 0, reported: 0, overdue: rows.length, due_today: 0, future: 0 }, filteredCount: rows.length, totals: [],
    outstanding: { leaseCount: 0, currencies: [] }, rows, nextCursor: null };
  const reports = { state: "forbidden" as const };
  need();
  const le = leaseEnd ? { ui: uiOf().leaseEndUi, canStop: true, canRead: true, remind: true, history: null, ...leaseEnd } : undefined;
  return renderToStaticMarkup(React.createElement(viewOf(), { session, month: "2026-11", tab: "all", bills, reports, leaseEnd: le }));
}

test("render (flag ON): lease-end badge + sub-line + 寄提醒/不再收這筆 for admin; accountant gets labels and 看紀錄 only", () => {
  need();
  const html = page([row("overdue", LEASE, ended())], {});
  // Spec-Change: Design 12/21 (c). The lease-end note wraps independently of the due date.
  assert.ok(html.includes(`${row("overdue", LEASE).tenantName}・<span class="v3-money-due-date">2026年11月5日 到期</span>・11/30 已搬出`));
  assert.match(html, /data-testid="money-lease-end">[^]*?逾期未繳/);
  assert.doesNotMatch(html, /已退租・待收</);
  assert.match(html, /href="\/m\/rent\/remind\/30000000-0000-4000-8000-000000000001"[^>]*>寄提醒/);
  assert.match(html, /data-testid="money-stop" data-line="和平東路一段 5 樓・陳怡君" data-bills="60000000-0000-4000-8000-000000000001\|11 月租金・NT\$3,000\|false"/);
  const two = page([row("overdue", LEASE, ended({ bills: [RENT, { id: INV2, charge: "utility", amountMinor: "124000", paid: true }] }))], {});
  assert.match(two, /data-bills="[^"]*11 月租金・NT\$3,000\|false,60000000-0000-4000-8000-000000000002\|11 月電費・NT\$1,240\|true"/, "B-124 S2: the dialog does not list the row's bills");
  const acc = page([row("overdue", LEASE, ended({ stop: { count: 1, amountMinor: "100", kind: "written_off", items: [{ charge: "utility", kind: "written_off" }] } }))], { canStop: false, remind: false }, { ...admin, role: "accountant" });
  assert.match(acc, /逾期未繳/); assert.match(acc, /data-testid="money-stop-chip">11 月電費 已轉呆帳/); assert.match(acc, /看紀錄/);
  assert.doesNotMatch(acc, /money-stop"|寄提醒/);
});

test("render: stopped-only shows the stop label and amount, no 寄提醒; paid + stop keeps 已繳 with the chip and 看紀錄", () => {
  need();
  const stopped = page([row("stopped", LEASE, ended({ counted: false, canStop: false, bills: [], stop: { count: 1, amountMinor: "300000", kind: "written_off", items: [{ charge: "rent", kind: "written_off" }] } }))], {});
  assert.match(stopped, /data-testid="money-stopped">已轉呆帳/); assert.match(stopped, /NT\$3,000/); assert.match(stopped, /看紀錄/);
  assert.doesNotMatch(stopped, /寄提醒|money-stop"/);
  assert.doesNotMatch(stopped, /money-received-amount/, "nothing was received");
  // MGT-157-AC15: a part had been received before the write-off.
  const part = { ...row("stopped", LEASE, ended({ counted: false, canStop: false, bills: [], stop: { count: 1, amountMinor: "200000", kind: "written_off", items: [{ charge: "rent", kind: "written_off" }] } })), totalMinor: "100000", confirmedMinor: "100000", remainingMinor: "0" };
  const received = page([part], {});
  assert.match(received, /data-testid="money-stopped">已轉呆帳/); assert.match(received, /data-testid="money-received-amount">已繳 NT\$1,000</); assert.match(received, /看紀錄/); assert.match(received, /11\/30 已搬出/);
  assert.doesNotMatch(received, /寄提醒|money-stop"|還差/);
  const paid = page([row("paid", LEASE, ended({ canStop: false, bills: [], stop: { count: 1, amountMinor: "124000", kind: "void", items: [{ charge: "utility", kind: "void" }] } }))], {});
  assert.match(paid, /v3-check-tick/); assert.match(paid, /data-status-icon="i-ok"/); assert.match(paid, /data-testid="money-stop-chip">11 月電費 已作廢/, "B-124 S2: stop hidden behind paid (R11-ROW-MIXED)");
  assert.match(paid, /&amp;log=30000000-0000-4000-8000-000000000001#bill-/);
  const history = page([row("paid", LEASE, ended({ canStop: false, bills: [], stop: { count: 1, amountMinor: "124000", kind: "void", items: [{ charge: "utility", kind: "void" }] } }))], { history: { leaseId: LEASE, data: {
    state: "ready", lines: [{ kind: "void", reason: "租客已搬走，聯絡不上，金額不大。", amountMinor: "124000", currency: "TWD", month: "2026-11", charge: "utility", actor: "王怡君", at: "2026-12-02T10:15" }] } } });
  assert.match(history, /王怡君把11 月電費作廢・原因：租客已搬走，聯絡不上，金額不大。・12\/02 10:15/);
});

test("render (flag OFF): no B-124 string or element", () => {
  need();
  const html = page([row("overdue", LEASE)]);
  for (const s of ["已退租・待收", "不再收這筆", "寄提醒", "已作廢", "已轉呆帳", "看紀錄", "已搬出", "lease-end.css"]) assert.ok(!html.includes(s), `B-124 S2: ${s} shown while OFF`);
});

test("dialog: approved strings, 確定 the only solid button, only 轉呆帳 when money was received, GS-02 failure keeps input", () => {
  need();
  const dialog = compile("src/components/v3/m/money/stop-dialog.tsx", {
    "next/navigation": { useRouter: () => ({ refresh() {} }) }, "../../../../i18n/lanes/brand-v3-lease-end": leaseEndLane,
    "../../../../server/b124-actions": { stopLeaseEndBillAction: async () => ({ ok: true, status: "stopped", replayed: false }) },
    "./stop-sender": { createStopSender: () => ({ busy: false, send: async () => "saved" }) },
  }) as typeof import("../components/v3/m/money/stop-dialog");
  const rent = { id: INV1, label: "11 月租金・NT$3,000", paid: false }, elec = { id: INV2, label: "11 月電費・NT$1,240", paid: true };
  const form = (over: object = {}) => renderToStaticMarkup(React.createElement(dialog.StopBillForm, { locale: "zh-TW", line: "和平東路一段 5 樓・陳怡君",
    bills: [rent], ticked: [INV1], kind: null, reason: "", saving: false, failed: false, titleId: "t", ...over }));
  const html = form();
  for (const s of ["不再收這筆帳單？", "帳單開錯了（作廢）", "收不回來了（轉呆帳）", "原因", "必填", "此筆將不再計入應收款項。租客會看到此筆已停止收取，但看不到原因。", "確定", "取消", "寫下為什麼不再收", "11 月租金・NT$3,000"]) assert.ok(html.includes(s), s);
  assert.equal((html.match(/btn pri/g) ?? []).length, 1);
  assert.match(html, /maxLength="500"|maxlength="500"/i); assert.match(html, /required=""/);
  assert.doesNotMatch(html, /money-stop-bill"/, "one bill: no checkbox list");
  // MGT-157-AC8 amended (Q13 = A): two bills → checkboxes, as ticked; the choice applies to the ticked ones only.
  const both = form({ bills: [rent, elec], ticked: [INV1, INV2] });
  assert.equal((both.match(/type="checkbox"[^>]*checked=""/g) ?? []).length, 2, "B-124 S2: the row's bills are not all ticked by default");
  // R11-STOP-PARTPAID (Q12 = A): a ticked bill with money against it → 作廢 disabled with the approved line.
  const voidOf = (h: string) => h.match(/<input[^>]*data-testid="money-stop-void"[^>]*>/)?.[0] ?? "";
  assert.match(voidOf(both), /disabled=""/, "B-124 S2: void offered for a ticked bill with money against it");
  assert.match(both, /這張帳單已經收過一部分，不能作廢，只能轉呆帳。/);
  const unpaidOnly = form({ bills: [rent, elec], ticked: [INV1] });
  assert.doesNotMatch(voidOf(unpaidOnly), /disabled=""/); assert.doesNotMatch(unpaidOnly, /不能作廢/);
  assert.match(form({ ticked: [] }), /disabled="" aria-busy="false" data-testid="money-stop-confirm"/, "no ticked bill: 確定 disabled");
  const failed = form({ failed: true, reason: "原本的原因", kind: "written_off" });
  assert.match(failed, /沒有存成功，請再試一次。/); assert.match(failed, />再試一次</); assert.match(failed, /原本的原因/);
  // MGT-157-AC8a: it can't be undone. There from the start and for both choices, after the note, and read with 「確定」.
  for (const state of [html, both, failed, form({ kind: "void" }), form({ kind: "written_off" })]) {
    assert.match(state, /但看不到原因。<\/p><p class="v3-money-stop-note" id="t-final" data-testid="money-stop-final">確定後無法復原，之後收到的款項也無法記錄在此筆帳單。<\/p>/);
    assert.match(state, /<button type="submit"[^>]*aria-describedby="t-final"/);
  }
  assert.match(form({ locale: "en" }), /This can&#x27;t be undone, and money you receive later can&#x27;t be recorded on this bill\./);
});

test("the server action applies consent first and delegates to the flag-first gate", () => {
  need();
  const src = read("src/server/b124-actions.ts");
  assert.match(src, /^"use server";[\s\S]*await requireCurrentConsent\(\);\s*const session = await getSession\(\);\s*if \(!\(await leaseEndEnabledForOrg\(session\.orgId\)\)\) notFound\(\);\s*return stopLeaseEndBill\(session, input\);/);
  assert.match(read("src/server/b124-lease-end.ts"), /if \(!\(await \(deps\.enabled \?\? leaseEndEnabledForOrg\)\(input\.orgId\)\)\) return \{ ok: false, reason: "off" \};\s*const session = await guardEffectiveSession\(input, "leases\.edit"\);/);
  const entry = JSON.parse(read("src/server/b017-entry-permissions.json")) as Record<string, unknown>;
  assert.equal(entry["src/server/b124-actions.ts#stopLeaseEndBillAction"], "leases.edit");
  assert.match(read("ops/flags.yaml"), /^ {2}lease_end_invoices:$/m);
});

// T-SWEEP: a void-only invoice predicate (status <> 'void' / NOT IN ('draft','void')) would count a written-off bill as
// owed. Every remaining occurrence is reviewed below (file → count, with why it is safe); a new one fails the build.
const REVIEWED: Record<string, [number, string]> = {
  "src/server/taipower-bill.ts": [5, "Spec-Change: MGT-198 AC2 to AC4b, status of expenses (4) and of one electricity registration, not invoices"],
  "supabase/migrations/20261231235360_mgt198_taipower_payer.sql": [2, "Spec-Change: MGT-198-AC4, fn_expense_locks as before (owner_statements status) and the one-bill-per-day constraint (expenses status), not invoices"],
  "supabase/migrations/20261231234960_mgt185a_deposit_hold.sql": [1, "Spec-Change: MGT-185-AC2, a written-off deposit bill was issued, so the deposit is never asked for or billed again"],
  "supabase/migrations/20261231235590_mgt224_deposit_before_signing.sql": [3, "Spec-Change: MGT-224-AC2, which deposit was billed, not who owes it: a written-off bill was issued, so its deposit is never billed again (as MGT-185-AC2); the bill that is being made now is never written off"],
  "src/server/import-deposit-list.ts": [1, "MGT-185a-AC5: is the deposit on a bill already? A written-off one was issued too, so the lease can't be picked (as MGT-185-AC2); no balance"],
  "src/server/imported-lease-terms.ts": [1, "MGT-201: a written-off bill was issued too, so it locks the start date and bounds the end date; no balance"],
  "src/server/b3-money-month.ts": [1, "Spec-Change: docs/j32/C-design.md § Bill-level 看紀錄 (MGT-136-AC1, hub #336; row rule agreed by Design 12/06): history identity only; written_off counts toward ambiguity, never receivable totals"],
  "supabase/migrations/20261215090000_j32_c_deposit.sql": [2, "MGT-169-AC6 amended: app.deposit_settlement_records status filters, not invoices"],
  "supabase/migrations/20261231140000_j32_a1_set_based_full_bill_plan.sql": [1, "deposit_settlement_records status, not invoices"],
  "src/server/queries.ts": [4, "dashboard 'billed' keeps written_off (it was billed, OQ-9), two utility runs and one owner_statements roster check"],
  "src/server/statement-current.ts": [1, "MGT-27: current projection filters owner_statements.status only, no invoice balance"],
  "supabase/migrations/20261231130000_stmt_v1b_version_details.sql": [1, "MGT-27: app.statement_document filters owner_statements.status only, no invoice balance"],
  "supabase/migrations/20261231235520_report_row_headings.sql": [1, "MGT-213: the same app.statement_document with three more returned fields; owner_statements.status only"],
  "supabase/migrations/20261231235610_report_fee_limited.sql": [1, "MGT-213-AC5: the same app.statement_document with one more returned field; owner_statements.status only"],
  "src/server/move-in-invoice.ts": [1, "move-in existence check at signing, no sum"],
  "src/server/move-in-preview.ts": [1, "move-in existence check, no sum"],
  "src/server/utility-reconciliation.ts": [1, "utility_allocation_runs status"],
  "src/server/repairs.ts": [1, "expenses status"],
  "src/server/vendor-repair.ts": [1, "expenses status"],
  "src/server/vendor-repair-rules.ts": [1, "Spec-Change: MGT-218, whether a repair has an expense that counts: expenses status, no invoice read"],
  "src/server/b3-today-kinds.ts": [1, "owner_statements status"],
  "src/server/utility-posting.ts": [2, "utility bills / runs status"],
  "src/server/domain.ts": [3, "utility bills and owner_statements status"],
  "src/server/utility-expense.ts": [3, "expenses status"],
  "src/server/expenses.ts": [5, "expenses / statements status; Spec-Change: the fifth is the repeated-press check on the expense itself, no invoice read"],
  "supabase/migrations/20261018120000_schema.sql": [2, "invoice CHECK + a utility reader"],
  "supabase/migrations/20261028130000_utility_charge_posting.sql": [10, "utility runs / allocation lines"],
  "supabase/migrations/20261028150000_utility_vacant_expense.sql": [1, "expenses"],
  "supabase/migrations/20261028160000_utility_run_draft_reuse.sql": [3, "utility runs / expenses"],
  "supabase/migrations/20261028180000_utility_owner_lines.sql": [1, "expenses"],
  "supabase/migrations/20261023160000_expense_statement_index.sql": [1, "statements"],
  "supabase/migrations/20261030120000_org_scoped_reversal_audit.sql": [1, "utility run status"],
  "supabase/migrations/20261031100211_b001_esign_activation.sql": [2, "move-in existence at activation"],
  "supabase/migrations/20261031100213_b001_zero_first_invoice.sql": [1, "move-in existence at activation"],
  "supabase/migrations/20261031100216_b001_invoices_index_concurrently.sql": [2, "move-in existence index"],
  "supabase/migrations/20261115170100_b3_staff_repair_turns.sql": [1, "expenses"],
  "supabase/migrations/20261231120000_b3_staff_proxy_decline.sql": [1, "expenses (unchanged M2 predicate)"],
  "supabase/migrations/20261231234500_b3_vendor_direct_decline.sql": [1, "expenses (unchanged M2 predicate)"],
  "supabase/migrations/20261115170200_b3_vendor_repair_turn.sql": [1, "expenses"],
  "supabase/migrations/20261117110000_b092_owner_units.sql": [1, "superseded by the B-124 counted patch (20261121210000)"],
  "supabase/migrations/20261117120000_b092_owner_unit.sql": [1, "superseded by the B-124 counted patch (20261121210000)"],
  "supabase/migrations/20261121210000_b124_s2_bill_stop.sql": [1, "the patch's own search text"],
  "supabase/migrations/20270101000040_owner_group_states.sql": [2, "Spec-Change: PLT-60, the month of a room in an owners' group. A written-off bill is read on purpose: its month then says that it isn't clear, never that something is owed or paid"],
  "supabase/migrations/20261231235900_paper_lease_correction.sql": [2, "MGT-201-AC10: which bills a paper lease has. A written-off one counts, so it keeps its bill; only an open one is ever replaced"],
  "src/server/b124-reviewed-edits.ts": [2, "the byte pins' baseline search text"],
  "supabase/migrations/20261216090000_mgt170_postlease_electricity.sql": [2, "MGT-170 latest sent deduction and staff view filters on deposit_settlement_records, not invoices; S2b consumption includes all invoice statuses"],
  "supabase/migrations/20261123160000_b011_s1a_deposit_settlement.sql": [3, "deposit_settlement_records status (one live settlement per lease), not invoices"],
  "supabase/migrations/20261123180000_b011_s1b_refund_topup.sql": [1, "app.b011_view's deposit_settlement_records status (unchanged S1a line), not invoices"],
  "supabase/migrations/20261125120000_b011_s1c_settlement_evidence.sql": [1, "app.b011_view's r.status filter on app.deposit_settlement_records (unchanged S1a/S1b); no invoice read"],
  "supabase/migrations/20261127200000_b011_receipt_record_stale.sql": [1, "MGT-110-AC11: unchanged settlement-record filter in new overload; no invoice read"],
  "supabase/migrations/20261205130000_b135b_receipt_stamp.sql": [1, "Spec-Change: B-135(b) PR 3; b011_receipt_write's unchanged settlement-record filter, no invoice read"],
  "supabase/migrations/20261202090000_b135_deposit_custodian.sql": [2, "Spec-Change: hub #293 B-135 (c); unchanged settlement-record filters in both receipt writers, no invoice read"],
  "supabase/migrations/20261203090000_1124b_320_settlement_dual_authorize.sql": [1, "Spec-Change: 1124b #320 Split by duty; b011_open's unchanged deposit_settlement_records status filter (S1a body), no invoice read"],
  "supabase/migrations/20261127100000_b011_mgt110_receipts.sql": [4, "Spec-Change: PR-097(a), Round 33 MGT-110-AC10; settlement-record status only (including void draft refresh), no invoice reads"],
  "supabase/migrations/20261126150000_b011_s1c_lpq69.sql": [1, "Spec-Change: 20-build/specs/B-011.md LPQ-69; same settlement-record filter, no invoice read"],
};
test("T-SWEEP: no new void-only invoice reader outside the reviewed list", () => {
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
  const files = [...walk("src").filter(f => /\.tsx?$/.test(f) && !/\.(test|spec)\.tsx?$/.test(f) && !f.includes("/fixtures/")), ...walk("supabase/migrations").filter(f => f.endsWith(".sql"))];
  const pattern = /NOT IN \('draft', ?'void'\)|status ?<> ?'void'/g;
  const found: Record<string, number> = {};
  for (const f of files) { const n = (read(f).match(pattern) ?? []).length; if (n) found[f] = n; }
  for (const [file, n] of Object.entries(found)) {
    assert.ok(REVIEWED[file], `B-124 S2: new void-only invoice reader in ${file} (${n}); exclude written_off or review it here`);
    assert.equal(n, REVIEWED[file][0], `B-124 S2: new void-only invoice reader in ${file} (${n} vs reviewed ${REVIEWED[file][0]})`);
  }
  // Superseded owner readers really are patched by the B-124 migration.
  const sql = read("supabase/migrations/20261121210000_b124_s2_bill_stop.sql");
  assert.match(sql, /ARRAY\['app\.b092_owner_units\(uuid,uuid,text,uuid\)', 'app\.b092_owner_unit\(uuid,uuid,text,uuid,uuid,uuid\)'\]/);
});

test("lease-end.css is wholly v3-scoped and loaded only with the flag", async () => {
  need();
  const postcss = (await import("postcss")).default;
  const css = postcss.parse(read("public/brand/v3/lease-end.css"));
  let rules = 0;
  css.walkRules(rule => { rules += 1; for (const s of rule.selectors) assert.ok(s.startsWith('html[data-brand="v2"][data-brand-v3]'), s); });
  css.walkDecls(d => assert.doesNotMatch(d.value, /#[0-9a-f]{3,8}\b/i, d.toString()));
  assert.ok(rules > 5);
  // One top-level shape either way (J3.9 rework: no remount/duplicate toast); the stylesheet still loads only with the flag.
  assert.match(read("src/components/v3/m/money/page.tsx"), /return <>\{leaseEnd \? <link rel="stylesheet" href="\/brand\/v3\/lease-end\.css" \/> : null\}\{page\}<\/>;/);
});

// Codex code r1 BLOCKING 1 / r2 / PR-059 (a): the request key lives until a definite outcome for that key, and an
// unresolved attempt reconciles its receipt before success is shown. Each sequence below is mutation-proved (PR body).
type Answer = Awaited<ReturnType<typeof b124.stopLeaseEndBill>> | "throw";
type Stored = Awaited<ReturnType<typeof b124.stopReceipt>> | "throw";
async function senderHarness() {
  const mod = await import("../components/v3/m/money/stop-sender").catch(() => null);
  assert.ok(mod, "B-124 S2: no request-key lifecycle (stop-sender) — a retry after a lost reply cannot replay");
  let n = 0;
  const sent: Record<string, unknown>[] = [], looked: string[] = [], answers: Answer[] = [], receipts: Stored[] = [];
  const s = mod.createStopSender(async input => { sent.push(input as Record<string, unknown>); const a = answers.shift()!; if (a === "throw") throw new Error("lost"); return a; },
    async id => { looked.push(id); const r = receipts.shift()!; if (r === "throw") throw new Error("lookup lost"); return r; },
    () => `40000000-0000-4000-8000-00000000000${++n}`);
  return { s, sent, looked, answers, receipts };
}
const STOP = { leaseId: LEASE, month: "2026-11", kind: "written_off" as const, reason: "r", invoiceIds: [INV1] };

test("sender, sequence 1: reply to A lost; the retry meets an inner flag failure (off); the key stays; the receipt replays A", async () => {
  need();
  const h = await senderHarness();
  h.answers.push("throw", { ok: false, reason: "off" });
  assert.equal(await h.s.send(STOP), "retry");
  h.receipts.push({ state: "none" }); // first retry: no receipt visible yet → a fresh send with the SAME key, answered off
  assert.equal(await h.s.send(STOP), "retry");
  assert.notEqual(h.s.key, null, "B-124 S2: an off answer after an unresolved send dropped the key");
  assert.equal(h.sent[1].requestId, h.sent[0].requestId, "B-124 S2: a retry used a new request id");
  h.receipts.push({ state: "saved" });
  assert.equal(await h.s.send(STOP), "saved");
  assert.equal(h.sent.length, 2, "B-124 S2: a stored success was sent again (a new command could stop another bill)");
  assert.deepEqual(h.looked, [h.sent[0].requestId, h.sent[0].requestId]);
  assert.equal(h.s.key, null);
});

test("sender, sequence 2: an ineligible receipt whose reply was lost; an edited resend shows ineligible, never success", async () => {
  need();
  const h = await senderHarness();
  h.answers.push("throw");
  assert.equal(await h.s.send(STOP), "retry");
  h.receipts.push({ state: "ineligible", code: "pending" });
  assert.equal(await h.s.send({ ...STOP, reason: "edited" }), "ineligible", "B-124 S2: an ineligible receipt closed as success");
  assert.equal(h.sent.length, 1, "the edited resend is reconciled, not sent");
  assert.equal(h.s.key, null);
});

test("sender, sequence 3: a transport failure before delivery, then a real forbidden: no success at any point", async () => {
  need();
  const h = await senderHarness();
  h.answers.push("throw", { ok: false, reason: "forbidden" });
  assert.equal(await h.s.send(STOP), "retry");
  h.receipts.push({ state: "none" });
  assert.equal(await h.s.send(STOP), "retry", "B-124 S2: a real forbidden after a transport failure showed success");
  for (const stored of [{ state: "forbidden" }, { state: "off" }, { state: "unknown" }, "throw"] as Stored[]) {
    h.receipts.push(stored);
    assert.equal(await h.s.send({ ...STOP, reason: "edited" }), "retry", `B-124 S2: ${JSON.stringify(stored)} receipt showed success`);
  }
  assert.equal(h.sent.length, 2, "an unknown receipt sends nothing");
  assert.notEqual(h.s.key, null); assert.equal(new Set(h.sent.map(x => x.requestId)).size, 1);
});

test("sender: definite outcomes end the key; every other answer keeps it", async () => {
  need();
  for (const [answer, outcome, ends] of [
    [{ ok: true, status: "stopped", replayed: false }, "saved", true], [{ ok: true, status: "already", replayed: true }, "saved", true],
    [{ ok: false, reason: "ineligible", code: "paid" }, "ineligible", true],
    [{ ok: false, reason: "retry" }, "retry", false], [{ ok: false, reason: "off" }, "retry", false],
    [{ ok: false, reason: "forbidden" }, "retry", false], [{ ok: false, reason: "invalid" }, "retry", false], ["throw", "retry", false],
  ] as const) {
    const h = await senderHarness();
    h.answers.push(answer as Answer);
    assert.equal(await h.s.send(STOP), outcome, JSON.stringify(answer));
    assert.equal(h.s.key === null, ends, `B-124 S2: ${JSON.stringify(answer)} ${ends ? "kept" : "dropped"} the key`);
  }
});

// The real StopBillButton in a local headless browser (React state, the real sender): the first 確定 commits on the
// server but its reply is lost; 再試一次 reconciles the receipt (saved) and closes once, sending nothing new. A second
// dialog: an ineligible receipt behind a lost reply shows the ineligible line after an edited resend.
// Skips (explicitly) when no browser exists, like b059's mounted form test.
test("StopBillButton mounted: lost reply → receipt saved closes once; ineligible receipt shows the ineligible line", { timeout: 120000 }, async t => {
  need();
  const { build } = await import("esbuild");
  const { chromium } = await import("@playwright/test");
  const { existsSync } = await import("node:fs");
  const system = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const executablePath = existsSync(chromium.executablePath()) ? undefined : existsSync(system) ? system : null;
  if (executablePath === null) { t.skip("No local Chromium or Chrome for the mounted dialog test"); return; }
  const bundle = await build({
    stdin: { contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { StopBillButton } from "./src/components/v3/m/money/stop-dialog";
      window.refreshed = 0; window.calls = []; window.lookups = [];
      window.submit = input => new Promise((resolve, reject) => window.calls.push({ input, resolve, reject }));
      window.receipt = id => new Promise(resolve => window.lookups.push({ id, resolve }));
      window.mount = () => createRoot(document.getElementById("root")).render(
        <StopBillButton locale="zh-TW" leaseId="${LEASE}" month="2026-11" line="和平東路一段 5 樓・陳怡君"
          bills={[{ id: "${INV1}", label: "11 月租金・NT$3,000", paid: false }, { id: "${INV2}", label: "11 月電費・NT$1,240", paid: true }]}
          submit={input => window.submit(input)} receipt={id => window.receipt(id)} />);
    `, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"test"' },
    plugins: [appReact, { name: "stubs", setup(b) {
      b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "next-navigation", namespace: "stub" }));
      b.onResolve({ filter: /b124-actions$/ }, () => ({ path: "actions", namespace: "stub" }));
      b.onLoad({ filter: /^next-navigation$/, namespace: "stub" }, () => ({ contents: "export const useRouter = () => ({ refresh: () => { window.refreshed += 1; } });", loader: "js" }));
      b.onLoad({ filter: /^actions$/, namespace: "stub" }, () => ({ contents: "export const stopLeaseEndBillAction = () => { throw new Error('real action used'); }; export const stopReceiptAction = stopLeaseEndBillAction;", loader: "js" }));
    } }],
  });
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  type W = { calls: { input: Record<string, string>; resolve: (v: unknown) => void; reject: (e: unknown) => void }[];
    lookups: { id: string; resolve: (v: unknown) => void }[]; refreshed: number };
  const INV1_ID = INV1;
  const run = async () => {
    const page = await browser.newPage();
    await page.route("**/*", route => route.request().url() === "http://127.0.0.1/"
      ? route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }) : route.abort());
    await page.goto("http://127.0.0.1/");
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(() => (window as unknown as { mount: () => void }).mount());
    const state = () => page.evaluate(() => {
      const w = window as unknown as W;
      return { calls: w.calls.map(c => c.input), lookups: w.lookups.map(l => l.id), refreshed: w.refreshed,
        open: !!document.querySelector('[data-testid="money-stop-dialog"]'),
        failed: document.querySelector('[data-testid="money-stop-failed"]')?.textContent ?? null,
        reason: (document.querySelector('[data-testid="money-stop-reason"]') as HTMLTextAreaElement | null)?.value ?? null };
    });
    await page.click('[data-testid="money-stop"]');
    await page.click('[data-testid="money-stop-write-off"]');
    await page.fill('[data-testid="money-stop-reason"]', "租客已搬走，聯絡不上。");
    await page.click('[data-testid="money-stop-confirm"]');
    await page.waitForFunction(() => (window as unknown as W).calls.length === 1);
    await page.evaluate(() => (window as unknown as W).calls[0].reject(new TypeError("Failed to fetch")));
    await page.waitForFunction(() => document.querySelector('[data-testid="money-stop-failed"]')?.textContent === "沒有存成功，請再試一次。");
    return { page, state };
  };
  // 1. The commit landed; its reply was lost. 再試一次 reconciles by the same key: a stored success closes once.
  {
    const { page, state } = await run();
    let s = await state();
    assert.equal(s.open, true); assert.equal(s.reason, "租客已搬走，聯絡不上。"); assert.equal(s.refreshed, 0);
    await page.click('[data-testid="money-stop-confirm"]');
    await page.waitForFunction(() => (window as unknown as W).lookups.length === 1);
    s = await state();
    assert.equal(s.lookups[0], s.calls[0].requestId, "B-124 S2: the retry did not reconcile the original key");
    await page.evaluate(() => (window as unknown as W).lookups[0].resolve({ state: "saved" }));
    await page.waitForFunction(() => !document.querySelector('[data-testid="money-stop-dialog"]'));
    s = await state();
    assert.equal(s.refreshed, 1); assert.equal(s.calls.length, 1, "B-124 S2: a stored success was sent again");
  }
  // 0. MGT-157-AC8 amended / R11-STOP-PARTPAID in the real dialog: both bills ticked, 作廢 disabled with the line;
  //    unticking the partly paid 電費 enables 作廢 and the send names the ticked rent bill only.
  {
    const page = await browser.newPage();
    await page.route("**/*", route => route.request().url() === "http://127.0.0.1/"
      ? route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }) : route.abort());
    await page.goto("http://127.0.0.1/");
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.evaluate(() => (window as unknown as { mount: () => void }).mount());
    await page.click('[data-testid="money-stop"]');
    assert.equal(await page.locator('[data-testid="money-stop-bill"]:checked').count(), 2, "B-124 S2: the row's bills are not all ticked by default");
    assert.equal(await page.isDisabled('[data-testid="money-stop-void"]'), true, "B-124 S2: void offered for a ticked bill with money against it");
    assert.equal(await page.textContent('[data-testid="money-stop-partpaid"]'), "這張帳單已經收過一部分，不能作廢，只能轉呆帳。");
    await page.locator('[data-testid="money-stop-bill"]').nth(1).uncheck();
    assert.equal(await page.isDisabled('[data-testid="money-stop-void"]'), false);
    await page.click('[data-testid="money-stop-void"]');
    await page.fill('[data-testid="money-stop-reason"]', "帳單開錯了");
    await page.click('[data-testid="money-stop-confirm"]');
    await page.waitForFunction(() => (window as unknown as W).calls.length === 1);
    const sent = await page.evaluate(() => (window as unknown as W).calls[0].input as unknown as { kind: string; invoiceIds: string[] });
    assert.deepEqual([sent.kind, sent.invoiceIds], ["void", [INV1_ID]], "B-124 S2: the stop did not apply to the ticked bills only");
    await page.close();
  }
  // 2. An ineligible receipt behind a lost reply: an edited resend shows the ineligible line, not success.
  {
    const { page, state } = await run();
    await page.fill('[data-testid="money-stop-reason"]', "改了原因");
    await page.click('[data-testid="money-stop-confirm"]');
    await page.waitForFunction(() => (window as unknown as W).lookups.length === 1);
    await page.evaluate(() => (window as unknown as W).lookups[0].resolve({ state: "ineligible", code: "pending" }));
    await page.waitForFunction(() => document.querySelector('[data-testid="money-stop-failed"]')?.textContent === "這筆帳單剛剛有變動，請重新整理再看一次。");
    const s = await state();
    assert.equal(s.open, true, "B-124 S2: an ineligible receipt closed as success"); assert.equal(s.refreshed, 0); assert.equal(s.calls.length, 1);
  }
});

// Codex code r1 BLOCKING 3: 寄提醒 is optional. A custom-role manager with stmt.view and leases.edit but without
// tenants.contact keeps the whole money page; only the reminder link is gone.
test("money page: a viewer without tenants.contact keeps the page (remind:false), not errors.forbidden", async () => {
  need();
  const forbidden = new FlowError("errors.forbidden");
  const reminders = compile("src/server/manual-reminders.ts", {
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: Session, key: string) => { if (key === "tenants.contact") throw forbidden; return s; } },
    "./b017-custom-role-governance": { assertCustomAuthorityOn: async () => {} },
    "./db": { many: async () => [], svc: async () => { throw new Error("no reminder read expected"); }, tx: async () => [] },
    "./notification-event-producers": { produceNotificationEvent: async () => {} },
  }) as typeof import("./manual-reminders");
  await assert.rejects(reminders.manualRemindersEnabled(admin), forbidden, "fixture: the helper itself throws for this role");
  let props: Record<string, unknown> | null = null;
  const ended = { ended: true, endDate: "2026-11-30", stop: null, bills: [RENT], canStop: true, canVoid: true, counted: true };
  const data = { month: "2026-11", tab: "all", bills: { state: "ready", rows: [{ leaseId: LEASE, status: "overdue", leaseEnd: ended }] }, reports: { state: "forbidden" } };
  const pageModule = compile("src/components/v3/m/money/page.tsx", {
    "next/navigation": { redirect: () => assert.fail("no bill= link here") },
    "../../../../server/b086-screenshots": { screenshotsEnabledForOrg: async () => false, openScreenshot: async () => assert.fail("OFF") },
    "./screenshot": { ConfirmScreenshot: () => null },
    "./open-topups": { OpenTopupLine: () => null }, "../../../../server/open-topups": { openTopups: async () => ({ state: "off" }) },
    "../../../../server/money-page": { readMoneyPage: async () => data, moneyHref: () => "/m/payments" },
    "../../../../server/b124-lease-end": { ...b124, leaseEndReadForOrg: async () => true, stopHistory: async () => ({ state: "ready", lines: [] }) },
    "../../../../server/manual-reminders": reminders, "../../../../server/repair-rules": { isUuid: () => true },
    "./money": { MoneyPage: (p: Record<string, unknown>) => { props = p; return null; } }, "./lease-end": { leaseEndUi: {} },
    "./reject-feedback": { MoneyRejectFeedback },
    "../../notifications/notifications": { NotificationContextLine: () => null, NotificationStyles: () => null },
    "../../../../lib/notification-context": { fromNotification: () => false, readNotificationContext: () => null },
    // B-057 S4 imports (daily_ops_pay_confirm OFF here: the page is exactly the body above).
    "../../../../server/b010-f1-audit": { proxyMoneyAudit: async () => assert.fail("OFF") },
    "../../../../server/b057-daily-ops-flags": { dailyOpsPayConfirmEnabledForOrg: async () => false },
    "../../../../server/actions": { actionConfirmPayment: async () => {} }, "../../../../server/b057-pay-confirm": { brandPayConfirm: async () => ({ state: "not_found" }) },
    // MGT-169 (harness only): read only for a submitted panel or ?rlog=, which this fixture never has.
    "../../../../server/b169-reject": { quietRejectAvailable: async () => assert.fail("only for a submitted panel") },
    "../../../../server/b169-history": { rejectedReportHistory: async () => assert.fail("only for ?rlog=") },
    "../../../../server/money-ways": { moneyWays: async () => [] }, "../../../../server/company-switches": { companySwitchOn: async () => false }, "./month-note": { MonthNote: () => null }, "../../../../server/brand-v4": { pageBrandV4: async () => false }, "../../../v4/staff-money": { moneyParamsV4: (params: unknown) => params, StaffMoneyV4: () => null },
    "../../../../server/line/staff-note": { paymentLineNotes: async () => new Map() }, "../../../../server/mgt195-after-confirm": { confirmedPayment: async () => assert.fail("OFF") }, "./confirmed-line": {},
    "../../../../server/errors": { FlowError }, "./confirm-panel": { moneyConfirmBannerError, MoneyLoading: () => null, PayConfirmDrawer: () => null },
    "../../../../i18n/lanes/brand-v3-pay-confirm": { payConfirmCopy: () => ({ title: "", emptyMonth: "" }) },
  }) as { MoneyMonthPage: (p: { session: Session; params: object }) => Promise<React.ReactElement> };
  const manager: Session = { ...admin, role: "manager", customRole: { orgId: ORG, userId: admin.userId, sessionId: admin.sessionId, nativeRole: "manager",
    assigned: true, keys: ["stmt.view", "leases.edit"], photos: false, audit: false } };
  const element = await pageModule.MoneyMonthPage({ session: manager, params: { month: "2026-11" } });
  renderToStaticMarkup(element);
  const view = (props as unknown as { leaseEnd: { remind: boolean; canStop: boolean } } | null)?.leaseEnd;
  assert.ok(view, "B-124 S2: the money page was rejected for a viewer without tenants.contact");
  assert.equal(view.remind, false); assert.equal(view.canStop, true);
});

test("SQL (Codex code r1 BLOCKING 2): the ON report queries share the ON bill population; OFF keeps the base text", () => {
  const m = money as unknown as Record<string, string>;
  for (const key of ["B124_REPORTS_SUMMARY_SQL_FOR_TEST", "B124_REPORTS_LIST_SQL_FOR_TEST"]) {
    assert.ok(m[key], `B-124 S2: ${key} missing (reports keep the old population while bills admit ended leases)`);
    assert.match(m[key], /l\.status IN \('pending_signature','active','ended','terminated','cancelled'\)/);
    assert.match(m[key], /app\.b124_lease_ended/);
    assert.doesNotMatch(m[key], /\b(INSERT|UPDATE|DELETE)\b|\bFOR\s+(UPDATE|SHARE)\b/i);
  }
  for (const key of ["REPORTS_SUMMARY_SQL_FOR_TEST", "REPORTS_LIST_SQL_FOR_TEST"]) assert.doesNotMatch(m[key], /b124|'ended'/);
});

// Codex confirm SHOULD: after a definite outcome the next command starts fresh. Rows A + B; tick only B; save (success,
// refresh); the page now lists only A; reopen and confirm → A is sent with a new key, B is never re-sent, and the
// success is A's own. Skips (explicitly) when no browser exists.
test("StopBillButton mounted: reopening after a single-bill success sends the remaining bill, never the stopped one", { timeout: 120000 }, async t => {
  need();
  const { build } = await import("esbuild");
  const { chromium } = await import("@playwright/test");
  const { existsSync } = await import("node:fs");
  const system = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const executablePath = existsSync(chromium.executablePath()) ? undefined : existsSync(system) ? system : null;
  if (executablePath === null) { t.skip("No local Chromium or Chrome for the mounted dialog test"); return; }
  const bundle = await build({
    stdin: { contents: `
      import React from "react";
      import { createRoot } from "react-dom/client";
      import { StopBillButton } from "./src/components/v3/m/money/stop-dialog";
      window.refreshed = 0; window.calls = []; window.lookups = [];
      // A server double that stops exactly the ticked bills; a stopped bill answers already.
      window.stopped = new Set();
      window.submit = async input => { window.calls.push(input);
        const fresh = input.invoiceIds.filter(id => !window.stopped.has(id));
        if (!fresh.length) return { ok: true, status: "already", replayed: false };
        fresh.forEach(id => window.stopped.add(id)); return { ok: true, status: "stopped", replayed: false }; };
      window.receipt = async id => { window.lookups.push(id); return { state: "none" }; };
      let root;
      window.render = bills => { root = root || createRoot(document.getElementById("root")); root.render(
        <StopBillButton locale="zh-TW" leaseId="${LEASE}" month="2026-11" line="和平東路一段 5 樓・陳怡君" bills={bills}
          submit={input => window.submit(input)} receipt={id => window.receipt(id)} />); };
    `, resolveDir: process.cwd(), loader: "tsx" },
    bundle: true, write: false, platform: "browser", jsx: "automatic", define: { "process.env.NODE_ENV": '"test"' },
    plugins: [appReact, { name: "stubs", setup(b) {
      b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "next-navigation", namespace: "stub" }));
      b.onResolve({ filter: /b124-actions$/ }, () => ({ path: "actions", namespace: "stub" }));
      b.onLoad({ filter: /^next-navigation$/, namespace: "stub" }, () => ({ contents: "export const useRouter = () => ({ refresh: () => { window.refreshed += 1; } });", loader: "js" }));
      b.onLoad({ filter: /^actions$/, namespace: "stub" }, () => ({ contents: "export const stopLeaseEndBillAction = () => { throw new Error('real action used'); }; export const stopReceiptAction = stopLeaseEndBillAction;", loader: "js" }));
    } }],
  });
  const browser = await launchMountedBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("**/*", route => route.request().url() === "http://127.0.0.1/"
    ? route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }) : route.abort());
  await page.goto("http://127.0.0.1/");
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const A = { id: INV1, label: "11 月租金・NT$3,000", paid: false }, B = { id: INV2, label: "11 月電費・NT$1,240", paid: false };
  type W = { calls: { invoiceIds: string[]; requestId: string; kind: string }[]; stopped: Set<string>; refreshed: number; render: (bills: unknown[]) => void };
  await page.evaluate(bills => (window as unknown as W).render(bills), [A, B]);
  // First command: only B.
  await page.click('[data-testid="money-stop"]');
  await page.locator('[data-testid="money-stop-bill"]').nth(0).uncheck();
  await page.click('[data-testid="money-stop-write-off"]');
  await page.fill('[data-testid="money-stop-reason"]', "電費收不回來");
  await page.click('[data-testid="money-stop-confirm"]');
  await page.waitForFunction(() => !document.querySelector('[data-testid="money-stop-dialog"]'));
  // The refreshed page lists only A.
  await page.evaluate(bills => (window as unknown as W).render(bills), [A]);
  await page.click('[data-testid="money-stop"]');
  assert.equal(await page.textContent('[data-testid="money-stop-single"]'), "11 月租金・NT$3,000");
  await page.click('[data-testid="money-stop-write-off"]');
  await page.fill('[data-testid="money-stop-reason"]', "租金收不回來");
  await page.click('[data-testid="money-stop-confirm"]');
  await page.waitForFunction(() => !document.querySelector('[data-testid="money-stop-dialog"]'));
  const s = await page.evaluate(() => { const w = window as unknown as W; return { calls: w.calls, stopped: [...w.stopped], refreshed: w.refreshed }; });
  assert.equal(s.calls.length, 2);
  assert.deepEqual(s.calls[0].invoiceIds, [INV2]);
  assert.deepEqual(s.calls[1].invoiceIds, [INV1], "B-124 S2: reopening after a single-bill success re-sent the stopped bill");
  assert.notEqual(s.calls[1].requestId, s.calls[0].requestId, "B-124 S2: the next command reused the finished key");
  assert.deepEqual(s.stopped.sort(), [INV1, INV2].sort(), "B-124 S2: A was not stopped (false success)");
  assert.equal(s.refreshed, 2);
});

// Payment review 2 (868f72aa): the REAL page and renderer with synthetic reader data and controlled flag results,
// modelled on the reviewer's harness. Only the reader, the flag lookup and the reminder lookup are stubbed.
const PAGE = path.resolve("src/components/v3/m/money/page.tsx");
const STOPPED_ROW = { leaseId: LEASE, month: "2026-11", place: "和平東路一段 5 樓", tenantName: "陳怡君", currency: "TWD", dueDate: "2026-11-05",
  propertyToday: "2026-11-22", totalMinor: "0", confirmedMinor: "0", remainingMinor: "0", status: "stopped",
  leaseEnd: { ended: true, endDate: "2026-11-01", counted: false, canStop: false, canVoid: false, bills: [],
    stop: { count: 1, amountMinor: "300000", kind: "written_off", items: [{ charge: "rent", kind: "written_off" }] } } };
const pageData = (rows: object[]) => ({ month: "2026-11", tab: "all", reports: { state: "forbidden" },
  bills: { state: "ready", timezone: "Asia/Taipei", counts: { all: 0, paid: 0, reported: 0, overdue: 0, future: 0 },
    outstanding: { currencies: [] }, rows, nextCursor: null } });
// gate: the flag lookup's successive results ("throw" = a failed lookup). The stub reader returns ON-shaped rows when
// the page hands it ON, and — as the real readers do when nothing is handed over — looks the flag up itself otherwise.
async function renderMoneyPage(gate: (boolean | "throw")[], rows = [STOPPED_ROW]) {
  const requirePage = createRequire(PAGE);
  let calls = 0;
  const lookup = async () => { const result = gate[Math.min(calls++, gate.length - 1)]; if (result === "throw") throw new Error("flag lookup failed"); return result; };
  const handed: (boolean | undefined)[] = [];
  const mocks: Record<string, unknown> = {
    "/server/money-page": { moneyHref: () => "/m/payments", readMoneyPage: async (_s: Session, _p: object, given?: { leaseEnd?: boolean }) => {
      handed.push(given?.leaseEnd);
      const on = given?.leaseEnd ?? await lookup().catch(() => false);
      return pageData(on ? rows : []);
    } },
    "/server/b124-lease-end": { ...requirePage("../../../../server/b124-lease-end"), leaseEndReadForOrg: lookup },
    "/server/manual-reminders": { manualRemindersEnabled: async () => false }, "/server/open-topups": { openTopups: async () => ({ state: "off" }) },
  };
  const code = ts.transpileModule(read(PAGE), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((id: string) => {
    const key = Object.keys(mocks).find(suffix => id.endsWith(suffix));
    return key ? mocks[key] : requirePage(id);
  }, exports);
  const page = exports.MoneyMonthPage as (p: { session: Session; params: object }) => Promise<React.ReactElement>;
  const html = renderToStaticMarkup(await page({ session: admin, params: { month: "2026-11" } }));
  return { html, calls, handed, rows: (html.match(/data-testid="money-bill"/g) ?? []).length,
    stopLabel: html.includes("已轉呆帳"), zero: html.includes("NT$0"), empty: html.includes("目前沒有資料。") };
}

test("money page (payment review 2 SHOULD): one flag decision per request — a stopped bill is never an unlabeled NT$0 row", async () => {
  need();
  // The flag flips between lookups (true→false, false→true) or fails: every rendering is self-consistent.
  for (const gate of [[true, false], [false, true], ["throw", true]] as (boolean | "throw")[][]) {
    const r = await renderMoneyPage(gate);
    assert.ok(r.rows === 0 || r.stopLabel, `B-124 S2: gate ${JSON.stringify(gate)} rendered ${r.rows} stopped row(s) without its 已轉呆帳 label${r.zero ? " (an unlabeled NT$0 row)" : ""}`);
    assert.equal(r.calls, 1, `B-124 S2: gate ${JSON.stringify(gate)}: the request looked the flag up ${r.calls} times (one decision expected)`);
    assert.deepEqual(r.handed, [gate[0] === true], "B-124 S2: the page did not hand its one decision to the readers");
    assert.equal(r.rows, gate[0] === true ? 1 : 0);
    assert.equal(r.html.includes("/brand/v3/lease-end.css"), gate[0] === true, "B-124 S2: the lease-end stylesheet disagrees with the decision");
  }
});

test("money page (payment review 2 NIT): a stopped-only month shows its stopped bill, not 目前沒有資料。; an empty month still does", async () => {
  need();
  const stoppedOnly = await renderMoneyPage([true]);
  assert.equal(stoppedOnly.rows, 1); assert.equal(stoppedOnly.stopLabel, true); assert.equal(stoppedOnly.zero, false);
  assert.equal(stoppedOnly.empty, false, "B-124 S2: a stopped-only month showed 目前沒有資料。 next to its stopped bill");
  const nothing = await renderMoneyPage([true], []);
  assert.equal(nothing.rows, 0); assert.equal(nothing.empty, true, "B-124 S2: an empty month lost 目前沒有資料。");
});

test("MGT-166-AC1/AC7: wide lease-end row has one action, narrow projection keeps all approved actions", () => {
  const ui = uiOf();
  const view = { ui: ui.leaseEndUi, canStop: true, canRead: true, remind: true, history: null };
  const props = { bill: row("overdue", LEASE, ended()), month: "2026-11", locale: "zh-TW" as const, view, logHref: "/m/payments?log=synthetic", tenant: "Synthetic" };
  const wide = renderToStaticMarkup(<ui.LeaseEndActions {...props} oneAction />);
  assert.match(wide, /data-testid="money-stop"/);
  assert.doesNotMatch(wide, /data-testid="money-remind"|data-testid="money-history"/);
  const narrow = renderToStaticMarkup(<ui.LeaseEndActions {...props} />);
  assert.match(narrow, /data-testid="money-stop"/);
  assert.match(narrow, /data-testid="money-remind"/);
});


test("MGT-166-AC7: MoneyPage filteredTotals uses shared lease-end tone and exactly one wide action", () => {
  need();
  const rows=[row("due_today",LEASE,ended())];
  const bills={state:"ready" as const,month:"2026-11",today:"2026-11-25",timezone:"Asia/Taipei",population:"rent_roll_active_unarchived" as const,
    counts:{all:1,paid:0,reported:0,overdue:0,due_today:1,future:0},filteredCount:1,totals:[],outstanding:{leaseCount:1,currencies:[]},rows,nextCursor:null,
    filteredTotals:[{status:"due_today" as const,currency:"TWD",count:1,totalMinor:"300000",confirmedMinor:"0",remainingMinor:"300000"}]};
  // Spec-Change: hub #135 / MGT-166-AC7: only the selected table mounts.
  const node=viewOf()({session:admin,month:"2026-11",tab:"all",bills,reports:{state:"forbidden"},
    leaseEnd:{ui:uiOf().leaseEndUi,canStop:true,canRead:true,remind:true,history:null}});
  const html=renderToStaticMarkup(node);
  const wide=renderToStaticMarkup(listSlots(node).wide);
  assert.match(wide,/v3-wide-info/); assert.match(wide,/已退租・待收/);
  assert.equal((wide.match(/data-testid="money-stop"/g)??[]).length,1);
  assert.doesNotMatch(wide,/data-testid="money-remind"/);
  assert.match(html,/data-testid="money-remind"/); // unchanged narrow action
});
