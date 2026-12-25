import React from "react";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import ts from "typescript";
import { renderToStaticMarkup } from "react-dom/server";
import { TenantOverviewLoading, TenantOverviewView } from "./tenant-overview";
import type { Session } from "../../../../server/types";
import { tenantsCopy } from "../../../../i18n/lanes/brand-v3-tenants";
import type { OverviewReach, TenantOverview } from "../../../../server/b3-tenant-one";

// MGT-140 AC1–AC6 / approval 2026-12-04; synthetic only, no authority inferred in the view.
import { overviewFixture, accountantFixture, managerReach, accountantReach, id, name, lease } from "./tenant-overview.fixtures";
const render = (data: TenantOverview = overviewFixture) => renderToStaticMarkup(<TenantOverviewView data={data} id={id} />);
const sections = (html: string) => Array.from(html.matchAll(/data-overview-section="([^"]+)"/g), match => match[1]);

test("MGT-140 AC1/AC2: manager contact first, followed by actual lease, six-month payment, repair and message sections", () => {
  const html = render();
  assert.deepEqual(sections(html), ["contact", "lease", "payments", "repairs", "messages"]);
  for (const text of ["測試租客住測試單位，租約到 2027-04-30。", "+19995550123", "NT$18,500 / 月", "部分已繳", "還差 NT$3,500", "已繳", "測試報修", "處理中", "測試訊息", "今天 09:12"])
    assert.ok(html.includes(text), text);
  // Spec-Change: MGT-180-AC4 — 查看繳款紀錄 opens the current lease's 繳款 tab (was the org-wide /m/payments).
  for (const href of ["/m/leases/lease-id", "/m/leases/lease-id?tab=pay", "/m/tickets", "/m/messages/thread-id"]) assert.ok(html.includes(`href="${href}"`), href);
  assert.doesNotMatch(html, /修改手機號碼|已驗證|每月 5 日|href="#"|<form|<button|mailto:|tel:|查看改號紀錄/);
  assert.equal((html.match(/data-manager-status="部分已繳"/g) ?? []).length, 1);
  assert.equal((html.match(/data-manager-status="已繳"/g) ?? []).length, 1);
});

test("MGT-140 AC2: accountant and custom projection contain only sections returned by the reader", () => {
  const html = render(accountantFixture);
  assert.deepEqual(sections(html), ["lease", "payments"]);
  assert.doesNotMatch(html, /聯絡資料|手機|Email|已加入|報修|訊息|tenant@example.test|19995550123|\/m\/messages|\/m\/tickets|<form|<button/);
  assert.ok(!html.includes(tenantsCopy("zh-TW").line));
  const custom = render({ state: "ready", id, name, lease });
  assert.deepEqual(sections(custom), ["lease"]);
  assert.doesNotMatch(custom, /繳款|聯絡資料|報修|訊息/);
});

test("MGT-140 AC5: independent failure preserves good data and empty sections are explicit", () => {
  const failure = render({ ...overviewFixture, repairs: { state: "unavailable" } });
  assert.deepEqual(sections(failure), sections(render()));
  assert.match(failure, /目前無法載入，請再試一次。/);
  assert.match(failure, /href="\/m\/tenants\/contact-id">再試一次/);
  assert.doesNotMatch(failure, /測試報修/);
  for (const text of ["測試單位", "部分已繳", "測試訊息", "tenant@example.test"]) assert.ok(failure.includes(text));
  const empty = render({ ...overviewFixture, lease: { state: "ready", leases: [] }, payments: { state: "ready", currentMonth: "2026-11", months: [] }, repairs: { state: "ready", open: [], total: 0 }, messages: { state: "ready", latest: null } });
  for (const text of ["尚無租約。", "最近 6 個月尚無繳款紀錄。", "沒有進行中的報修。", "尚無訊息。"]) assert.ok(empty.includes(text));
  assert.doesNotMatch(empty, /查看租約|傳訊息|測試租客住|NT\$/);
});

test("MGT-157-AC15: a month written off after a part had been received shows that part and 「已轉呆帳」; without received money it stays 「NT$0」 and 「—」", () => {
  const month = { leaseId: "lease-id", status: "stopped" as const, currency: "TWD", dueDate: "2026-10-01", remainingMinor: "0" };
  const html = render({ state: "ready", id, name, lease, payments: { state: "ready", currentMonth: "2026-11", months: [
    { ...month, month: "2026-10", totalMinor: "400000", confirmedMinor: "400000", stopKind: "written_off" }, { ...month, month: "2026-09", totalMinor: "0", confirmedMinor: "0" },
    // A part from the deposit and the rest written off: the deposit's part is not received, so it isn't the amount. A bill that the deposit settled keeps its word.
    { ...month, month: "2026-08", totalMinor: "300000", confirmedMinor: "0" }, { ...month, month: "2026-07", status: "settled", totalMinor: "900000", confirmedMinor: "0" }] } });
  const rows = html.split('v3-overview-payment"').slice(1);
  assert.equal(rows.length, 4); assert.match(rows[2], /v3-overview-due">NT\$0<\/span><span class="v3-overview-amount">—</); assert.match(rows[3], /v3-overview-due">NT\$9,000<[\s\S]*data-manager-status="已用押金扣抵"/);
  assert.match(rows[0], /v3-overview-due">已繳 NT\$4,000<[\s\S]*data-manager-status="已轉呆帳"/); assert.doesNotMatch(rows[0], /—|還差/);
  assert.match(rows[1], /v3-overview-due">NT\$0<\/span><span class="v3-overview-amount">—</); assert.doesNotMatch(rows[1], /已繳|已轉呆帳|已作廢/);
});

test("MGT-140 loading: only admitted section headings, skeletons and no private content, status, action or amount", () => {
  for (const [reach, expected] of [[managerReach, ["contact", "lease", "payments", "repairs", "messages"]], [accountantReach, ["lease", "payments"]]] as const) {
    const html = renderToStaticMarkup(<TenantOverviewLoading reach={reach} />);
    assert.deepEqual(sections(html), expected);
    assert.match(html, /aria-busy="true"/);
    assert.doesNotMatch(html, /測試|NT\$|已繳|已加入|<a |<form|<button/);
  }
});

test("MGT-140: no fabricated monthly term, unique-home assertion, or phone history control", () => {
  assert.ok(overviewFixture.lease?.state === "ready");
  const active = overviewFixture.lease.leases[0];
  const html = render({ ...overviewFixture, lease: { state: "ready", leases: [active, { ...active, id: "other-lease", rentFrequency: "quarterly" }] } });
  assert.doesNotMatch(html, /測試租客住/);
  assert.match(html, /每季 NT\$18,500/);
  // Spec-Change: MGT-180-AC4 — the payments card now also links a lease (its 繳款 tab), so count the lease links alone.
  assert.equal((html.match(/href="\/m\/leases\/[^"?]+"/g) ?? []).length, 2);
  assert.match(html, /href="\/m\/leases\/[^"?]+\?tab=pay">查看繳款紀錄/);
  const contact = { ...overviewFixture.contact!, phoneHistory: true as const };
  assert.match(render({ ...overviewFixture, contact }), /href="\/m\/tenants\/contact-id\/phone-history">查看改號紀錄/);
  assert.doesNotMatch(render({ state: "forbidden" }), /data-overview-section|測試租客/);
});


// Exercise the existing brand_v3 route body with synthetic readers only. The outer route's
// original brand_v3 check and legacy bytes are independently frozen by b3-tenant-one.test.ts.
test("MGT-140 page host: item OFF/EN retain existing detail; allowed ON uses the overview; denied never falls back", async () => {
  const file = resolve("src/components/v3/m/tenants/tenant-one-page.tsx");
  const load = createRequire(file);
  const code = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
  } }).outputText;
  const calls: string[] = [];
  let overview: TenantOverview = { state: "off" };
  let announce: OverviewReach | undefined = undefined;
  const exports: Record<string, unknown> = {};
  const missing = new Error("synthetic notFound");
  new Function("require", "exports", code)((name: string) => {
    if (name === "../../../../server/b3-tenant-one") return {
      tenantOverview: async (_session: Session, _id: string, deps: { onReach: (reach: OverviewReach) => void }) => {
        calls.push("overview");
        if (announce) deps.onReach(announce);
        return overview;
      },
      brandTenantOne: async () => {
        calls.push("legacy");
        return { state: "ready", id, name: "舊租客", canViewContact: false, mobileRequired: false, leases: [{ id: "lease-id", place: "測試單位", status: "active", endDate: "2027-04-30" }] };
      },
    };
    if (name === "next/navigation") return { notFound: () => { throw missing; } };
    return load(name);
  }, exports);
  const page = exports.TenantOneV3Page as typeof import("./tenant-one-page").TenantOneV3Page;
  const session: Session = { kind: "staff", role: "manager", locale: "zh-TW", orgId: "org", liveOrgId: "org", userId: "user",
    sessionId: "session", name: "synthetic", email: "", environment: "live", leaseId: null, calendar: "gregorian" };
  const off = renderToStaticMarkup(await page({ session, id }));
  assert.deepEqual(calls.splice(0), ["overview", "legacy"]);
  assert.match(off, /data-testid="v3-tenant-one"/);
  overview = overviewFixture;
  const english = renderToStaticMarkup(await page({ session: { ...session, locale: "en" }, id }));
  assert.deepEqual(calls.splice(0), ["legacy"]);
  assert.match(english, /data-testid="v3-tenant-one"/);
  assert.match(renderToStaticMarkup(await page({ session, id })), /data-testid="v3-tenant-overview"/);
  assert.deepEqual(calls.splice(0), ["overview"]);
  overview = { state: "not_found" };
  await assert.rejects(page({ session, id }), e => e === missing);
  assert.deepEqual(calls.splice(0), ["overview"]);
  overview = { state: "forbidden" };
  const denied = renderToStaticMarkup(await page({ session, id }));
  assert.deepEqual(calls.splice(0), ["overview"]);
  assert.doesNotMatch(denied, /data-overview-section|舊租客/);
  // The admitted loading fallback is the actual reader reach, independent of the session's claimed role.
  announce = accountantReach;
  overview = accountantFixture;
  const element = await page({ session, id });
  assert.deepEqual(calls.splice(0), ["overview"]);
  const children = React.Children.toArray(element.props.children);
  const suspense = children.find(child => React.isValidElement(child) && child.type === React.Suspense);
  assert.ok(React.isValidElement<{ fallback: React.ReactNode }>(suspense));
  assert.deepEqual(sections(renderToStaticMarkup(suspense.props.fallback)), ["lease", "payments"]);
});

test("MGT-140-AC1: a bill for a month that hasn't begun is a row with its year", () => {
  assert.ok(overviewFixture.payments?.state === "ready");
  const [month] = overviewFixture.payments.months;
  const next = { ...month, month: "2027-01", dueDate: "2027-01-05", totalMinor: "4500000", confirmedMinor: "4500000", remainingMinor: "0", status: "paid" as const };
  const html = render({ ...overviewFixture, payments: { state: "ready", currentMonth: "2026-12", months: [next] } });
  assert.match(html, /<span>2027-01<\/span><span class="num v3-overview-due">NT\$45,000<\/span>/);
  assert.ok(html.includes("已繳") && !html.includes("最近 6 個月尚無繳款紀錄。"));
  assert.match(html, /<h2[^>]*>繳款（最近 6 個月和未來帳單）<\/h2>/);
});
