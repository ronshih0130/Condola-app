import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { Client } from "pg";
import { DAILY_OPS_FLAG_SQL, dailyOpsEnabledForOrg, dailyOpsPanelEnabledForOrg, dailyOpsPayConfirmEnabledForOrg } from "./b057-daily-ops-flags";
import { brandLeases, brandLeasesReadOnly, leasesListSql, leasesSummarySql, nativeStaffRole } from "./b3-leases";
import { TENANTS_ADMISSION_SQL as ADMIT } from "./b3-tenants";
import { brandPropertyList, PROPERTY_ENDING_SOON_SQL, PROPERTY_TOTALS_SQL } from "./b3-properties-list";
import type { tx } from "./db";
import { FlowError } from "./errors";
import type { Session } from "./types";
import { PropertiesListLoading, PropertiesListView, propertyStatusLabels } from "../components/v3/m/properties/list";
import { LeasesView } from "../components/v3/m/leases/leases";
import type { PropertyListResult } from "./b3-properties-list";

// B-057 S1 (MGT-112-AC1…AC8, MGT-113-AC5 / Round 10 Q16–Q17, MGT-127-AC4, GS-39; design note D5). Synthetic data only.
const requireHere = createRequire(import.meta.url);
const read = (p: string) => readFileSync(p, "utf8");
const BASE = "95d23cc9"; // origin/main before B-057
const baseline = (p: string) => execFileSync("git", ["show", `${BASE}:${p}`], { encoding: "utf8" });
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const session: Session = { userId: id(1), sessionId: id(2), orgId: id(3), liveOrgId: id(3), environment: "live", kind: "staff", role: "manager",
  locale: "zh-TW", calendar: "gregorian", leaseId: null, name: "Synthetic", email: "" };
const saved = process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
test.before(() => { process.env.CUSTOM_ROLES_ORG_ALLOWLIST = ""; });
test.after(() => { if (saved === undefined) delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST; else process.env.CUSTOM_ROLES_ORG_ALLOWLIST = saved; });
const denied = (e: unknown) => e instanceof FlowError && e.key === "errors.forbidden";
const never: typeof tx = async () => { assert.fail("Unexpected transaction"); };
function mock(handler: (sql: string, args: unknown[]) => unknown[], role: string | null): typeof tx {
  return async (_user, fn, _scope, options) => {
    assert.deepEqual(options, { isolation: "repeatable read", readOnly: true });
    return fn({ query: async (sql: string, args: unknown[] = []) => {
      if (sql.startsWith("SET LOCAL statement_timeout")) return { rows: [] };
      if (sql === ADMIT) return { rows: role ? [{ role, directory: false, mobileRequired: false }] : [] };
      return { rows: handler(sql, args) };
    } } as unknown as Client);
  };
}
const anchors = (html: string) => [...html.matchAll(/<a [^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/g)].map(m => [m[1].replace(/&amp;/g, "&"), m[2]]);
const solid = (html: string) => (html.match(/class="btn pri"/g) ?? []).length;

// ---- D5 flags ----
test("D5 daily_ops flags: brand_v3 first, then the item flag; missing org, OFF, throwing lookups are all OFF", async () => {
  const calls: string[] = [];
  const v3 = (on: boolean) => async () => { calls.push("v3"); return on; };
  const item = (on: boolean | "throw") => async (_o: string, key: string) => { calls.push(key); if (on === "throw") throw Error("synthetic"); return on; };
  assert.equal(await dailyOpsPanelEnabledForOrg(null, { v3: v3(true), item: item(true) }), false);
  assert.deepEqual(calls, []);
  assert.equal(await dailyOpsPanelEnabledForOrg(id(3), { v3: v3(false), item: item(true) }), false);
  assert.deepEqual(calls, ["v3"], "the item flag is never read while brand_v3 is OFF");
  calls.length = 0;
  assert.equal(await dailyOpsPanelEnabledForOrg(id(3), { v3: v3(true), item: item(true) }), true);
  assert.equal(await dailyOpsPayConfirmEnabledForOrg(id(3), { v3: v3(true), item: item(true) }), true);
  assert.deepEqual(calls, ["v3", "daily_ops_panel", "v3", "daily_ops_pay_confirm"]);
  assert.equal(await dailyOpsPanelEnabledForOrg(id(3), { v3: v3(true), item: item(false) }), false);
  assert.equal(await dailyOpsPanelEnabledForOrg(id(3), { v3: v3(true), item: item("throw") }), false);
  assert.equal(await dailyOpsPanelEnabledForOrg(id(3), { v3: async () => { throw Error("synthetic"); }, item: item(true) }), false);
  assert.equal(await dailyOpsEnabledForOrg(id(3), "daily_ops_panel", { v3: v3(true), item: async () => "true" as unknown as boolean }), false, "only boolean true is ON");
  // The predicate: strict JSON true on the org, platform enabled true and an allowlist array containing the org.
  for (const part of ["o.feature_flags->$2='true'::jsonb", "f.value->'enabled'='true'::jsonb", "jsonb_typeof(f.value->'allowed_org_ids')='array'",
    "f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)", "JOIN public.platform_settings f ON f.key=$2"]) assert.ok(DAILY_OPS_FLAG_SQL.includes(part), part);
});
test("D5 registry: both flags are registered default false and no migration seeds them", () => {
  const yaml = read("ops/flags.yaml");
  for (const key of ["daily_ops_panel", "daily_ops_pay_confirm"]) {
    assert.match(yaml, new RegExp(`\\n  ${key}:\\n    owner: Ron\\n[^\\n]*\\n    default: false\\n`), key);
    assert.match(yaml, new RegExp(`global_kill: "platform_settings\\.${key} enabled`), key);
  }
  const { readdirSync } = requireHere("node:fs") as typeof import("node:fs");
  const seeded = readdirSync("supabase/migrations").filter(f => read(`supabase/migrations/${f}`).includes("daily_ops_"));
  assert.deepEqual(seeded, []);
});

// ---- Q17: accountant reads 租約 read only (daily_ops_panel ON) ----
test("Q17 R3-LIST: brandLeasesReadOnly admits a native accountant read only, without contact search terms; brandLeases keeps the 403", async () => {
  const on = { v3: async () => true, now: () => new Date("2026-11-15T08:00:00.000Z") };
  const acc = { ...session, role: "accountant" as const };
  await assert.rejects(brandLeases(acc, {}, { ...on, transaction: never }), denied, "today's reader: unchanged 403");
  const sqls: string[] = [];
  const result = await brandLeasesReadOnly(acc, { q: "0912" }, { ...on, transaction: mock((sql) => {
    sqls.push(sql);
    if (sql === leasesSummarySql(false)) return [{ total: 1, filteredCount: 0 }];
    assert.equal(sql, leasesListSql(false)); return [];
  }, "accountant") });
  assert.equal(result.state, "ready");
  assert.deepEqual(sqls, [leasesSummarySql(false), leasesListSql(false)], "phone/email are never search terms for P-ACC");
  // Only a native accountant: admin, manager, maintenance and sandbox gates are 403 before data; the membership decides.
  for (const s of [session, { ...session, role: "admin" as const }, { ...session, role: "maintenance" as const }, { ...acc, needsSandbox: true }, { ...acc, kind: "owner" as const }])
    await assert.rejects(brandLeasesReadOnly(s, {}, { ...on, transaction: never }), denied);
  await assert.rejects(brandLeasesReadOnly(acc, {}, { ...on, transaction: mock(() => assert.fail("no data"), "manager") }), denied);
  await assert.rejects(brandLeasesReadOnly(acc, {}, { ...on, transaction: mock(() => assert.fail("no data"), null) }), denied);
  assert.deepEqual(await brandLeasesReadOnly(acc, {}, { v3: async () => false, transaction: never }), { state: "off" });
  // Admin / manager keep exactly today's reads.
  const mgr: string[] = [];
  await brandLeases(session, {}, { ...on, transaction: mock((sql) => { mgr.push(sql); return sql === leasesSummarySql(true) ? [{ total: 0, filteredCount: 0 }] : []; }, "manager") });
  assert.deepEqual(mgr, [leasesSummarySql(true), leasesListSql(true)]);
});

test("Codex S1 r1: a native member resolved by B-017 (customRole.assigned === false) keeps its native role; an assigned custom role does not", () => {
  const authority = (assigned: boolean | undefined) => ({ orgId: id(3), userId: id(1), sessionId: id(2), nativeRole: "accountant" as const, assigned, keys: ["props.view" as const], photos: false, audit: false });
  const acc = { ...session, role: "accountant" as const };
  assert.equal(nativeStaffRole(acc), "accountant");
  assert.equal(nativeStaffRole({ ...acc, customRole: authority(false) }), "accountant");
  assert.equal(nativeStaffRole({ ...acc, customRole: authority(true) }), null);
  assert.equal(nativeStaffRole({ ...acc, customRole: authority(undefined) }), null, "unknown assignment is not native");
  assert.equal(nativeStaffRole({ ...acc, kind: "owner" }), null);
});

// ---- Q16: 清除搜尋 solid (flag ON only) ----
test("Q16 MGT-112-AC6: with daily_ops_panel 「清除搜尋」 is the solid button and the only action; flag OFF unchanged", () => {
  const none = { state: "ready" as const, q: "zz", page: 1, total: 3, filteredCount: 0, lastPage: 1, hasNext: false, rows: [] };
  const on = renderToStaticMarkup(<LeasesView data={none} locale="zh-TW" params={{ q: "zz" }} ops />);
  const body = on.slice(on.indexOf("v3-leases-empty"));
  assert.equal(solid(body), 1); assert.ok(anchors(body).every(([href, label]) => href === "/m/leases" && label === "清除搜尋"), "only 清除搜尋");
  const off = renderToStaticMarkup(<LeasesView data={none} locale="zh-TW" params={{ q: "zz" }} />);
  assert.equal(solid(off), 0);
});

// ---- S1 property list reader ----
const legacyRow = (n: number, occupied: number, rooms: number) => ({ id: id(100 + n), name: `Synthetic ${n}`, address_display: `Road ${n}`,
  currency: "TWD", rental_mode: "whole_unit", rooms: String(rooms), occupied: String(occupied), owner_name: null });
test("S1 reader: legacy rows/search/paging, org totals and 即將到期 for the listed ids only; failures become unavailable", async () => {
  const calls: unknown[] = [];
  const search = (async (_s: Session, raw: unknown) => { calls.push(raw); return { rows: [legacyRow(1, 2, 3), legacyRow(2, 0, 1)], q: "a", page: 1, hasNext: true, total: 80, from: 1, to: 2 }; }) as never;
  const result = await brandPropertyList(session, { q: "a", page: "1" }, { search, now: () => new Date("2026-11-15T08:00:00.000Z"), transaction: mock((sql, args) => {
    if (sql === PROPERTY_TOTALS_SQL) { assert.deepEqual(args, [session.orgId]); return [{ rooms: 9, occupied: 4 }]; }
    assert.equal(sql, PROPERTY_ENDING_SOON_SQL); assert.deepEqual(args, [session.orgId, [id(101), id(102)], "2026-11-15T08:00:00.000Z"]);
    return [{ id: id(101) }];
  }, "manager") });
  assert.deepEqual(calls, [{ q: "a", page: "1", limit: 50 }]);
  assert.deepEqual(result, { state: "ready", q: "a", page: 1, hasNext: true, total: 80, totals: { rooms: 9, occupied: 4 }, rows: [
    { id: id(101), name: "Synthetic 1", address: "Road 1", occupied: 2, rooms: 3, endingSoon: true },
    { id: id(102), name: "Synthetic 2", address: "Road 2", occupied: 0, rooms: 1, endingSoon: false }] });
  const failing = await brandPropertyList(session, {}, { search, transaction: async () => { throw Error("synthetic"); } });
  assert.deepEqual(failing, { state: "unavailable" });
  await assert.rejects(brandPropertyList({ ...session, role: "maintenance" }, {}, { search: (() => assert.fail("no read")) as never, transaction: never }), denied);
  // Spec-Change: UX review 12/07 (a), MGT-112 / MGT-82: the expressions now live in one shared helper.
  const legacy = read("src/server/queries.ts");
  assert.match(legacy, /propertyOccupancySql\("p.org_id", "p.id"\)/);
  for (const part of ["u.rental_mode = 'by_room'", "u.rental_mode = 'whole_unit'", "IN ('pending_signature','active')", "r.archived_at IS NULL AND u.archived_at IS NULL"])
    assert.ok(PROPERTY_TOTALS_SQL.includes(part), part);
});

// ---- S1 property list view ----
const ready = (rows: Extract<PropertyListResult, { state: "ready" }>["rows"], q = ""): PropertyListResult =>
  ({ state: "ready", q, page: 1, hasNext: false, total: rows.length, totals: { occupied: 3, rooms: 5 }, rows });
const actions = { canCreate: true, canImport: true, emptyAction: { href: "/m/units/new" } };
const rows = [
  { id: id(201), name: "Synthetic A", address: "Road A", occupied: 2, rooms: 2, endingSoon: false },
  { id: id(202), name: "Synthetic B", address: "Road B", occupied: 1, rooms: 3, endingSoon: true },
  { id: id(203), name: "Synthetic C", address: "", occupied: 0, rooms: 1, endingSoon: false },
];
test("S1 MGT-112-AC1/AC3/AC4, MGT-127-AC4, GS-39, Q56/Q57: slim rows open R2-PROP; header 出租 totals; one solid 新增物件", () => {
  const html = renderToStaticMarkup(<PropertiesListView data={ready(rows)} locale="zh-TW" params={{}} actions={actions} />);
  for (const text of ["出租 3／5 間", "Synthetic A", "Road A・出租 2／2", "出租 0／1", "出租中", "即將到期", "待出租", "查看"]) assert.ok(html.includes(text), text);
  assert.deepEqual(propertyStatusLabels(rows[1], "zh-TW"), ["即將到期", "出租中"]);
  // Spec-Change: MGT-231-AC2, 「待出租」 in place of 「招租中」.
  assert.deepEqual(propertyStatusLabels(rows[2], "zh-TW"), ["待出租"]);
  assert.ok(!html.includes("空著"));
  for (const row of rows) assert.ok(anchors(html).some(([href, label]) => href === `/m/properties/${row.id}` && label === "查看"));
  assert.equal(solid(html), 1);
  assert.ok(anchors(html).some(([href, label]) => href === "/m/properties/new" && label === "新增物件"));
  for (const [href, label] of [["/m/import", "匯入"], ["/api/export", "匯出"], ["/m/archive", "封存"]])
    assert.ok(anchors(html).some(([h, l]) => h === href && l === label), label);
  assert.doesNotMatch(html, /NT\$/);
  const noWrite = renderToStaticMarkup(<PropertiesListView data={ready(rows)} locale="zh-TW" params={{}} actions={{ canCreate: false, canImport: false, emptyAction: null }} />);
  assert.equal(solid(noWrite), 0, "no primary without permission (P54)"); assert.ok(!noWrite.includes("/m/import"));
});
test("S1 MGT-112-AC5/AC6/AC7/AC8: empty PROP, search none with solid 清除搜尋 alone, skeleton, error keeps the search", () => {
  const empty = renderToStaticMarkup(<PropertiesListView data={ready([])} locale="zh-TW" params={{}} actions={actions} />);
  // Spec-Change: copy audit Ruling 1, A P1 empty-state titles
  for (const text of ["尚無物件", "先建立物件和單位，之後再補上屋主和租約。", "建立單位"]) assert.ok(empty.includes(text), text);
  assert.equal(solid(empty), 1); assert.ok(empty.includes("<svg"));
  const emptyNoPerm = renderToStaticMarkup(<PropertiesListView data={ready([])} locale="zh-TW" params={{}} actions={{ ...actions, emptyAction: null }} />);
  assert.equal(solid(emptyNoPerm), 0);
  const none = renderToStaticMarkup(<PropertiesListView data={ready([], "zz")} locale="zh-TW" params={{ q: "zz" }} actions={actions} />);
  for (const text of ["找不到符合的結果", "換個關鍵字，或清除搜尋看全部。"]) assert.ok(none.includes(text), text);
  const body = none.slice(none.indexOf("v3-ops-empty"));
  assert.equal(solid(body), 1); assert.deepEqual(anchors(body), [["/m/properties", "清除搜尋"]]);
  assert.ok(!none.includes("新增物件"));
  // Codex S1 r1: an empty page past the end of a non-empty search is not "no results"; it links back to page 1 with q.
  const past: PropertyListResult = { state: "ready", q: "Alpha", page: 2, hasNext: false, total: 1, totals: { occupied: 1, rooms: 1 }, rows: [] };
  const exhausted = renderToStaticMarkup(<PropertiesListView data={past} locale="zh-TW" params={{ q: "Alpha", page: "2" }} actions={actions} />);
  assert.ok(!exhausted.includes("找不到符合的結果"));
  assert.ok(anchors(exhausted).some(([href]) => href === "/m/properties?q=Alpha"), "back to page 1, search kept");
  const pastNoQ = renderToStaticMarkup(<PropertiesListView data={{ ...past, q: "" }} locale="zh-TW" params={{ page: "3" }} actions={actions} />);
  // Spec-Change: copy audit Ruling 1, A P1 empty-state titles
  assert.ok(!pastNoQ.includes("尚無物件"), "an exhausted page is not the empty state");
  const loading = renderToStaticMarkup(<PropertiesListLoading locale="zh-TW" />);
  assert.match(loading, /aria-busy="true"/); assert.doesNotMatch(loading.replace(/<[^>]+>/g, ""), /NT\$|\d/);
  const failed = renderToStaticMarkup(<PropertiesListView data={{ state: "unavailable" }} locale="zh-TW" params={{ q: "a&b" }} actions={actions} />);
  assert.ok(failed.includes("資料載入失敗")); assert.match(failed, /value="a&amp;b"/);
  assert.match(failed, /<a class="btn pri" href="\/m\/properties\?q=a%26b">再試一次<\/a>/); assert.equal(solid(failed), 1);
});

// ---- Pages: flag OFF parity ----
function compile(source: string, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name === "next/link") name = "@/components/link"; // Historical source uses the original module.
    if (name in mocks) return mocks[name];
    if (["react", "react/jsx-runtime"].includes(name)) return requireHere(name);
    throw new Error(`Unmocked dependency: ${name}`);
  }, exports);
  return exports;
}
function propertiesPageMocks(trace: string[], flag: boolean | "throw") {
  const legacy = { rows: [legacyRow(1, 1, 2)], q: "", page: 1, hasNext: false, total: 1, from: 1, to: 1 };
  return {
    "@/components/row-links": requireHere("../components/row-links"),
    "@/components/property-entry-status": requireHere("../components/property-entry-status"),
    "@/components/management-empty-state": { ManagementEmptyState: ({ page }: { page: string }) => <div data-es={page} /> },
    "@/server/consent-gate": { requireCurrentConsent: async () => { trace.push("consent"); } },
    "@/components/link": { __esModule: true, default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> },
    "@/i18n/record-archive": { archiveCopy: () => ({ entry: "archive-entry" }) },
    "@/i18n": { makeT: () => (key: string) => key },
    "@/components/list-search": { ListPager: () => <nav data-pager />, ListSearch: ({ q }: { q: string }) => <form data-q={q} />, listSummary: () => "summary" },
    "@/components/ui": { PageHeader: ({ title, actions }: { title: string; actions: React.ReactNode }) => <header>{title}{actions}</header> },
    "@/server/queries": { searchProperties: async () => { trace.push("legacy-read"); return legacy; } },
    "@/server/sandbox-data": { displaySampleName: (v: string) => v },
    "@/server/session": { getSession: async () => { trace.push("session"); return { ...session, role: "admin" }; } },
    "@/server/b057-daily-ops-flags": { dailyOpsPanelEnabledForOrg: async () => { trace.push("flag"); if (flag === "throw") return false; return flag; } },
    "@/components/v3/m/properties/list-page": { PropertiesListV3Page: () => { trace.push("v3"); return <div data-v3 />; } },
    "@/components/v3/m/properties/list": { PropertiesListLoading: () => <div data-loading /> },
  };
}
test("/m/properties flag OFF renders exactly the base page (same reads); ON renders only the v3 list", async () => {
  const run = async (source: string, flag: boolean | "throw") => {
    const trace: string[] = [];
    const page = compile(source, propertiesPageMocks(trace, flag)).default as (p: unknown) => Promise<React.ReactElement>;
    return { html: renderToStaticMarkup(await page({ searchParams: Promise.resolve({}) })), trace };
  };
  const base = await run(baseline("src/app/m/properties/page.tsx"), false);
  for (const flag of [false, "throw"] as const) {
    const head = await run(read("src/app/m/properties/page.tsx"), flag);
    assert.equal(head.html, base.html, `flag OFF (${flag}) markup`);
    assert.deepEqual(head.trace, ["consent", "session", "flag", "legacy-read"]);
  }
  assert.deepEqual(base.trace, ["consent", "session", "legacy-read"]);
  const on = await run(read("src/app/m/properties/page.tsx"), true);
  assert.deepEqual(on.trace, ["consent", "session", "flag", "v3"], "ON: the v3 body only, no legacy read");
  assert.match(on.html, /ops-list\.css/);
});
test("/m/properties flag OFF: pending create link uses the existing working text", async () => {
  const trace: string[] = [];
  const page = compile(read("src/app/m/properties/page.tsx"), {
    ...propertiesPageMocks(trace, false),
    "@/components/property-entry-status": compile(read("src/components/property-entry-status.tsx"), {
      "@/components/link": { useLinkStatus: () => ({ pending: true }) },
    }),
  }).default as (p: unknown) => Promise<React.ReactElement>;
  const html = renderToStaticMarkup(await page({ searchParams: Promise.resolve({}) }));
  const entry = html.match(/<a[^>]*href="\/m\/properties\/new"[^>]*>(.*?)<\/a>/)?.[1] ?? "";
  assert.match(entry, /aria-busy="true"/);
  assert.match(entry, /i_portal_working/);
});
test("/m/leases flag OFF: R3-LIST keeps today's reader for every role and the outline 清除搜尋; ON routes through MGT-175 with R3-LIST permissions", async () => {
  for (const flag of [false, true]) for (const role of ["accountant", "manager"] as const) {
    const seen: string[] = [];
    const reader = (name: string) => async () => { seen.push(name); return { state: "ready", q: "z", page: 1, total: 1, filteredCount: 0, lastPage: 1, hasNext: false, rows: [] }; };
    const mod = compile(read("src/components/v3/m/leases/page.tsx"), {
      // Brand 4.0 is off here; src/server/brand-v4-leases.test.tsx tests the switch.
      "../../../../server/brand-v4": { pageBrandV4: async () => false }, "../../../v4/leases-list": { leaseRows: (rows: unknown) => rows }, "../../../v4/lease-turns": { readLeaseTurns: async () => ({ signings: [], steps: [] }) },
      "../../../../server/b3-leases": { brandLeases: reader("brandLeases"), brandLeasesReadOnly: reader("brandLeasesReadOnly"), nativeStaffRole },
      "../../../../server/mgt175-lists": { readMgt175List: async () => { seen.push("mgt175"); return { state:role==="accountant"?"forbidden":"ready",rows:[] }; } },
      "../lists/list": { mgt175Href:()=>"/m/leases" },
      "../../../../server/errors": { FlowError, logServerError: () => {} },
      "../../../../server/onboarding-progress": { readSetupStep: async () => ({permissions:[]}) },
      "../../../../lib/empty-cta": { emptyActionAllowed: () => false, emptyPageAction: () => null },
      "./leases": { LeasesView: ({ ops, data }: { ops?: boolean; data: {state:string;list?:{state:string}} }) => <div data-ops={String(ops)} data-state={data.state==="mgt175"?data.list?.state:data.state} />, leasesHref: () => "/m/leases", leasePanelHref: () => "/m/leases?lease=x" },
      "../../../../server/b057-daily-ops-flags": { dailyOpsPanelEnabledForOrg: async () => flag },
      // B-057 S3: the 待補資料 reader runs only with the flag ON; the drawer reader only with ?lease=.
      "./lease-panel": { LeasePanelDrawer: () => <div data-drawer /> },
      "../../../../server/b3-lease-panel": { brandLeaseGaps: async () => { seen.push("gaps"); return { k: 0, ids: [] }; },
        brandLeasePanel: async () => { seen.push("panel"); return { state: "not_found" }; } },
      "../../../../server/repair-rules": { isUuid: () => true },
    });
    const html = renderToStaticMarkup(await (mod.LeasesV3Page as (p: unknown) => Promise<React.ReactElement>)({ session: { ...session, role }, params: { q: "z" } }));
    // Spec-Change: MGT-175-AC3/AC6 — gated list reads its batched facts, not the retired gap lead.
    assert.deepEqual(seen, flag?["mgt175"]:["brandLeases"], `${flag} ${role}`);
    assert.match(html, new RegExp(`data-ops="${flag}"`));
    assert.match(html, new RegExp(`data-state="${flag && role==="accountant"?"forbidden":"ready"}"`));
  }
});

test("UX walk 12/07: list totals and property hero use one rentable-target definition", () => {
  const list = read("src/server/queries.ts");
  const totals = read("src/server/b3-properties-list.ts");
  const hero = read("src/server/b3-property.ts");
  assert.match(list, /propertyOccupancySql\(/);
  assert.match(totals, /propertyOccupancySql\(/);
  assert.match(hero, /propertyTargetsSql\(/);
  assert.match(hero, /propertyLeaseStatusSql\(/);
});
