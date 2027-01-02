import assert from "node:assert/strict";
import { MoreV4 } from "../components/v4/more";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import postcss from "postcss";
import * as i18n from "../i18n";
import * as copy from "../i18n/lanes/brand-v3";
import { b056TrialCopy } from "../i18n/b056-trial";
import { formatTrialDate } from "./b056-trial-rules";
import * as nav from "./nav-v3";
import { can, hasPersonalReminders, noPermHref, roleHome } from "./perms";
import { brandRoot } from "../lib/brand-root";
import { RoleAvatar } from "../components/v3/role-avatar";
import * as brandV4Frame from "../components/brand-v4-frame";
import { ShellIcon } from "../components/v3/shell/icon";
import type { Session } from "./types";
import { FLAG_GATE } from "./flag-gate";

const requireHere = createRequire(import.meta.url);
function compile(source: string, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name === "@/lib/cookie-names") return requireHere("../lib/cookie-names");
    if (name === "next/link") name = "@/components/link"; // Historical source uses the original module.
    if (name in mocks) return mocks[name];
    // PLT-76-AC11: the real rule for which pages leave the signed-in name out, with the same mocked address.
    if (name === "@/server/header-name") return compile(readFileSync("src/server/header-name.ts", "utf8"), mocks);
    // PLT-34-AC4: these existing shell cases exercise the unified rollout OFF.
    if (name === "./global-search") return { useGlobalSearch: () => undefined };
    if (name === "./line-switch") return { useLineSwitch: () => ({ view: null, close: () => {}, load: async () => {} }), LineSwitchRows: () => null };
    if (name === "../../../i18n/lanes/line-switch") return requireHere("../i18n/lanes/line-switch");
    if (name === "@/server/line/shell-switch") return { readLineSwitchForShell: async () => null };
    // B-074 R6-FAB: existing shell cases render no 「＋」 (the mount is covered in b074-quick-action-access.test.ts).
    if (name === "../m/quick-actions/host") return { QuickActionsHost: () => null };
    if (name === "@/server/b074-quick-action-access") return { loadQuickActions: async () => [] };
    if (name === "@/server/staff-bell-v4") return { staffBellV4: async () => false };
    if (name === "@/server/bank-menu-v4") return { bankMenuOffV4: async () => false };
    if (name === "@/server/lease-menu") return { leaseListClosed: async () => false };
    if (name === "@/server/owner-group-setup") return { ownerGroupMenu: async () => false };
    if (name === "../../../i18n/lanes/notification-center") return requireHere("../i18n/lanes/notification-center");

    // Lauren 2d: a migrated gate page imports the real page wrapper, compiled with the same mocks.
    if (name === "@/server/page-flag-gate") return compile(readFileSync("src/server/page-flag-gate.ts", "utf8"), mocks);
    if (name === "@/server/flag-gate") return { FLAG_GATE };
    if (name === "react" || name === "react/jsx-runtime") return requireHere(name);
    if (name.endsWith(".css")) return {};
    throw new Error(`Unmocked dependency: ${name}`);
  }, exports);
  return exports;
}
const source = (file: string) => readFileSync(file, "utf8");
const stub = ({ children, ...props }: Record<string, unknown> & { children?: React.ReactNode }) => <div data-props={JSON.stringify(props)}>{children}</div>;
const session: Session = { kind: "staff", role: "admin", orgId: "org", liveOrgId: "org", userId: "user", sessionId: "session", name: "陳小明", email: "fixture@example.invalid", locale: "zh-TW", environment: "live", calendar: "gregorian", leaseId: null };
const link = { __esModule: true, default: "a" };
async function renderLayout(text: string, mocks: Record<string, unknown>) {
  const layout = compile(text, mocks).default as (props: { children: React.ReactNode }) => Promise<React.ReactNode>;
  return renderToStaticMarkup(await layout({ children: <main data-testid="content">fixture</main> }));
}

test("PLT-76-AC11: an invitation page never carries the signed-in person's name; every other page keeps it", async () => {
  for (const kind of ["staff", "tenant", "owner"] as const) for (const v3 of [false, true]) for (const path of ["/accept/line-" + "a".repeat(24), "/accept/fixture", "/t", "/privacy", "/acceptable"]) {
    const actor = { ...session, kind };
    const html = await renderLayout(source("src/app/layout.tsx"), {
      "next/headers": { headers: async () => ({ get: (name: string) => name === "x-pathname" ? path : null }) }, "@/components/link": link, "@/i18n": i18n,
      "@/components/auth-hash": { AuthHashForward: stub }, "@/components/chunk-reload": { ChunkReloadListener: stub },
      "@/components/chrome": { BrandLink: stub, LocaleLinks: stub, ResetButton: stub, SignOutButton: () => <button data-testid="sign-out" /> },
      "@/components/report-draft-lifecycle": { ReportDraftLifecycle: () => null },
      "@/components/required-validity": { RequiredValidity: stub }, "@/components/env-mode": { EnvBanner: stub },
      "@/components/locale": { LocaleProvider: stub }, "@/server/demo": { demoModeEnabled: () => false },
      "@/server/brand-v2": { brandV2EnabledForOrg: async () => true }, "@/server/brand-v4": { brandV4ForRequest: async () => false }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => v3 },
      "@/server/sandbox": { sandboxChrome: async () => ({ environment: "live" }) },
      "@/server/session": { requestPrefs: async () => ({ locale: "zh-TW" }), readSession: async () => actor },
      "@/components/brand-v4-frame": brandV4Frame, "@/lib/brand-root": { brandRoot }, "@/components/v3/role-avatar": { RoleAvatar }, "@/server/vendor-workbench": { vendorWorkbenchBrandOrg: async () => null },
    });
    const at = [kind, v3, path].join();
    assert.equal(html.includes(actor.name), !path.startsWith("/accept/"), at);
    assert.ok(!html.includes(actor.email) && html.includes('data-testid="sign-out"'), at);
  }
});

test("PLT-46-AC1 / MGT-47-AC1: SH-SANDBOX root OFF is byte-identical to 529b4fa, ON retains root controls regardless of first-load path", async () => {
  const old = execFileSync("git", ["show", "529b4fa:src/app/layout.tsx"], { encoding: "utf8" });
  for (const locale of ["zh-TW", "en"] as const) for (const kind of ["staff", "tenant", "owner"] as const) for (const environment of ["live", "sandbox"] as const) for (const path of ["/m", "/m/payments", "/o", "/o/statements", "/privacy", "/terms", "/other", "/t", "/consent"]) {
    let on = false;
    const actor = { ...session, locale, kind, environment };
    const mocks = {
      "next/headers": { headers: async () => ({ get: () => path }) }, "@/components/link": link,
      "@/i18n": i18n,
      "@/components/auth-hash": { AuthHashForward: stub }, "@/components/chunk-reload": { ChunkReloadListener: stub },
      "@/components/chrome": { BrandLink: stub, LocaleLinks: stub, ResetButton: stub, SignOutButton: stub },
      "@/components/report-draft-lifecycle": { ReportDraftLifecycle: () => null },
      "@/components/required-validity": { RequiredValidity: stub }, "@/components/env-mode": compile(source("src/components/env-mode.tsx"), chromeMocks(locale, path)),
      "@/components/locale": compile(source("src/components/locale.tsx"), { "@/i18n": i18n }), "@/server/demo": { demoModeEnabled: () => true },
      "@/server/brand-v2": { brandV2EnabledForOrg: async () => true }, "@/server/brand-v4": { brandV4ForRequest: async () => false }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => on },
      "@/server/sandbox": { sandboxChrome: async () => ({ environment }) },
      "@/server/session": { requestPrefs: async () => ({ locale }), readSession: async () => actor },
      "@/components/brand-v4-frame": brandV4Frame, "@/lib/brand-root": { brandRoot }, "@/components/v3/role-avatar": { RoleAvatar },
      // B-063: only a /vendor-account path with the workbench open returns an organization; elsewhere null.
      "@/server/vendor-workbench": { vendorWorkbenchBrandOrg: async () => null },
    };
    assert.equal(await renderLayout(source("src/app/layout.tsx"), mocks), await renderLayout(old, mocks));
    on = true;
    const html = await renderLayout(source("src/app/layout.tsx"), mocks);
    assert.ok(html.includes('class="top"'));
    assert.ok(html.includes('data-testid="site-footer"'));
    assert.equal(html.includes('class="env-banner"'), environment === "sandbox");
  }
});

test("PLT-46-AC1 / PLT-44-AC8: SH-ME/SH-ORG/SH-TRIAL manager OFF preserves markup, readers and redirect order", async () => {
  const old = execFileSync("git", ["show", "529b4fa:src/app/m/layout.tsx"], { encoding: "utf8" });
  for (const role of ["admin", "manager", "accountant", "maintenance"] as const) for (const environment of ["live", "sandbox"] as const) for (const hidden of [false, true]) for (const demo of [false, true]) for (const path of (role === "maintenance" ? ["/m/tickets", "/m/account"] : ["/m", "/m/payments", "/m/account"])) {
    const actor = { ...session, role, environment };
    let calls: string[] = [];
    let on = false;
    let shellProps: Record<string, unknown> = {};
    const itemReads: boolean[] = [];
    const mocks = {
      // B-059 (GS-46): the 單位分派 nav row's flag, read only inside the v3 branch and only for admin/manager.
      "@/server/b059-maint-unit-assign": { maintUnitAssignEnabledForOrg: async () => { itemReads.push(on); return false; } },
      "next/headers": { headers: async () => ({ get: () => path }), cookies: async () => { calls.push("cookies"); return { get: () => ({ value: hidden ? "1" : "0" }) }; } },
      "next/navigation": { redirect: (to: string) => { throw new Error(to); } }, "@/build-info": { BUILD_SHA: "fixture" },
      "@/components/chrome": { Sidebar: stub, TaskPanel: stub },
      "@/server/consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); } },
      "@/server/demo": { demoModeEnabled: () => demo }, "@/server/perms": { can, noPermHref: (p: string, s: Session) => { calls.push("permission"); return noPermHref(p, s); } },
      "@/server/queries": { loadManagerChrome: async () => { calls.push("chrome"); return { flags: { property: true }, firm: { name: "fixture" }, badge: { pending: 2, tickets: 3 } }; } },
      // The 3.0 shell's own read of the company, at the same place in the order; never with brand_v3 OFF.
      "@/server/company-switches": { loadShellV3: async () => { assert.ok(on); calls.push("chrome"); return { flags: {}, firm: { name: "fixture" }, badge: { pending: 0, tickets: 0 } }; } },
      "@/server/session": { getSession: async () => actor },
      "@/server/b056-trial": { trialBannerFor: async () => { calls.push("trial"); return { kind: "fixture" }; } },
      "@/components/b056-trial-banner": { TrialBanner: stub }, "@/server/brand-v4": { brandV4ForRequest: async () => false }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => on },
      "@/i18n/lanes/brand-v3": copy, "@/server/nav-v3": nav, "@/components/v3/shell/manager-shell": { ManagerShellV3: (props: Record<string, unknown>) => { shellProps = props; return stub(props); } },
    };
    const baseline = await renderLayout(old, mocks); const baselineCalls = calls;
    calls = []; assert.equal(await renderLayout(source("src/app/m/layout.tsx"), mocks), baseline);
    assert.deepEqual(calls, baselineCalls);
    assert.deepEqual(itemReads, [], "brand_v3 OFF never reads maint_unit_assign");
    on = true; calls = [];
    const html = await renderLayout(source("src/app/m/layout.tsx"), mocks);
    assert.deepEqual(calls, baselineCalls);
    assert.deepEqual(itemReads, role === "admin" || role === "manager" ? [true] : []);
    // Spec-Change: MGT-139 search options now travel in the properties area; expected authority and scope are unchanged.
    assert.deepEqual((shellProps.areas as nav.ManagerAreaV3[]).find(area => area.id === "properties")?.search, role === "maintenance" ? undefined : {
      phone: role === "admin" || role === "manager",
      scope: `${actor.userId}:${actor.orgId}:${environment}:${role}:${can(actor, "props.edit")}:false`,
    });
    assert.equal(shellProps.showReset, demo && role === "admin");
    assert.equal(shellProps.canSwitchCompany, true);
    assert.equal(shellProps.hasLiveCompany, true);
    // Eligibility does not depend on the first path (the layout is retained on client navigation); the shell filters by path.
    assert.equal(Boolean(shellProps.trialBanner), role === "admin" && environment === "live");
    assert.doesNotMatch(html, /class="app"|id="nav-open"/);
    assert.ok(html.includes('data-testid="content"'));
  }
});

test("B-059 GS-46 nav row: 「單位分派」 needs brand_v3 AND maint_unit_assign on every v3 shell path (money, report, notify, plain)", async () => {
  const cases: { role: Session["role"]; path: string }[] = [
    { role: "admin", path: "/m" }, { role: "manager", path: "/m" }, { role: "manager", path: "/m/notify" },
    { role: "accountant", path: "/m/payments" }, { role: "accountant", path: "/m/reports" }, { role: "maintenance", path: "/m/tickets" },
  ];
  for (const { role, path } of cases) for (const brand of [false, true]) {
    const reads: string[] = [];
    let props: Record<string, unknown> | null = null;
    const mocks = {
      "next/headers": { headers: async () => ({ get: () => path }), cookies: async () => ({ get: () => undefined }) },
      "next/navigation": { redirect: (to: string) => { throw new Error(to); } }, "@/build-info": { BUILD_SHA: "fixture" },
      "@/components/chrome": { Sidebar: stub, TaskPanel: stub }, "@/server/consent-gate": { requireCurrentConsent: async () => {} },
      "@/server/demo": { demoModeEnabled: () => false }, "@/server/perms": { can, noPermHref, hasPersonalReminders },
      "@/server/queries": { loadManagerChrome: async () => ({ flags: {}, firm: { name: "fixture" }, badge: {} }) },
      "@/server/company-switches": { loadShellV3: async () => ({ flags: {}, firm: { name: "fixture" }, badge: {} }) },
      "@/server/session": { getSession: async () => ({ ...session, role }) }, "@/server/b056-trial": { trialBannerFor: async () => null },
      "@/components/b056-trial-banner": { TrialBanner: stub }, "@/server/brand-v4": { brandV4ForRequest: async () => false }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => { reads.push("brand"); return brand; } },
      // maint_unit_assign is ON for this organization in every case.
      "@/server/b059-maint-unit-assign": { maintUnitAssignEnabledForOrg: async () => { reads.push("item"); return true; } },
      "@/i18n/lanes/brand-v3": copy, "@/server/nav-v3": nav,
      "@/components/v3/shell/manager-shell": { ManagerShellV3: (value: Record<string, unknown>) => { props = value; return stub(value); } },
    };
    let html = "";
    try { html = await renderLayout(source("src/app/m/layout.tsx"), mocks); } catch (error) {
      assert.ok(!brand, `${role} ${path}: only the OFF route gates redirect (${(error as Error).message})`); html = `redirect:${(error as Error).message}`;
    }
    const label = `${role} ${path} brand_v3 ${brand}`;
    const links = (props as { areas?: { links: { href: string }[] }[] } | null)?.areas?.flatMap(a => a.links.map(l => l.href)) ?? [];
    if (!brand) {
      // brand_v3 OFF: never the v3 shell (whatever exact-route reader asked), never the item flag, never the row.
      assert.equal(props, null, label); assert.ok(!reads.includes("item"), label); assert.doesNotMatch(html, /\/m\/assign/, label);
    } else if (role === "admin" || role === "manager") {
      assert.ok(links.includes("/m/assign"), label); assert.deepEqual(reads.filter(r => r === "item"), ["item"], label);
    } else {
      assert.ok(!links.includes("/m/assign"), label); assert.ok(!reads.includes("item"), label);
    }
  }
});

test("SH-ORG / PLT-44-AC13: layout uses existing env eligibility, including missing live company and custom-role refusal", async () => {
  for (const liveOrgId of ["org", ""]) for (const assigned of [undefined, false, true]) {
    const actor: Session = { ...session, liveOrgId, customRole: assigned === undefined ? undefined : { orgId: "org", userId: "user", sessionId: "session", nativeRole: "admin", assigned, keys: ["props.view"], audit: false, photos: false } };
    let props: Record<string, unknown> = {};
    const mocks = {
      "next/headers": { headers: async () => ({ get: () => "/m/account" }), cookies: async () => ({ get: () => undefined }) },
      "next/navigation": { redirect: (to: string) => { throw new Error(to); } }, "@/build-info": { BUILD_SHA: "fixture" },
      "@/components/chrome": { Sidebar: stub, TaskPanel: stub }, "@/server/consent-gate": { requireCurrentConsent: async () => {} },
      "@/server/demo": { demoModeEnabled: () => false }, "@/server/perms": { can, noPermHref },
      "@/server/queries": { loadManagerChrome: async () => ({ flags: {}, firm: { name: "fixture" }, badge: {} }) },
      "@/server/company-switches": { loadShellV3: async () => ({ flags: {}, firm: { name: "fixture" }, badge: {} }) },
      "@/server/session": { getSession: async () => actor }, "@/server/b056-trial": { trialBannerFor: async () => null },
      "@/server/b059-maint-unit-assign": { maintUnitAssignEnabledForOrg: async () => false },
      "@/components/b056-trial-banner": { TrialBanner: stub }, "@/server/brand-v4": { brandV4ForRequest: async () => false }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => true },
      "@/i18n/lanes/brand-v3": copy, "@/server/nav-v3": nav,
      "@/components/v3/shell/manager-shell": { ManagerShellV3: (value: Record<string, unknown>) => { props = value; return stub(value); } },
    };
    await renderLayout(source("src/app/m/layout.tsx"), mocks);
    assert.equal(props.canSwitchCompany, Boolean(liveOrgId) && assigned !== true);
    assert.equal(props.hasLiveCompany, Boolean(liveOrgId));
  }
});

// Render real shared controls. State is injected only for open-state SSR assertions;
// browser tests below cover actual click, focus, keyboard, and dismiss behaviour.
function chromeMocks(locale: i18n.Locale, path: string) {
  return {
    "@/components/link": link, "next/navigation": { usePathname: () => path },
    "@/server/perms": {}, "@/line-copy": {}, "./brand": {},
    "./locale": { useT: () => i18n.makeT(locale), useLocale: () => locale },
  };
}
function renderShell({ path = "/m", open = null, baseline = false, ...overrides }: Record<string, unknown> & { path?: string; open?: "avatar" | "org" | null } = {}) {
  const locale = (overrides.locale || "zh-TW") as i18n.Locale;
  const chrome = compile(source("src/components/chrome.tsx"), chromeMocks(locale, path));
  const mocks = {
    "@/components/link": link, "next/navigation": { usePathname: () => path }, "../../../i18n": i18n,
    "../../../i18n/lanes/brand-v3": copy, "../../../server/nav-v3": nav,
    "../../brand-v4-frame": brandV4Frame, "../../chrome": chrome, "../role-avatar": { RoleAvatar }, "./icon": { ShellIcon },
    ...(open ? { react: { ...React, useState: () => [{ kind: open, top: 64, left: 8 }, () => {}] } } : {}),
  };
  const shared = compile(source("src/components/v3/shell/shared-shell.tsx"), mocks);
  const text = baseline ? execFileSync("git", ["show", "54fedb07f5cd851aa22683e585dbf1dbec2eb1ca:src/components/v3/shell/manager-shell.tsx"], { encoding: "utf8" }) : source("src/components/v3/shell/manager-shell.tsx");
  const search = overrides.realSearch ? { "./global-search": compile(source("src/components/v3/shell/global-search.tsx"), {
    ...mocks,
    "../../../i18n/lanes/brand-v3-global-search": requireHere("../i18n/lanes/brand-v3-global-search"),
    "../../../i18n/lanes/brand-v3-property": requireHere("../i18n/lanes/brand-v3-property"),
    "../../../lib/global-search": requireHere("../lib/global-search"),
    "../../../sample-name": requireHere("../sample-name"),
  }) } : {};
  const Shell = compile(text, { ...mocks, ...search, "./shared-shell": shared }).ManagerShellV3 as React.ComponentType<Record<string, unknown>>;
  return renderToStaticMarkup(<Shell areas={nav.areasFor(session)} tabs={nav.tabsFor(session)} locale={locale} name={session.name} role="admin" firm="安居代管"
    sandbox={false} showReset={true} hasLiveCompany={true} canSwitchCompany={true} todayTitle={copy.shellTodayTitle(new Date("2026-11-13T00:00:00+08:00"), locale)}
    buildSha="fixture" trialBanner={<p data-testid="trial-banner">trial</p>} {...overrides}><h1>content</h1></Shell>);
}

test("SH-DESK/SH-PHONE/SH-ME / PLT-44, PLT-48-AC2: identity, current nav, default-closed menus and bottom build SHA", () => {
  for (const path of ["/m", "/m/payments", "/m/more", "/m/units"]) {
    const html = renderShell({ path });
    assert.match(html, /安居代管｜陳小明（管理員）/);
    assert.match(html, /party-name" aria-hidden="true">陳/);
    assert.match(html, /<span class="page-title-desk">/);
    assert.equal((html.match(/data-testid="avatar-menu-trigger"[^>]+aria-expanded="false"/g) ?? []).length, 2);
    assert.doesNotMatch(html, /data-testid="avatar-menu"|data-testid="org-menu"|shell-tools|data-testid="sign-out"/);
    assert.equal((html.match(/data-testid="build-sha"/g) ?? []).length, 1);
    assert.ok(html.indexOf('data-testid="build-sha"') > html.indexOf("<h1>content</h1>"));
    assert.doesNotMatch(html, /class="top"|class="side"|tryout-panel|href="\/m\/(properties|leases)\/new"/);
    const activeTab = path === "/m" ? "today" : path === "/m/units" ? "properties" : "more";
    assert.match(html.split('data-testid="v3-phone-tabs"')[1], new RegExp(`data-area="${activeTab}" class="on" aria-current="page"`));
    const title = path === "/m" ? "今天・11 月 13 日（五）" : nav.crumbFor(path, session).join(" › ");
    assert.ok(html.includes(`<span class="page-title-desk">${title}</span>`));
  }
});

test("SH-ME: open avatar menu uses approved bilingual strings, current language, POST logout, admin/demo-only reset", () => {
  assert.match(renderShell({ locale: "en", name: "Alex Chen" }), /party-name" aria-hidden="true">C<\/span>/);
  for (const locale of ["zh-TW", "en"] as const) for (const role of ["admin", "manager", "accountant", "maintenance"] as const) for (const showReset of [false, true]) {
    const html = renderShell({ open: "avatar", locale, role, showReset, path: "/m/units" });
    const menu = html.split('data-testid="avatar-menu"')[1].split('<nav class="tabbar"')[0];
    const t = i18n.makeT(locale);
    for (const key of ["i_account", "s_ae41d00", "s_66ab2dd", "i_lang_zh", "i_lang_en"]) assert.ok(menu.includes(t(key)), key);
    assert.ok(menu.includes(copy.brandV3ShellCopy(locale).menuContext.replace("{role}", t(`i_role_${role}`)).replace("{company}", "安居代管")));
    assert.match(menu, /href="\/m\/account"/);
    assert.match(menu, new RegExp(`aria-current="true" data-testid="locale-${locale === "en" ? "en" : "zh"}"`));
    assert.equal((menu.match(/aria-current="true"/g) ?? []).length, 1);
    assert.match(menu, /href="\/api\/demo\/locale\?set=zh-TW&amp;next=%2Fm%2Funits"/);
    assert.match(menu, /href="\/api\/demo\/locale\?set=en&amp;next=%2Fm%2Funits"/);
    assert.match(menu, /<form action="\/api\/auth\/sign-out" method="post">/);
    assert.equal(menu.includes('data-testid="reset-demo"'), role === "admin" && showReset);
    if (role === "admin" && showReset) assert.ok(menu.indexOf('data-testid="reset-demo"') > menu.indexOf('data-testid="sign-out"'));
  }
});

test("SH-ORG / PLT-44: desktop manager context retains its full title with or without the switch", () => {
  for (const canSwitchCompany of [true, false]) {
    const [phone, sidebar] = renderShell({ canSwitchCompany, firm: "示範住宅管理", name: "測試帳號" }).split('<aside class="sidebar">');
    assert.doesNotMatch(phone, /shell-org-label/);
    assert.match(sidebar, /<span class="shell-org-label" title="示範住宅管理｜測試帳號（管理員）">示範住宅管理｜測試帳號（管理員）<\/span>/);
    assert.equal(sidebar.includes("▾"), canSwitchCompany);
  }
  const styles: Record<string, string> = {};
  postcss.parse(source("public/brand/v3/shell.css")).walkRules('html[data-brand="v2"][data-brand-v3] .v3-shell .side-head .shell-org-label', rule => {
    rule.walkDecls(d => { styles[d.prop] = d.value; });
  });
  assert.equal(styles["white-space"], "nowrap");
  assert.equal(styles.overflow, "hidden");
  assert.equal(styles["text-overflow"], "ellipsis");
});

test("SH-ORG / PLT-44-AC12/AC13: context is plain without switching; current checkmark, divider and sample company last", () => {
  const plain = renderShell({ canSwitchCompany: false, hasLiveCompany: false });
  assert.match(plain, /<div class="cap">安居代管｜陳小明（管理員）<\/div>/);
  assert.doesNotMatch(plain, /▾|data-testid="org-switch"/);
  for (const sandbox of [false, true]) {
    const html = renderShell({ open: "org", sandbox, path: "/m/units" });
    assert.match(html, /▾/);
    const menu = html.split('data-testid="org-menu"')[1].split('<nav class="tabbar"')[0];
    assert.match(menu, /org-pick-live[^>]*>安居代管/);
    assert.match(menu, /href="\/api\/env\?set=live&amp;next=%2Fm%2Funits"/);
    assert.match(menu, /href="\/api\/env\?set=sandbox&amp;next=%2Fm%2Funits"/);
    assert.ok(menu.indexOf('org-pick-live') < menu.indexOf('role="separator"'));
    assert.ok(menu.indexOf('role="separator"') < menu.indexOf('org-pick-sandbox'));
    assert.match(menu, new RegExp(`data-testid="org-pick-${sandbox ? "sandbox" : "live"}" aria-current="true"`));
    assert.equal((menu.match(/✓/g) ?? []).length, 1);
    assert.match(menu, /org-pick-sandbox[^>]*>範例公司/);
  }
});

test("SH-SANDBOX/SH-TRIAL / MGT-98-AC1: sandbox wins, return link needs live company, only Today live admin has trial", () => {
  for (const sandbox of [false, true]) for (const hasLiveCompany of [false, true]) for (const role of ["admin", "manager", "accountant", "maintenance"] as const) for (const path of ["/m", "/m/units", "/m/account"]) {
    const html = renderShell({ sandbox, hasLiveCompany, role, path });
    assert.equal(html.includes('data-testid="env-banner"'), sandbox);
    assert.equal(html.includes('data-testid="env-banner-live"'), sandbox && hasLiveCompany);
    assert.equal(html.includes('data-testid="trial-banner"'), !sandbox && path === "/m" && role === "admin");
    if (sandbox) {
      assert.match(html, /範例公司的練習資料，不受方案限制。/);
      if (hasLiveCompany) assert.ok(html.includes(`href="/api/env?set=live&amp;next=${encodeURIComponent(path)}"`));
      const banner = html.split('data-testid="env-banner"')[1].split('</div>')[0];
      assert.doesNotMatch(banner, /<button|dismiss/);
    }
  }
  assert.doesNotMatch(renderShell({ trialBanner: null }), /data-testid="trial-banner"/);
});

test("SH-DESK / OQ-047: Today date has unpadded month/day, every weekday, no year, and Taipei midnight", () => {
  for (let day = 2; day <= 8; day++) {
    const now = new Date(`2026-03-0${day}T00:00:00+08:00`);
    assert.equal(copy.shellTodayTitle(now, "zh-TW"), `今天・3 月 ${day} 日（${"一二三四五六日"[day - 2]}）`);
    assert.equal(copy.shellTodayTitle(now, "en"), `Today · ${["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][day - 2]} ${day} Mar`);
  }
  assert.equal(copy.shellTodayTitle(new Date("2026-03-01T15:59:59Z"), "zh-TW"), "今天・3 月 1 日（日）");
  assert.equal(copy.shellTodayTitle(new Date("2026-03-01T16:00:00Z"), "zh-TW"), "今天・3 月 2 日（一）");
});

test("SH-ME/SH-TRIAL: shared controls and TrialBanner retain byte-identical default markup; v3 keeps dismiss action and thresholds", () => {
  const oldChrome = execFileSync("git", ["show", "7f84af172132870941ae3d36cc9e11688ea20e0a:src/components/chrome.tsx"], { encoding: "utf8" });
  const oldTrial = execFileSync("git", ["show", "7f84af172132870941ae3d36cc9e11688ea20e0a:src/components/b056-trial-banner.tsx"], { encoding: "utf8" });
  for (const locale of ["zh-TW", "en"] as const) {
    const before = compile(oldChrome, chromeMocks(locale, "/m/units"));
    const after = compile(source("src/components/chrome.tsx"), chromeMocks(locale, "/m/units"));
    for (const name of ["LocaleLinks", "SignOutButton", "ResetButton"]) {
      assert.equal(renderToStaticMarkup(React.createElement(after[name] as React.ComponentType)), renderToStaticMarkup(React.createElement(before[name] as React.ComponentType)));
    }
    const dismiss = () => {};
    const mocks = { "@/i18n/b056-trial": { b056TrialCopy }, "@/i18n/lanes/brand-v3": copy, "@/server/b056-trial-actions": { actionDismissTrialBanner: dismiss }, "@/server/b056-trial-rules": { formatTrialDate } };
    const Trial = compile(source("src/components/b056-trial-banner.tsx"), mocks).TrialBanner as React.ComponentType<Record<string, unknown>>;
    const Before = compile(oldTrial, mocks).TrialBanner as typeof Trial;
    for (const [daysLeft, kind] of [[14, "d14"], [3, "d3"], [1, "d1"]] as const) for (const plan of ["standard", "pro"] as const) {
      const props = { locale, next: "/m", banner: { daysLeft, kind, plan, endsAt: new Date("2026-11-28T00:00:00+08:00") } };
      assert.equal(renderToStaticMarkup(<Trial {...props} />), renderToStaticMarkup(<Before {...props} />));
      const html = renderToStaticMarkup(<Trial {...props} shellV3 />);
      assert.ok(html.includes((plan === "pro" ? b056TrialCopy(locale).banner_pro : b056TrialCopy(locale).banner_std)(daysLeft, "2026/11/28")));
      assert.match(html, new RegExp(`name="kind" value="${kind}"`));
      assert.match(html, /name="next" value="\/m"/);
      assert.ok(html.includes(`data-testid="trial-banner-dismiss">${copy.brandV3ShellCopy(locale).close}</button>`));
      const tree = (Trial as (props: Record<string, unknown>) => React.ReactElement<{ children: React.ReactElement<{ children: React.ReactElement<{ action?: unknown }>[] }>[] }> )({ ...props, shellV3: true });
      assert.equal(tree.props.children[1].props.children[1].props.action, dismiss);
    }
  }
});

test("SH-MORE / MGT-47-AC3: More is staff-only, navigation-only, admits custom roles, and is absent when OFF", async () => {
  let on = false, v4 = false; let actor: Session = session; const calls: string[] = [];
  const mocks = {
    "next/navigation": { notFound: () => { throw new Error("404"); } }, "@/components/link": link,
    "@/server/consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); } },
    "@/server/session": { getSession: async () => actor },
    "@/server/brand-v4": { brandV4ForRequest: async () => false, pageBrandV4: async () => v4 }, "@/components/v4/more": { MoreV4 }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => { calls.push("flag"); return on; } },
    "@/server/nav-v3": nav, "@/i18n/lanes/brand-v3": copy, "@/components/v3/shell/icon": { ShellIcon },
    // B-059 (GS-46): read after the brand flag, admin/manager only; OFF here, so the links below are unchanged.
    "@/server/b059-maint-unit-assign": { maintUnitAssignEnabledForOrg: async () => { calls.push("item-flag"); return false; } },
  };
  assert.doesNotMatch(source("src/app/m/more/page.tsx"), /guardEffectiveSession|query\(|tx\(|svc\(/);
  const Page = compile(source("src/app/m/more/page.tsx"), mocks).default as () => Promise<React.ReactNode>;
  await assert.rejects(Page, /404/); assert.deepEqual(calls, ["consent", "flag"]);  // consent first (consent-entrypoints scanner), then the flag
  on = true; const html = renderToStaticMarkup(await Page());
  assert.match(html, /href="\/m\/rent"/); assert.match(html, /href="\/m\/tickets"/); assert.match(html, /href="\/m\/settings"/);
  assert.doesNotMatch(html, /href="\/m\/properties"|href="\/m\/messages"|href="\/m\/account"|我的帳號/);
  for (const role of ["admin", "manager", "accountant", "maintenance"] as const) {
    actor = { ...session, role };
    assert.doesNotMatch(renderToStaticMarkup(await Page()), /href="\/m\/account"|我的帳號/);
    assert.ok(nav.areasFor(actor).find(area => area.id === "settings")?.links.some(item => item.href === "/m/account"));
  }
  // A fully granted custom role reaches 更多 (it is one of its tabs) and sees only its permitted links.
  actor = { ...session, customRole: { orgId: session.orgId, userId: session.userId, sessionId: session.sessionId, nativeRole: "admin",
    keys: ["dash.view", "props.view", "messages.send", "stmt.view", "pay.record", "tickets.update"], audit: false, photos: false } as Session["customRole"] };
  assert.ok(nav.tabsFor(actor).some((tab: { id: string }) => tab.id === "more"));
  const customHtml = renderToStaticMarkup(await Page());
  assert.match(customHtml, /href="\/m\/rent"/); assert.doesNotMatch(customHtml, /href="\/m\/bank"|href="\/m\/settings"/);
  // Brand 4.0 lists the same pages for every role. An area with pages of its own is a heading there, not one more link to its first page.
  const hrefs = (html: string) => [...new Set([...html.matchAll(/href="([^"]+)"/g)].map(match => match[1]))];
  for (const who of [actor, ...(["admin", "manager", "accountant", "maintenance"] as const).map(role => ({ ...session, role }))]) {
    actor = who; v4 = false; const today = renderToStaticMarkup(await Page()); v4 = true; const next = renderToStaticMarkup(await Page());
    assert.deepEqual(hrefs(next), hrefs(today)); assert.match(next, /data-testid="more-v4"/); assert.doesNotMatch(today, /b4-/);
  }
  v4 = false;
  actor = { ...session, kind: "tenant" }; await assert.rejects(Page, /404/);
});

test("PLT-46-AC1: consent actions read the brand flag only when `next` gives no destination", async () => {
  let reads = 0; let actor: Session = session;
  const mocks = {
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: Session) => s },
    "next/navigation": { redirect: (to: string) => { throw new Error(`redirect:${to}`); } },
    "./consent-gate": { passConsentGate: async () => ({ ok: true }), consentNextPath: (await import("./consent-gate")).consentNextPath },
    "./role-home-v3": { roleHomeForSession: async () => { reads++; return "/m/payments"; } },
    "./signup": { readSignupIdentity: async () => ({ user_id: "user" }) },
    "./session": { readSession: async () => actor },
    "./shown-terms": { refuseOtherTerms: async () => null }, "../lib/shown-terms": {},
  };
  const mod = compile(source("src/server/consent-actions.ts"), mocks) as Record<string, (f: FormData) => Promise<void>>;
  const form = (next: string) => { const f = new FormData(); f.set("next", next); f.set("consent", "on"); return f; };
  await assert.rejects(mod.actionAcceptReconsent(form("/m/leases")), /redirect:\/m\/leases/); assert.equal(reads, 0);
  await assert.rejects(mod.actionAcceptReconsent(form("")), /redirect:\/m\/payments/); assert.equal(reads, 1);
  actor = { ...session, kind: "tenant" };
  await assert.rejects(mod.actionAcceptPortalConsent(form("/t/pay")), /redirect:\/t\/pay/); assert.equal(reads, 1);
});

test("MGT-48-AC5 / MGT-49-AC5: session landing changes only for opted-in staff", async () => {
  let on = false; let reads = 0;
  const home = compile(source("src/server/role-home-v3.ts"), {
    "./brand-v3": { brandV3EnabledForOrg: async () => { reads++; return on; } }, "./nav-v3": nav, "./perms": { roleHome },
  }).roleHomeForSession as (s: Session) => Promise<string>;
  for (const role of ["admin", "manager", "accountant", "maintenance"] as const) {
    on = false; assert.equal(await home({ ...session, role }), roleHome("staff", role));
    on = true; assert.equal(await home({ ...session, role }), nav.landingV3({ ...session, role }));
  }
  reads = 0;
  assert.equal(await home({ ...session, kind: "tenant" }), "/t");
  assert.equal(await home({ ...session, kind: "owner" }), "/o"); assert.equal(reads, 0);
});

test("MGT-49-AC5: / keeps hash forwarding and OFF reset target, v3 staff goes to role home", async () => {
  let on = false;
  const mocks = {
    "@/components/auth-hash": { HashOrRedirect: stub }, "@/server/session": { readSession: async () => ({ ...session, role: "accountant" }) },
    "@/server/brand-v4": { brandV4ForRequest: async () => false }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => on }, "@/server/nav-v3": nav,
  };
  const Page = compile(source("src/app/page.tsx"), mocks).default as (p: { searchParams: Promise<{ reset?: string }> }) => Promise<React.ReactElement<{ next: string }>>;
  assert.equal((await Page({ searchParams: Promise.resolve({ reset: "1" }) })).props.next, "/m?demoReset=1");
  on = true;
  assert.equal((await Page({ searchParams: Promise.resolve({ reset: "1" }) })).props.next, "/m/payments?demoReset=1");
});

test("PLT-44-AC15 / PLT-47-AC4 / PLT-50-AC4: shell styles are fully scoped, flat, and use 64em", () => {
  const css = source("public/brand/v3/shell.css");
  const ast = postcss.parse(css);
  ast.walkRules(rule => {
    for (const selector of rule.selectors) assert.ok(selector.startsWith('html[data-brand="v2"][data-brand-v3] '), selector);
  });
  assert.match(css, /@media\(min-width:64em\)/);
  assert.match(css, /safe-area-inset-bottom/);
  assert.match(css, /:focus-visible/);
  assert.doesNotMatch(css, /gradient\(|#[a-f0-9]{3,8}\b/i);
});

test("SH-TRIAL / MGT-98-AC1: the retained /m layout keeps the trial banner across client navigation", () => {
  // Next.js keeps the /m layout (and its props) when the user navigates inside /m, so the layout
  // must pass the banner for an eligible admin regardless of the first path; the shell decides by path.
  const layout = source("src/app/m/layout.tsx");
  const prop = layout.split("trialBanner={")[1].split("}>")[0];
  assert.doesNotMatch(prop, /path/, "trial banner eligibility must not depend on the first path");
  assert.match(prop, /next="\/m"/);
  // Same props, path changes as on client navigation: /m/units → /m → /m/units.
  assert.equal(renderShell({ sandbox: false, hasLiveCompany: true, role: "admin", path: "/m/units" }).includes('data-testid="trial-banner"'), false);
  assert.equal(renderShell({ sandbox: false, hasLiveCompany: true, role: "admin", path: "/m" }).includes('data-testid="trial-banner"'), true);
  assert.equal(renderShell({ sandbox: false, hasLiveCompany: true, role: "admin", path: "/m/units" }).includes('data-testid="trial-banner"'), false);
});

test("SH-NONAME: no display name → context 「公司（角色）」, person-icon avatar without a letter, menu header without a name", () => {
  const html = renderShell({ sandbox: false, hasLiveCompany: true, role: "admin", path: "/m/units", name: "" });
  assert.match(html, /安居代管（管理員）/);
  assert.doesNotMatch(html, /｜（/);
  assert.match(html, /data-testid="avatar-noname"/);
  assert.doesNotMatch(html.split('data-testid="avatar-menu-trigger"')[1].split("</button>")[0], />管</);
  const named = renderShell({ sandbox: false, hasLiveCompany: true, role: "admin", path: "/m/units", name: "陳小明" });
  assert.match(named, /安居代管｜陳小明（管理員）/);
  assert.doesNotMatch(named, /avatar-noname/);
});

test("SH-NONAME: the open avatar menu header shows role and company only", () => {
  const menu = renderShell({ path: "/m", open: "avatar", name: "" }).split('class="shell-menu-heading"')[1].split("</div>")[0];
  assert.doesNotMatch(menu, /<b>/);
  assert.match(menu, /管理員/); assert.match(menu, /安居代管/);
});

test("PLT-44-AC1 / MGT-54: on phones the fixed empty-state primary sits above the v3 tab bar, not over it", () => {
  const css = source("public/brand/v3/shell.css");
  assert.match(css, /\.v3-shell\{ --m-bottom-nav-height:64px; \}/);
  assert.match(css.split("@media(min-width:64em)")[1], /--m-bottom-nav-height:0px/);
  assert.match(source("src/app/globals.css"), /\.es-primary\{position:fixed;bottom:calc\(var\(--m-bottom-nav-height,0px\)/);
  // The shell's own content padding must not shrink the room globals.css leaves for the fixed button + tab bar.
  assert.match(css, /@media\(max-width:600px\) \{\s*html\[data-brand="v2"\]\[data-brand-v3\] \.v3-shell \.shell-content:has\(\.es-primary\)\{ padding-bottom:calc\(120px \+ var\(--m-bottom-nav-height,0px\)/);
});


// Spec-Change: Design 12/21 (b). Require the full desktop label and title in the historical v3 shell.
function withSidebarTitle(baseline: string) {
  return baseline.replace(/(<aside class="sidebar">[^]*?data-testid="org-switch"[^>]*>)([^<]+)/,
    '$1<span class="shell-org-label" title="$2">$2</span>');
}
test("PLT-44 / SH-PHONE/SH-DESK/SH-ME: preserve manager HTML except the mounted-shell marker and titled sidebar label", () => {
  for (const locale of ["zh-TW", "en"] as const) for (const open of [null, "avatar", "org"] as const) for (const path of ["/m", "/m/payments"]) for (const sandbox of [false, true]) {
    const props = { locale, open, path, sandbox, name: open === "avatar" ? "" : "陳小明" };
    const html = renderShell(props);
    assert.equal((html.match(/ data-v3-shell=""/g) ?? []).length, 1);
    assert.equal(html.replace(' data-v3-shell=""', ''), withSidebarTitle(renderShell({ ...props, baseline: true })));
  }
});


test("SH-ME: both locales use the surname initial; all other manager bytes stay identical", () => {
  for (const locale of ["en", "zh-TW"] as const) for (const [name, initial] of [["Jane Smith", "S"], ["  alex   chen  ", "C"], ["林小姐", "林"], ["𠮷田 太郎", "𠮷"], ["Alex", "A"]]) {
    const props = { locale, name };
    const html = renderShell(props);
    assert.equal((html.match(new RegExp(`party-name" aria-hidden="true">${initial}</span>`, "gu")) ?? []).length, 2);
    const before = withSidebarTitle(renderShell({ ...props, baseline: true }));
    // The historical manager only truncated English names. Normalize that exact glyph delta.
    const oldInitial = locale === "en" ? Array.from(name.trim())[0].toUpperCase() : initial;
    assert.equal(html.replace(' data-v3-shell=""', ''), before.replaceAll(`party-name" aria-hidden="true">${oldInitial}</span>`, `party-name" aria-hidden="true">${initial}</span>`));
  }
});

test("root controls are hidden only by scoped mounted-shell CSS, never by pathname", () => {
  const css = postcss.parse(source("public/brand/v3/shell.css"));
  const selectors: string[] = [];
  css.walkRules(rule => {
    if (!/header\.top|\.env-banner/.test(rule.selector)) return;
    selectors.push(...rule.selectors);
    assert.deepEqual(rule.nodes.map(node => node.type === "decl" ? [node.prop, node.value] : node.type), [["display", "none"]]);
  });
  assert.deepEqual(selectors, [
    'html[data-brand="v2"][data-brand-v3] body:has([data-v3-shell]) > header.top',
    'html[data-brand="v2"][data-brand-v3] body:has([data-v3-shell]) > .env-banner',
  ]);
  assert.doesNotMatch(source("src/app/layout.tsx"), /x-pathname|managerShell|ownerShell|portalShell/);
  assert.match(renderShell(), /<div data-v3-shell="" class="v3-shell"/);
});

test("MGT-139: search-enabled manager and accountant shells render a single authorized global input", () => {
  for (const [phone, role, placeholder] of [[true, "admin", "搜尋租客、單位、電話"], [false, "accountant", "搜尋姓名、單位"]] as const) {
    const actor = { ...session, role };
    assert.equal(nav.areasFor(actor).find(area => area.id === "properties")?.search?.phone, phone);
    const html = renderShell({ role, realSearch: true, areas: nav.areasFor(actor), tabs: nav.tabsFor(actor) });
    assert.equal((html.match(/data-testid="global-search-input"/g) ?? []).length, 1);
    assert.match(html, new RegExp(`placeholder="${placeholder}"`));
    assert.match(html, /data-testid="global-search-open" aria-expanded="false"/);
    assert.match(html, /<div class="shell-search-origin"><h1>content<\/h1><\/div>/);
    assert.doesNotMatch(html, /data-testid="global-search-results"/);
  }
  assert.doesNotMatch(renderShell(), /global-search-input|shell-search-origin/);
});
