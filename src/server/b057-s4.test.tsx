import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { PAY_CONFIRM_SQL, type PayConfirmPanel } from "./b057-pay-confirm";
import { MoneyLoading, PayConfirmDrawer, moneyConfirmBannerError } from "../components/v3/m/money/confirm-panel";
import { MoneyRejectFeedback } from "../components/v3/m/money/reject-feedback";
import { dictionary } from "../i18n";
import { formatDate } from "./format";
import type { Session } from "./types";

// B-057 S4 (MGT-114-AC1/AC2/AC4/AC5/AC7, MGT-126-AC6; Round 10 Q14, batch 4 Q54/Q55; design note D2 = A, D3 = A).
// Class B / payments: render and read only; the only write stays the unchanged actionConfirmPayment. Synthetic data.
const requireHere = createRequire(import.meta.url);
const read = (p: string) => readFileSync(p, "utf8");
/**
 * The main S4 merged onto (#308 parent, 2026-11-23): S4 must leave that main's payment writers byte for byte and, with the
 * flag OFF, render that main's money page. Pinned, because after #308 merged, `git merge-base HEAD origin/main` *is* S4
 * and the comparison turned into S4-vs-S4 (main CI red on 783ebd90). A later intended change to the money page body or the
 * payment writers moves this pin in the same PR, with a Spec-Change line.
 */
const MAIN = "31496393";
const onMain = (p: string) => execFileSync("git", ["show", `${MAIN}:${p}`], { encoding: "utf8" });
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const session: Session = { userId: id(1), sessionId: id(2), orgId: id(3), liveOrgId: id(3), environment: "live", kind: "staff", role: "manager",
  locale: "zh-TW", calendar: "gregorian", leaseId: null, name: "Synthetic", email: "" };
const anchors = (html: string) => [...html.matchAll(/<a [^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/g)].map(m => [m[1].replace(/&amp;/g, "&"), m[2]]);
const ready = (extra: Partial<Extract<PayConfirmPanel, { state: "ready" }>> = {}): PayConfirmPanel => ({ state: "ready", id: id(7), status: "submitted",
  amountMinor: "1200000", currency: "TWD", paidOn: "2026-11-12", last5: "54321", note: null, place: "Road 1 3F", tenant: "Synthetic A", ...extra });
const drawer = (panel: PayConfirmPanel) => renderToStaticMarkup(<PayConfirmDrawer session={session} panel={panel} closeHref="/m/payments?month=2026-11&tab=yours"
  retryHref={`/m/payments?month=2026-11&tab=yours&confirm=${id(7)}`} returnTo="/m/payments?month=2026-11&tab=yours" action={async () => {}} />);

test("S4 panel (R10-PAY-SHOT-PANEL, D2 = A): title, read-only 金額 / 繳款日期 / 帳號末五碼 / 備註, solid 確認已繳款, 取消; no proxy field", () => {
  const html = drawer(ready());
  for (const text of ["確認已繳款．Synthetic A", "Road 1 3F・Synthetic A", "金額", "繳款日期", formatDate("2026-11-12", "zh-TW", "gregorian", dictionary("zh-TW")), "帳號末五碼", "54321", "備註", "—", "確認已繳款", "取消"]) assert.ok(html.includes(text), text);
  assert.match(html, /NT\$12,000/);
  assert.equal((html.match(/class="btn pri"/g) ?? []).length, 1);
  const inputs = [...html.matchAll(/<input [^>]*>/g)].map(m => m[0]);
  assert.deepEqual(inputs.map(i => i.match(/name="([^"]+)"/)?.[1]), ["paymentId", "confirmPanel", "returnTo"], "no editable field and no proxyOwnerConfirmed (D2/D3)");
  assert.ok(inputs.every(i => /type="hidden"/.test(i)));
  assert.match(html, /name="confirmPanel" value="1"/); // Spec-Change: MGT-169-AC6 Deposit Q6, refusal stays in drawer.
  assert.match(html, /name="returnTo" value="\/m\/payments\?month=2026-11&amp;tab=yours"/);
  assert.ok(anchors(html).some(([href, label]) => href === "/m/payments?month=2026-11&tab=yours" && label === "取消"), "cancel keeps the page (AC5)");
  for (const word of ["收款日期", "確認已收到", "代屋主"]) assert.ok(!html.includes(word), word);
});
test("S4 states: already confirmed (no button), read error with retry inside the panel, no permission; skeleton without NT$0", () => {
  const done = drawer(ready({ status: "confirmed" }));
  assert.ok(done.includes("已確認繳款")); assert.doesNotMatch(done, /<form|btn pri/);
  // Codex S4 r1: rejected and reversed are never shown as confirmed; neutral panel, no button.
  for (const status of ["rejected", "reversed", "withdrawn", "replaced", "other"] as const) {
    const html = drawer(ready({ status }));
    assert.doesNotMatch(html, /已確認繳款/, status); assert.doesNotMatch(html, /<form|btn pri|name="paymentId"/, status);
    assert.ok(html.includes("金額") && html.includes("取消"), status);
    assert.doesNotMatch(html, /資料載入失敗/, `${status}: never the load-error state`);
  }
  const failed = drawer({ state: "unavailable" });
  assert.ok(failed.includes("資料載入失敗")); assert.ok(anchors(failed).some(([href, label]) => href === `/m/payments?month=2026-11&tab=yours&confirm=${id(7)}` && label === "再試一次"));
  const forbidden = drawer({ state: "forbidden" });
  assert.ok(forbidden.includes("你沒有查看此頁的權限")); assert.doesNotMatch(forbidden, /<form|btn pri/);
  assert.doesNotMatch(renderToStaticMarkup(<MoneyLoading label="x" />).replace(/<[^>]+>/g, ""), /NT\$|\d/);
});
test("S4 reader SQL: a tenant-portal report of this organisation only; the reader never writes; payment writers unchanged outside approved J3.2 C deltas", () => {
  assert.match(PAY_CONFIRM_SQL, /WHERE p\.org_id = \$1 AND p\.id = \$2 AND p\.source = 'tenant_portal'/);
  const reader = read("src/server/b057-pay-confirm.ts");
  assert.doesNotMatch(reader, /\b(INSERT|UPDATE|DELETE)\b/); assert.match(reader, /readOnly: true/);
  const slice = (s: string, from: string, to: string) => s.slice(s.indexOf(from), s.indexOf(to, s.indexOf(from)));
  // Spec-Change: hub 70bb7a3f stories.md MGT-120-AC9…AC11 approves changes in confirmPayment
  // and actionConfirmPayment. F1's behavioral tests cover the changed writer; rejection stays pinned.
  assert.equal(slice(read("src/server/actions.ts"), "export async function actionRejectPayment", "export async function actionImportCsv"),
    slice(onMain("src/server/actions.ts"), "export async function actionRejectPayment", "export async function actionImportCsv"));
  for (const file of ["src/server/b057-pay-confirm.ts", "src/components/v3/m/money/confirm-panel.tsx", "src/components/v3/m/money/page.tsx"])
    assert.doesNotMatch(read(file), /TWILIO|sendSms|sendEmail|queueDemoNotice/i, file);
  assert.doesNotMatch(reader, /proxyOwnerConfirmed/); // no client mode in the reader

});

function compile(source: string, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name in mocks) return mocks[name];
    if (["react", "react/jsx-runtime"].includes(name)) return requireHere(name);
    throw new Error(`Unmocked dependency: ${name}`);
  }, exports);
  return exports;
}
async function renderMonth(source: string, flag: boolean, params: { confirm?: string; tab?: string; cursor?: string; done?: string }) {
  const { FlowError } = await import("./errors");
  const trace: unknown[] = [];
  const data = { month: "2026-11", tab: "yours", bills: { state: "ready", rows: [] }, reports: { state: "ready" }, cursor: undefined };
  const mod = compile(source, {
    "../../../../server/b086-screenshots": { screenshotsEnabledForOrg: async () => false, openScreenshot: async () => assert.fail("OFF") },
    "./screenshot": { ConfirmScreenshot: () => null },
    "../../../../server/money-page": { readMoneyPage: async (_s: Session, _p: unknown, opts: unknown) => { trace.push(["read", opts]); return data; },
      moneyHref: (m: string, t: string, c?: string) => `/m/payments?month=${m}&tab=${t}${c ? `&cursor=${c}` : ""}` },
    "../../../../server/b124-lease-end": { leaseEndEnabledForOrg: async () => { trace.push("leaseEnd"); return false; }, canReadStops: () => false, canStopBills: () => false, stopHistory: async () => assert.fail() },
    "../../../../server/manual-reminders": { manualRemindersEnabled: async () => assert.fail("only with lease-end rows") },
    "./lease-end": { leaseEndUi: {} },
    "../../notifications/notifications": { NotificationContextLine: () => null, NotificationStyles: () => null },
    "../../../../lib/notification-context": { fromNotification: () => false, readNotificationContext: () => null },
    "./money": { MoneyPage: (props: Record<string, unknown>) => { trace.push(["page", Object.keys(props).sort()]); return <main>{props.panel as React.ReactNode}</main>; } },
    "../../../../server/actions": { actionConfirmPayment: "/confirm" },
    "../../../../server/b010-f1-audit": { proxyMoneyAudit: async () => assert.fail("no visible leases or proxy toast") },
    "../../../../server/b057-pay-confirm": { brandPayConfirm: async (_s: Session, p: string) => { trace.push(["panel", p]); return { state: "not_found" }; } },
    "../../../../server/b057-daily-ops-flags": { dailyOpsPayConfirmEnabledForOrg: async () => { trace.push("flag"); return flag; } },
    "../../../../server/errors": { FlowError },
    "../../../../server/repair-rules": { isUuid: () => true },
    "./confirm-panel": { moneyConfirmBannerError, MoneyLoading: () => <i data-loading />, PayConfirmDrawer: ({ returnTo, closeHref }: { returnTo: string; closeHref: string }) => <i data-return={returnTo} data-close={closeHref} /> },
    "./reject-feedback": { MoneyRejectFeedback },
    "../../../../i18n/lanes/brand-v3-pay-confirm": { payConfirmCopy: () => ({ title: "t", emptyMonth: "{月} 月沒有應繳的帳單。" }) },
    // MGT-169 (harness only, no assertion changed): read only for a ready submitted panel, which these fixtures never return.
    "../../../../server/b169-reject": { quietRejectAvailable: async () => assert.fail("only for a submitted panel") },
    "../../../../server/b169-history": { rejectedReportHistory: async () => assert.fail("only for ?rlog=") },
  });
  const element = await (mod.MoneyMonthPage as (p: unknown) => Promise<React.ReactElement>)({ session, params: { month: "2026-11", tab: "yours", ...params } });
  return { element, trace };
}

function findMoneySuspense(node: React.ReactNode): React.ReactElement<{ children: React.ReactElement }> | undefined {
  if (!React.isValidElement<{ children?: React.ReactNode; fallback?: React.ReactNode }>(node)) return;
  if (node.type === React.Suspense && !node.props.fallback) return;
  if (node.type === React.Suspense) return node as React.ReactElement<{ children: React.ReactElement }>;
  let suspense: ReturnType<typeof findMoneySuspense>;
  React.Children.forEach(node.props.children, child => { suspense ??= findMoneySuspense(child); });
  return suspense;
}

test("money month page flag OFF: exactly main's page (same reads and MoneyPage props); ON: skeleton, panel only for ?confirm=", async () => {
  for (const confirm of [undefined, id(7)]) {
    const params = { confirm };
    const base = await renderMonth(onMain("src/components/v3/m/money/page.tsx"), false, params);
    const off = await renderMonth(read("src/components/v3/m/money/page.tsx"), false, params);
    assert.equal(renderToStaticMarkup(off.element), renderToStaticMarkup(base.element), "OFF: main's markup");
    assert.deepEqual(off.trace, ["flag", ...base.trace], "OFF: main's reads and MoneyPage props, after one flag read");
    const on = await renderMonth(read("src/components/v3/m/money/page.tsx"), true, params);
    // ON: the body streams inside Suspense (skeleton fallback); render it directly to check the panel wiring.
    const suspense = findMoneySuspense(on.element);
    assert.ok(suspense, "a Suspense with the skeleton fallback");
    const inner = (suspense!.props as { children: React.ReactElement }).children;
    const html = renderToStaticMarkup(await (inner.type as (p: unknown) => Promise<React.ReactElement>)(inner.props));
    assert.deepEqual(on.trace.filter(x => Array.isArray(x) && x[0] === "panel"), confirm ? [["panel", id(7)]] : []);
    if (confirm) assert.match(html, /data-return="\/m\/payments\?month=2026-11&amp;tab=yours"/);
    const page = on.trace.find(x => Array.isArray(x) && x[0] === "page") as [string, string[]];
    assert.ok(page[1].includes("payConfirm") && page[1].includes("emptyMonth"));
  }
});

test("MGT-114-AC1/AC5 and MGT-169-AC3: confirm navigations reset the money skeleton on the All tab", async t => {
  const source = read("src/components/v3/m/money/page.tsx");
  for (const cursor of [undefined, "page-2+/="]) {
    const list = { tab: "all", cursor };
    const drawer = { ...list, confirm: id(7) };
    const done = { ...list, done: "rejected" };
    const key = async (params: Parameters<typeof renderMonth>[2]) => {
      const { element } = await renderMonth(source, true, params);
      const suspense = findMoneySuspense(element);
      assert.ok(suspense);
      return suspense.key;
    };
    const [listKey, drawerKey, doneKey] = await Promise.all([key(list), key(drawer), key(done)]);
    const page = cursor === undefined ? "first page" : "cursor page";
    await t.test(`${page}: open`, () => assert.notEqual(listKey, drawerKey));
    await t.test(`${page}: close or cancel`, () => assert.notEqual(drawerKey, listKey));
    await t.test(`${page}: reject done`, () => assert.notEqual(drawerKey, doneKey));
    assert.equal(doneKey, listKey, "consuming done keeps the list boundary");
  }
});
test("money page flag OFF keeps the direct form; ON links to the panel and shows the empty month line (MGT-126-AC6)", async () => {
  const { MoneyPage } = await import("../components/v3/m/money/money");
  const bills = { state: "ready", month: "2026-11", today: "2026-11-21", timezone: "Asia/Taipei", rows: [], counts: { all: 0, yours: 0, overdue: 0, future: 0, paid: 0 },
    outstanding: { currencies: [] }, nextCursor: null } as never;
  const reports = { state: "forbidden" } as never;
  const off = renderToStaticMarkup(<MoneyPage session={session} month="2026-11" tab="all" bills={bills} reports={reports} />);
  const on = renderToStaticMarkup(<MoneyPage session={session} month="2026-11" tab="all" bills={bills} reports={reports} payConfirm emptyMonth="11 月沒有應繳的帳單。" />);
  assert.ok(!off.includes("沒有應繳的帳單")); assert.ok(on.includes("11 月沒有應繳的帳單。"));
  assert.doesNotMatch(on.slice(on.indexOf("money-empty-month")), /<a [^>]*class="btn|<button/);
});

test("MGT-114-AC1: with the flag ON 「確認已繳款」 on a report links to the panel (no write); OFF it is today's direct form", async () => {
  const { MoneyPage } = await import("../components/v3/m/money/money");
  const report = { id: id(7), leaseId: id(8), place: "Road 1 3F", tenantName: "Synthetic A", amountMinor: "1200000", currency: "TWD", paidOn: "2026-11-12",
    submittedAt: "2026-11-12T02:00:00.000Z", source: "tenant_portal", bankTransactionId: null, proofFileId: null, billRows: [], attachment: "other" };
  const reports = { state: "ready", month: "2026-11", today: "2026-11-21", timezone: "Asia/Taipei", yourTurn: 1, attachedCount: 0, otherCount: 1,
    otherScope: "all_pending", attached: [], other: [report], nextCursor: null } as never;
  const bills = { state: "forbidden" } as never;
  const on = renderToStaticMarkup(<MoneyPage session={session} month="2026-11" tab="yours" bills={bills} reports={reports} payConfirm />);
  assert.ok(anchors(on).some(([href, label]) => href === `/m/payments?month=2026-11&tab=yours&confirm=${id(7)}` && label === "確認已繳款"));
  assert.doesNotMatch(on, /name="paymentId"/, "opening the panel posts nothing");
  const off = renderToStaticMarkup(<MoneyPage session={session} month="2026-11" tab="yours" bills={bills} reports={reports} />);
  assert.match(off, /name="paymentId" value="00000000-0000-4000-8000-000000000007"/); assert.ok(!anchors(off).some(([href]) => href.includes("confirm=")));
});
