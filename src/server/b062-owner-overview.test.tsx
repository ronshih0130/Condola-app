import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { B062_HOST_BASE, B062_HOST_EDITS, withoutB062HostEdits, M176_OWNER_LAYOUT_EDITS, OWNER_MAIL_LAYOUT_EDITS, withoutM176OwnerLayoutEdits, withoutOwnerMailLayoutEdits, OWNER_PAYMENT_LINK_LAYOUT_EDITS, withoutOwnerPaymentLinkLayoutEdits, PLT74_OWNER_LAYOUT_EDITS, withoutPlt74LayoutEdits } from "./b062-owner-overview-reviewed-edits";
import { withoutBrandV4HostEdits } from "./brand-v4-reviewed-edits";
import { createRequire } from "node:module";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as overviewUi from "../components/v3/owner/overview";
import * as unitsUi from "../components/v3/owner/units";
import * as notificationsUi from "../components/v3/notifications/notifications";
import * as notificationContext from "../lib/notification-context";
import { isUuid } from "./repair-rules";
import { OwnerOverviewError, OwnerOverviewLoading, OwnerOverviewNoPerm, OwnerOverviewView, OwnerSummaryLink, OwnerSummaryLoading } from "../components/v3/owner/overview";
import { brandV3OwnerOverviewCopy } from "../i18n/lanes/brand-v3-owner-overview";
import { brandV3OwnerShellCopy } from "../i18n/lanes/brand-v3";
import { OWNER_HOME_V1_FLAG_SQL, ownerHomeV1EnabledForOrg, ownerHomeV1FlagOn, ownerMoney, ownerSummary, parseOwnerMoney, trendMonths, type OwnerMoney } from "./b062-owner-overview";
import type { OwnerUnitRow } from "./b092-owner-units";
import { ownerNavigationV3 } from "./nav-v3";
import type { Session } from "./types";
Object.assign(globalThis, { React });

// B-062 O-HOME summary row and O-OVW 總覽 (screens.md O-HOME, O-EMPTY, O-STATES, O-OVW; OWN-26-AC6…AC8, AC10;
// OWN-27-AC1…AC7; tone-formal-r16 APPROVED). Synthetic data only.
const P = "00000000-0000-4000-8000-0000000000a1", U = "00000000-0000-4000-8000-0000000000b1", R = "00000000-0000-4000-8000-0000000000c1";
const I1 = "00000000-0000-4000-8000-0000000000d1", I2 = "00000000-0000-4000-8000-0000000000d2";
const owner: Session = { kind: "owner", role: null, orgId: P, liveOrgId: P, userId: U, sessionId: R, name: "", email: "", environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
const overdueRow = { invoiceId: I1, propertyId: P, property: "和平東路", space: "5 樓", tenant: "王小明", month: "2026-10", currency: "TWD", outstandingMinor: "2400000", dueDate: "2026-10-05" };
const money: OwnerMoney = {
  month: "2026-11", currencies: ["TWD"], confirmed: [{ currency: "TWD", minor: "8000000" }],
  receipts: [{ month: "2026-06", currency: "TWD", minor: "4000000" }, { month: "2026-09", currency: "TWD", minor: "6000000" }, { month: "2026-11", currency: "TWD", minor: "8000000" }],
  overdue: [overdueRow, { ...overdueRow, invoiceId: I2, tenant: null, month: "2026-11", outstandingMinor: "350000", dueDate: "2026-11-05" }],
};
const unit = (over: Partial<OwnerUnitRow>): OwnerUnitRow => ({ propertyId: P, property: "松山路", unitId: U, roomId: null, space: "套房", tenant: "周小姐", rentMinor: "15000", currency: "TWD", status: "paid", remainingMinor: null, vacantDays: null, ...over });
const units = [unit({}), unit({ roomId: R, space: "3F 房間 C", tenant: null, rentMinor: null, currency: null, status: "vacant", vacantDays: 21 }), unit({ unitId: I1, status: "overdue" })];

test("copy: approved frame strings with the APPROVED round-16 formal tone; no 欠租 / 實收 headline / colloquial forms", () => {
  const c = brandV3OwnerOverviewCopy("zh-TW");
  assert.deepEqual(c, {
    summary: "本月已確認繳款 {amount}，逾期未繳 {count} 筆。", summaryNone: "本月已確認繳款 {amount}，沒有逾期未繳。",
    summaryNote: "此列不是帳單，點選查看總覽", vacancy: "空租率", vacancyLead: "{total} 戶裡有 {count} 戶空著",
    trend: "收入趨勢", trendNote: "此為已記錄的實收金額，不是稅務證明，也不代為計稅。", trendEmpty: "紀錄還不夠，暫時畫不出趨勢。",
    overdue: "逾期未繳明細", overdueLead: "目前有 {count} 筆逾期未繳", report: "看月報",
  });
  assert.doesNotMatch(JSON.stringify(c), /欠租|本月實收|這不是帳單|點一下|也不會幫你算稅|要你|還沒|您/);
  assert.deepEqual(Object.keys(brandV3OwnerOverviewCopy("en")).sort(), Object.keys(c).sort());
  assert.equal(brandV3OwnerShellCopy("zh-TW").overview, "總覽");
});

test("parser: strict shapes only; an extra field, a zero overdue balance or a stray row is a read failure", () => {
  assert.deepEqual(parseOwnerMoney(money), money);
  assert.deepEqual(parseOwnerMoney({ month: null, currencies: [], confirmed: [], receipts: [], overdue: [] }).overdue, []);
  for (const bad of [null, {}, { ...money, extra: 1 }, { ...money, month: "2026-13" }, { ...money, currencies: ["twd"] },
    { ...money, confirmed: [{ currency: "TWD", minor: "-1" }] }, { ...money, receipts: [{ month: "2026-11", currency: "TWD" }] },
    { ...money, overdue: [{ ...overdueRow, phone: "0912345678" }] }, { ...money, overdue: [{ ...overdueRow, outstandingMinor: "0" }] },
    { ...money, overdue: [{ ...overdueRow, invoiceId: "x" }] }, { ...money, overdue: [{ ...overdueRow, tenant: 1 }] },
    { month: null, currencies: [], confirmed: [{ currency: "TWD", minor: "1" }], receipts: [], overdue: [] }])
    assert.throws(() => parseOwnerMoney(bad), JSON.stringify(bad));
});

test("trendMonths: the current month and the five before it, oldest first, across a year boundary", () => {
  assert.deepEqual(trendMonths("2026-11"), ["2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"]);
  assert.deepEqual(trendMonths("2027-02"), ["2026-09", "2026-10", "2026-11", "2026-12", "2027-01", "2027-02"]);
});

test("OWN-27-AC1 / LPQ-14: the summary row only with data; k = 0; NT$0 only beside a real overdue count; one currency", () => {
  assert.deepEqual(ownerSummary(money), { currency: "TWD", confirmedMinor: "8000000", overdue: 2 });
  assert.deepEqual(ownerSummary({ ...money, overdue: [] }), { currency: "TWD", confirmedMinor: "8000000", overdue: 0 });
  assert.deepEqual(ownerSummary({ ...money, confirmed: [] }), { currency: "TWD", confirmedMinor: "0", overdue: 2 });
  assert.equal(ownerSummary({ ...money, confirmed: [], overdue: [] }), null, "no data: no row");
  assert.equal(ownerSummary({ ...money, confirmed: [{ currency: "TWD", minor: "0" }], overdue: [] }), null);
  assert.equal(ownerSummary({ ...money, currencies: ["TWD", "USD"] }), null, "never a mixed or partial figure");
  assert.equal(ownerSummary({ month: null, currencies: [], confirmed: [], receipts: [], overdue: [] }), null);
});

test("O-HOME summary row: whole-row link to 總覽, both sentences, the formal note; loading has no amount or count", () => {
  const k = renderToStaticMarkup(<OwnerSummaryLink summary={{ currency: "TWD", confirmedMinor: "8000000", overdue: 1 }} locale="zh-TW" />);
  assert.match(k, /^<a class="owner-summary-row"[^>]*>/); assert.match(k, /^<a [^>]*href="\/o\/overview"/); assert.match(k, /^<a [^>]*data-testid="owner-summary-row"/);
  assert.match(k, /<b>本月已確認繳款 <span class="owner-num">NT\$80,000<\/span>，逾期未繳 1 筆。<\/b><span class="owner-summary-note">此列不是帳單，點選查看總覽<\/span>/);
  assert.equal((k.match(/<a /g) ?? []).length, 1, "one link, the whole row");
  const zero = renderToStaticMarkup(<OwnerSummaryLink summary={{ currency: "TWD", confirmedMinor: "8000000", overdue: 0 }} locale="zh-TW" />);
  assert.match(zero, /本月已確認繳款 <span class="owner-num">NT\$80,000<\/span>，沒有逾期未繳。/); assert.doesNotMatch(zero, /0 筆/);
  const en = renderToStaticMarkup(<OwnerSummaryLink summary={{ currency: "TWD", confirmedMinor: "8000000", overdue: 2 }} locale="en" />);
  assert.match(en, /Payments confirmed this month: <span class="owner-num">NT\$80,000<\/span>\. 2 overdue\./);
  const loading = renderToStaticMarkup(<OwnerSummaryLoading />);
  assert.match(loading, /aria-busy="true"/); assert.doesNotMatch(loading, /NT\$|>\s*\d|<a /);
});

test("O-OVW: 空租率, 收入趨勢 (six flat bars + note) and 逾期未繳明細 with 看月報; no solid primary; names follow ownerPrivacy", () => {
  const html = renderToStaticMarkup(<OwnerOverviewView units={units} money={money} locale="zh-TW" />);
  const at = (needle: string) => html.indexOf(needle);
  assert.ok(at('data-testid="owner-vacancy"') < at('data-testid="owner-trend"') && at('data-testid="owner-trend"') < at('data-testid="owner-overdue"'));
  assert.match(html, /<h2 id="owner-vacancy-title">空租率<\/h2><p class="owner-overview-lead">3 戶裡有 1 戶空著<\/p>/);
  assert.match(html, /<span class="owner-overview-place">松山路 3F 房間 C<\/span><span class="owner-overview-value">空租 21 天<\/span>/);
  assert.equal((html.match(/空租 \d+ 天/g) ?? []).length, 1, "one row per vacancy only");
  const bars = html.split('class="owner-trend-bars"')[1].split("</ul>")[0];
  assert.deepEqual([...bars.matchAll(/owner-trend-label">([^<]+)</g)].map(m => m[1]), ["6 月", "7 月", "8 月", "9 月", "10 月", "11 月"]);
  assert.deepEqual([...bars.matchAll(/height:([\d.]+)%/g)].map(m => m[1]), ["50", "0", "0", "75", "0", "100"]);
  assert.match(bars, /owner-sr-only">NT\$40,000</);
  assert.match(html, /<p class="owner-overview-note">此為已記錄的實收金額，不是稅務證明，也不代為計稅。<\/p>/);
  assert.match(html, /<h2 id="owner-overdue-title">逾期未繳明細<\/h2><p class="owner-overview-lead owner-overdue-lead">目前有 2 筆逾期未繳<\/p>/);
  assert.match(html, /<b>王小明・和平東路 5 樓<\/b><span class="owner-overview-meta">10 月・<span class="owner-num">NT\$24,000<\/span><\/span>/);
  assert.match(html, /<b>租客・和平東路 5 樓<\/b><span class="owner-overview-meta">11 月・<span class="owner-num">NT\$3,500/);
  assert.match(html, /<a class="owner-action" href="\/o\/statements\?month=2026-10">看月報<\/a>/);
  assert.doesNotMatch(html, /owner-primary|<button|<form|欠租|09\d{8}|tel:/);
});

test("O-OVW states: k = 0 hides 逾期未繳明細; no units hides 空租率; OWN-27-AC6 empty draws no chart; loading, error, no-perm", () => {
  const quiet = renderToStaticMarkup(<OwnerOverviewView units={units} money={{ ...money, overdue: [] }} locale="zh-TW" />);
  assert.doesNotMatch(quiet, /owner-overdue|逾期未繳明細|目前有 0/);
  const empty = renderToStaticMarkup(<OwnerOverviewView units={[]} money={{ month: "2026-11", currencies: ["TWD"], confirmed: [], receipts: [], overdue: [] }} locale="zh-TW" />);
  assert.doesNotMatch(empty, /空租率|owner-trend-bars|owner-overview-note|NT\$/);
  assert.match(empty, /<h2 id="owner-trend-title">收入趨勢<\/h2><p class="owner-overview-blank" data-testid="owner-trend-empty">紀錄還不夠，暫時畫不出趨勢。<\/p>/);
  const zeros = renderToStaticMarkup(<OwnerOverviewView units={units} money={{ ...money, receipts: [{ month: "2026-11", currency: "TWD", minor: "0" }] }} locale="zh-TW" />);
  assert.match(zeros, /owner-trend-empty/, "all-zero months are not a trend");
  const none = renderToStaticMarkup(<OwnerOverviewView units={[]} money={{ month: null, currencies: [], confirmed: [], receipts: [], overdue: [] }} locale="zh-TW" />);
  assert.match(none, /owner-trend-empty/);
  const multi = renderToStaticMarkup(<OwnerOverviewView units={units} money={{ ...money, currencies: ["TWD", "USD"], receipts: [...money.receipts, { month: "2026-10", currency: "USD", minor: "50000" }] }} locale="zh-TW" />);
  assert.deepEqual([...multi.matchAll(/data-currency="([A-Z]+)"/g)].map(m => m[1]), ["TWD", "USD"], "one bar set per currency, never mixed");
  const loading = renderToStaticMarkup(<OwnerOverviewLoading />);
  assert.match(loading, /aria-busy="true"/); assert.doesNotMatch(loading, /NT\$|空租|筆|\d+ 月|>\s*\d/);
  const error = renderToStaticMarkup(<OwnerOverviewError locale="zh-TW" />);
  assert.match(error, /role="alert"><p>目前無法載入，請再試一次。<\/p><a class="owner-action owner-primary" href="\/o\/overview">再試一次<\/a>/);
  assert.equal((error.match(/<a /g) ?? []).length, 1, "the only action on the page");
  const noPerm = renderToStaticMarkup(<OwnerOverviewNoPerm locale="zh-TW" />);
  assert.match(noPerm, /你目前的角色無法查看此頁。.*href="\/o">回到首頁/);
});

test("reader: brand_v3 OFF, P-OWN-S (staff) and tenants stop before any read; owner_home_v1 OFF is off; a bad payload is unavailable; RLS + org pin", async () => {
  const never = (async () => { throw new Error("no transaction expected"); }) as never;
  const privacy = async () => { throw new Error("no privacy read expected"); };
  const orgToday = async () => { throw new Error("no date read expected"); };
  const unitsNever = (async () => { throw new Error("no gateway read expected"); }) as never;
  const flagNever = async () => { throw new Error("no flag read expected"); };
  const stop = { transaction: never, privacy, orgToday, units: unitsNever };
  assert.deepEqual(await ownerMoney(owner, { v3: async () => false, flag: flagNever, ...stop }), { state: "off" });
  for (const role of ["admin", "manager", "accountant", "maintenance"] as const)
    assert.deepEqual(await ownerMoney({ ...owner, kind: "staff", role }, { v3: async () => true, flag: flagNever, ...stop }), { state: "forbidden" });
  assert.deepEqual(await ownerMoney({ ...owner, kind: "tenant" }, { v3: async () => true, flag: flagNever, ...stop }), { state: "forbidden" });
  // PENDING-RON PR-008 a: owner_home_v1 OFF is off before the gateway; a failed flag read is unavailable, never a guess.
  assert.deepEqual(await ownerMoney(owner, { v3: async () => true, flag: async () => false, ...stop }), { state: "off" });
  assert.deepEqual(await ownerMoney(owner, { v3: async () => true, flag: async () => { throw new Error("flag read failed"); }, ...stop }), { state: "unavailable" });
  // The B-092 gateway admission runs before the money read: forbidden (a revoked session, say) or unavailable stops it.
  for (const state of ["forbidden", "unavailable", "off"] as const)
    assert.deepEqual(await ownerMoney(owner, { v3: async () => true, flag: async () => true, ...stop, units: (async () => ({ state })) as never }), { state });
  const seen: unknown[] = [];
  const units = (async (session: Session) => { seen.push(`units:${session.userId}`); return { state: "ready", rows: [] }; }) as never;
  const fake = (payload: unknown) => (async (userId: string, cb: (c: unknown) => Promise<unknown>, scope: unknown, options: unknown) => {
    seen.push({ userId, scope, options });
    return cb({ query: async (sql: string, params?: unknown[]) => { if (params) seen.push(params); return { rows: sql.includes("jsonb_build_object") ? [{ result: payload }] : [] }; } });
  }) as never;
  const on = { v3: async () => true, flag: async () => true, units, orgToday: async () => "2026-11-29" };
  assert.deepEqual(await ownerMoney(owner, { ...on, transaction: fake({ ...money, extra: true }), privacy: async () => ({ showName: true }) }), { state: "unavailable" });
  seen.length = 0;
  assert.deepEqual(await ownerMoney(owner, { ...on, transaction: fake(money), privacy: async () => ({ showName: false }) }), { state: "ready", money });
  assert.deepEqual(seen, [`units:${U}`, { userId: U, scope: { orgId: P, environment: "live" }, options: { isolation: "repeatable read", readOnly: true } }, [P, false, "2026-11-29"]]);
  const sql = readFileSync("src/server/b062-owner-overview.ts", "utf8");
  // PR-015 on the organization's date (as b092), over the RLS floor (owner_invoice_read / is_property_owner).
  assert.match(sql, /c\.user_id=auth\.uid\(\) AND c\.is_owner AND c\.archived_at IS NULL\n\s+AND po\.effective_from<=\$3::date AND \(po\.effective_to IS NULL OR po\.effective_to>\$3::date\)/);
  assert.match(sql, /p\.org_id=\$1 AND p\.archived_at IS NULL/); assert.match(sql, /SELECT \* FROM owned WHERE since IS NOT NULL/);
  assert.match(sql, /i\.org_id=\$1 AND i\.property_id=o\.id/); assert.match(sql, /date_trunc\('month', i\.period_start\)::date >= o\.since/);
  assert.match(sql, /'tenant',CASE WHEN \$2::boolean THEN tenant_name END/);
  assert.doesNotMatch(sql, /svc\(|phone|email/);
});

test("owner_home_v1 predicate: strict org override + platform allowlist SQL; fail-closed for pages, throwing for the reader", async () => {
  assert.equal(await ownerHomeV1EnabledForOrg(null, async () => true), false);
  assert.equal(await ownerHomeV1EnabledForOrg(P, async () => true), true);
  assert.equal(await ownerHomeV1EnabledForOrg(P, async () => false), false);
  assert.equal(await ownerHomeV1EnabledForOrg(P, async () => { throw new Error("lookup failed"); }), false);
  assert.equal(await ownerHomeV1FlagOn("not-a-uuid"), false);
  assert.match(OWNER_HOME_V1_FLAG_SQL, /f\.key='owner_home_v1'/);
  assert.match(OWNER_HOME_V1_FLAG_SQL, /o\.feature_flags->'owner_home_v1'='true'::jsonb AND f\.value->'enabled'='true'::jsonb/);
  assert.match(OWNER_HOME_V1_FLAG_SQL, /f\.value->'allowed_org_ids' @> jsonb_build_array\(o\.id::text\)/);
  const yaml = readFileSync("ops/flags.yaml", "utf8");
  const block = yaml.split(/\n(?=  [A-Za-z0-9_]+:\n)/).find(b => b.startsWith("\n  owner_home_v1:") || b.startsWith("  owner_home_v1:")) ?? "";
  for (const line of ["    owner: Ron", "    default: false", "    global_kill: \"platform_settings.owner_home_v1 ", "    expires_at: \"2027-03-31"]) assert.ok(block.includes(line), line);
  const seed = readFileSync("supabase/migrations/20261130120000_b062_owner_home_v1_flag.sql", "utf8");
  assert.match(seed, /INSERT INTO public\.platform_settings\(key,value\) VALUES\('owner_home_v1','\{"enabled":false,"allowed_org_ids":\[\]\}'\) ON CONFLICT\(key\) DO NOTHING;/);
  assert.doesNotMatch(seed.replace(/--[^\n]*/g, ""), /CREATE|ALTER|GRANT|REVOKE|UPDATE|DELETE/i);
});

const requireHere = createRequire(import.meta.url);
function compile(path: string, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(readFileSync(path, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name in mocks) return mocks[name];
    if (["react", "react/jsx-runtime"].includes(name)) return requireHere(name);
    throw new Error(`Unmocked dependency: ${name}`);
  }, exports);
  return exports;
}
const pageDeps = { "../../owner/overview": overviewUi, "../../owner/units": unitsUi, "../../topup/entry": { OwnerSettlementCard: () => <i data-owner-settlements="" /> }, "../../notifications/notifications": notificationsUi,
  "../../../../lib/notification-context": notificationContext, "../../../../server/repair-rules": { isUuid } };
test("O-OVW page: one admitted read; forbidden (a revoked session included) → B1-NOPERM; unavailable/off → O-STATES error; ready → the cards", async () => {
  const run = async (result: unknown) => {
    const page = compile("src/components/v3/o/overview/page.tsx", {
      "../../../../server/b062-owner-overview": { ownerOverview: async () => result, ownerMoney: async () => { throw new Error("not on 總覽"); }, ownerSummary: () => null },
      ...pageDeps,
    });
    return renderToStaticMarkup(await (page.OwnerOverviewPage as (p: { session: Session; params?: Record<string, string> }) => Promise<React.ReactElement>)({ session: owner, params }));
  };
  let params: Record<string, string> = {};
  // OWN-33-AC1: 「我的物件」 (RO-UNITS with its RO-UNIT links) below the cards; no notice without via=n.
  const ready = await run({ state: "ready", units, money });
  assert.ok(ready.indexOf('data-testid="owner-overview"') < ready.indexOf('data-testid="owner-units"'));
  assert.ok(ready.indexOf('data-testid="owner-units"') < ready.indexOf("data-owner-settlements"), "OWN-22: the sent settlements below them");
  assert.match(ready, /<h2>我的物件<\/h2>/); assert.match(ready, /href="\/o\/units\//); assert.doesNotMatch(ready, /notification-context|owner-property-/);
  // B-064 OWN-29-AC6: via=n for a listed property → the line and the anchor; an unlisted property → neither.
  params = { via: "n", property: P.toUpperCase(), nk: "vendor_job_assigned", nt: "2026-11-29T01:00:00Z", nz: "Asia/Taipei" };
  const landed = await run({ state: "ready", units, money });
  assert.match(landed, /data-testid="notification-context"/); assert.match(landed, new RegExp(`id="owner-property-${P}"`));
  assert.equal((landed.match(/id="owner-property-/g) ?? []).length, 1, "the property's first line only");
  params = { via: "n", property: I2 };
  assert.doesNotMatch(await run({ state: "ready", units, money }), /notification-context|owner-property-/);
  params = { property: P };
  assert.doesNotMatch(await run({ state: "ready", units, money }), /notification-context|owner-property-/, "no landing without via=n");
  params = {};
  assert.match(await run({ state: "forbidden" }), /owner-overview-noperm/);
  for (const state of ["unavailable", "off"]) {
    const html = await run({ state });
    assert.match(html, /owner-overview-error/); assert.doesNotMatch(html, /NT\$|空租率/);
  }
  for (const [result, shown] of [[{ state: "unavailable" }, false], [{ state: "forbidden" }, false], [{ state: "off" }, false],
    [{ state: "ready", money: { ...money, overdue: [], confirmed: [] } }, false], [{ state: "ready", money }, true]] as const) {
    const summary = compile("src/components/v3/o/overview/page.tsx", {
      "../../../../server/b062-owner-overview": { ownerMoney: async () => result, ownerOverview: async () => { throw new Error("not on 首頁"); }, ownerSummary },
      ...pageDeps,
    });
    const node = await (summary.OwnerSummaryRow as (p: { session: Session }) => Promise<React.ReactElement | null>)({ session: owner });
    assert.equal(node !== null, shown, JSON.stringify(result));
    if (node) assert.match(renderToStaticMarkup(node), /逾期未繳 2 筆/);
  }
});

test("O-OVW route: brand_v3 + owner_home_v1 gate page, owner stylesheet, Suspense skeleton; nav tab 總覽 after 首頁 with the box icon", () => {
  const page = readFileSync("src/app/o/overview/page.tsx", "utf8");
  assert.match(page, /export default withPageFlagGate\(\{\n {2}flagKey: "owner_home_v1",\n {2}flag: async session => \(await brandV3EnabledForOrg\(session\.orgId\)\) && \(await ownerHomeV1EnabledForOrg\(session\.orgId\)\),\n\}/);
  assert.match(page, /<Suspense fallback=\{<OwnerOverviewLoading \/>\}>/); assert.match(page, /href="\/brand\/v3\/owner-overview\.css"/);
  // searchParams are read only inside the page body, after the gate (b073 proves OFF reads none).
  assert.match(page, /async \(\{ searchParams \}: \{ searchParams: Promise<Record<string, string \| string\[\] \| undefined>> \}, session\) =>/);
  assert.match(page, /params=\{\(await searchParams\) \?\? \{\}\}/);
  // PENDING-RON PR-008 a: no 總覽 tab unless owner_home_v1 is on.
  assert.ok(!ownerNavigationV3(owner, [], [], "disabled").areas.some(area => area.id === "overview"));
  const nav = ownerNavigationV3(owner, [], [], "disabled", false, false, false, true);
  assert.deepEqual(nav.areas.slice(0, 3), [
    { id: "home", href: "/o", label: "首頁", icon: "today" }, { id: "overview", href: "/o/overview", label: "總覽", icon: "box" },
    { id: "statements", href: "/o/statements", label: "月報", icon: "doc" }]);
  assert.deepEqual(ownerNavigationV3({ ...owner, kind: "staff", role: "admin" }, [], [], "enabled"), { areas: [], more: [] }, "P-OWN-S gets no owner tabs");
});

test("CSS: its own file, every rule scoped to html[data-brand=v2][data-brand-v3], tokens only, 44px targets", () => {
  const css = readFileSync("public/brand/v3/owner-overview.css", "utf8");
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgb\(|hsl\(/i);
  for (const line of css.split("\n").filter(line => line.includes(" { "))) assert.ok(line.trim().startsWith('html[data-brand="v2"][data-brand-v3]'), line);
  assert.match(css, /\.owner-summary-row \{[^}]*min-height:44px/); assert.match(css, /\.owner-overview-rows > li \{[^}]*min-height:44px/);
  assert.match(css, /\.owner-summary:empty \{ display:none; \}/);
  assert.doesNotMatch(readFileSync("public/brand/v3/owner.css", "utf8"), /owner-overview|owner-summary-row|owner-trend/);
});

test("host files: /o layout and /o page differ from origin/main only by the reviewed B-062 edits, each exactly once", () => {
  for (const file of Object.keys(B062_HOST_EDITS)) {
    const written = readFileSync(file, "utf8"), isLayout = file === "src/app/o/layout.tsx";
    // Spec-Change: Brand 4.0 (hub wave6 BUILD-ORDER B7) — take out the named 4.0 additions of /o first; the proofs below run on the source without them.
    const host = withoutBrandV4HostEdits(file, written);
    if (!isLayout) for (const other of [host, written + written]) assert.throws(() => withoutBrandV4HostEdits(file, other), /exactly once/);
    // Spec-Change: PLT-55-AC8 — prove each edit for the reminder's payment the same way, before the others.
    if (isLayout) for (const [, added] of OWNER_PAYMENT_LINK_LAYOUT_EDITS) {
      assert.throws(() => withoutOwnerPaymentLinkLayoutEdits(host.replace(added, "")), /exactly once/);
      assert.throws(() => withoutOwnerPaymentLinkLayoutEdits(host + added), /exactly once/);
    }
    const served = isLayout ? withoutOwnerPaymentLinkLayoutEdits(host) : host;
    // Spec-Change: PLT-74-AC9 — prove each edit for the LINE settings the same way; the proofs below run on the source without them.
    if (isLayout) for (const [, added] of PLT74_OWNER_LAYOUT_EDITS) {
      assert.throws(() => withoutPlt74LayoutEdits(served.replace(added, "")), /exactly once/);
      assert.throws(() => withoutPlt74LayoutEdits(served + added), /exactly once/);
    }
    const source = isLayout ? withoutPlt74LayoutEdits(served) : served;
    // Spec-Change: OWN-37-AC1 — prove each signing-mail edit the same way; the proofs below run on the source without them.
    if (isLayout) for (const [, added] of OWNER_MAIL_LAYOUT_EDITS) {
      assert.throws(() => withoutOwnerMailLayoutEdits(source.replace(added, "")), /exactly once/);
      assert.throws(() => withoutOwnerMailLayoutEdits(source + added), /exactly once/);
    }
    const actual = isLayout ? withoutOwnerMailLayoutEdits(source) : source;
    // Spec-Change: MGT-176 — prove each payee edit independently, then mutate each B-062 edit on the restored source.
    if (file === "src/app/o/layout.tsx") {
      for (const [, added] of M176_OWNER_LAYOUT_EDITS) {
        assert.throws(() => withoutM176OwnerLayoutEdits(actual.replace(added, "")), /exactly once/);
        assert.throws(() => withoutM176OwnerLayoutEdits(actual + added), /exactly once/);
      }
    }
    const current = file === "src/app/o/layout.tsx" ? withoutM176OwnerLayoutEdits(actual) : actual;
    const base = execFileSync("git", ["show", `${B062_HOST_BASE}:${file}`], { encoding: "utf8" });
    assert.equal(withoutB062HostEdits(file, current), base, file);
    for (const [, added] of B062_HOST_EDITS[file]) {
      assert.throws(() => withoutB062HostEdits(file, current.replace(added, "")), /exactly once/);
      assert.throws(() => withoutB062HostEdits(file, current + added), /exactly once/);
    }
  }
  // The layout branch sits after consent and before the first data read (B-071 S2 order).
  const layout = readFileSync("src/app/o/layout.tsx", "utf8");
  const at = (needle: string) => layout.indexOf(needle);
  // Spec-Change: OWN-37-AC1 / PLT-55-AC8 — consent returns to an earlier signing mail's target or a reminder's payment when there is one.
  assert.ok(at('await requireCurrentConsent(session, "page", kept || path || "/o");') < at("if (await ownerOverviewLayoutBypass(session.orgId, path)) return children;"));
  assert.ok(at("if (await ownerOverviewLayoutBypass(session.orgId, path)) return children;") < at("await ownerPropertyNames(session)"));
});
