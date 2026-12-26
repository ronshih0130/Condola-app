import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import ts from "typescript";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { staffInviteHeaders, type InviteScreen } from "../lib/staff-invite";
import { StaffInvitePanel } from "../components/staff-invite/panel";
import { staffInvitePath, type StaffInviteData } from "./b040-staff-ui";
import { staffCanManage } from "./unit-line-invite";
import { can } from "./perms";
import { staffInviteMutationAllowed } from "./b040-staff-ui-http";
import { FlowError } from "./errors";
import { makeT } from "../i18n";
import { staffInviteCopy } from "../i18n/staff-invite";
import { unitInviteGuidance } from "../i18n/lanes/unit-invite-guidance";
import { inviteQrMatrix } from "../lib/staff-invite-qr";
import type { Session } from "./types";
import { Mgt175List, Mgt175ListLoading } from "../components/v3/m/lists/list";
import type { ListData, ListKind } from "./mgt175-lists";

const unitId = "10000000-1111-4000-8000-000000000001";
const roomId = "10000000-1111-4000-8000-000000000002";
const bindingId = "20000000-1111-4000-8000-000000000001";
const leaseId = "30000000-1111-4000-8000-000000000001";
const token = "A".repeat(43);
const fixture: StaffInviteData = {
  unitId, firm: "Example Firm", place: "Example property 3F", locale: "zh-TW",
  invite: null, currentLeaseId: leaseId,
  bindings: [{ id: bindingId, name: "Test Tenant", displayName: "Test LINE", method: "line", joinedAt: "2030-11-10T09:12:00.000Z", pending: true }],
  leases: [{ id: leaseId, label: "Example lease" }],
};
const html = (screen: InviteScreen, data = fixture) => renderToStaticMarkup(React.createElement(StaffInvitePanel, { data, screen, origin: "https://staging.condola.app", opts: { bindingId, leaseId } }));

// Execute the actual TS module/page with only request/data adapters replaced.
// This keeps role × flag visibility tests free of database access.
function compiled(file: string, deps: Record<string, unknown>): Record<string, unknown> {
  const source = readFileSync(file, "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
  const exports = {};
  const require = createRequire(resolve(file));
  new Function("require", "exports", code)((name: string) => name in deps ? deps[name] : require(name), exports);
  return exports;
}

test("MGT-51 / R-X-perm / FLAG-OFF: actual U0 rendering follows role × flag and never receives a token", async () => {
  for (const role of ["admin", "manager", "maintenance", "accountant", null] as const) for (const flag of [false, true]) {
    const session = { kind: role ? "staff" : "tenant", role, locale: "en", orgId: "fixture" } as Session;
    const service = compiled("src/server/b040-staff-ui.ts", {
      "./b017-custom-role-governance": { guardEffectiveSession: async (s: Session) => s },
      "./unit-line-invite": { staffCanManage, unitLineInviteOn: async () => flag },
      "./perms": { can },
    });
    const page = compiled("src/app/m/units/page.tsx", {
      "@/server/brand-v3": { brandV3EnabledForOrg:async()=>false }, "@/server/brand-v4": { pageBrandV4: async () => assert.fail("Brand 3.0 off reads no 4.0 switch") },
      "@/components/v4/units-list": {}, "@/server/onboarding-progress": {},
      "@/server/mgt175-lists": { readMgt175List:async()=>assert.fail("legacy route read") },
      "@/components/v3/m/lists/list": {Mgt175List:()=>assert.fail("legacy route render")},
      "@/server/b040-staff-ui": { ...service, staffInviteEntries: async () => [{ rowId: unitId, unitId, bound: 1, expiresAt: null }, { rowId: roomId, unitId, bound: 1, expiresAt: null }], staffRoomInviteEntries: async () => [{ rowId: roomId, roomId, unitId, bound: 1, expiresAt: null }] },
      "@/i18n/staff-invite": { staffInviteCopy }, "@/i18n": { makeT },
      "@/server/consent-gate": { requireCurrentConsent: async () => null },
      "@/server/session": { getSession: async () => session },
      "@/server/queries": { searchSpaces: async () => ({ rows: [{ id: unitId, kind: "whole_unit", property_id: unitId, property_name: "Example", floor: "3F" }, { id: roomId, kind: "room", property_id: unitId, property_name: "Example", floor: "3F", room_label: "A" }], page: 1, total: 2, from: 1, to: 2 }) },
      "@/server/sandbox-data": { displaySampleName: (s: string) => s },
      "@/server/perms": { can }, "@/server/format": { moneyLabel: () => "" },
      "@/i18n/record-archive": { archiveCopy: () => ({ entry: "Archive" }) },
      "@/components/list-search": { ListPager: () => null, ListSearch: () => null, listSummary: () => "" },
      "@/components/ui": { PageHeader: () => null },
      "@/components/link": { __esModule: true, default: ({ children, ...props }: Record<string, unknown>) => React.createElement("a", props, children as React.ReactNode) },
    });
    const render = page.default as (props: { searchParams: Promise<object> }) => Promise<React.ReactNode>;
    const rendered = renderToStaticMarkup(await render({ searchParams: Promise.resolve({}) }));
    const allowed = flag && (role === "admin" || role === "manager");
    assert.equal(rendered.includes('data-testid="staff-invite-entry"'), allowed, `${role}/${flag}`);
    assert.equal(rendered.includes(staffInvitePath(unitId)), allowed);
    assert.equal(rendered.includes(`/m/rooms/${roomId}/invite`), allowed);
    assert.doesNotMatch(rendered, /Joined \d+\/4|已加入 \d+／4/);
    assert.ok(!rendered.includes(token));
    assert.doesNotMatch(rendered, /\/join\/|data-qr|複製連結|列印邀請卡/);
  }
});

test("MGT-175 AC6: /m/units brand_v3 ON reads and renders the units list only", async () => {
  const session = { kind: "staff", role: "manager", locale: "zh-TW", orgId: "fixture" } as Session;
  const seen: string[] = [];
  const data: ListData = {
    state: "ready", accountant: false, phone: false, money: false, manage: false,
    clickable: true, month: "2026-12", canConfirm: false,
    rows: [{ id: roomId, name: "Synthetic MGT175 room", turn: "mine", status: "room", roomKind: "room",
      room: { id: roomId, label: "Synthetic MGT175 room", place: "Synthetic property", leaseId: null, leaseStatus: null } }],
  };
  const page = compiled("src/app/m/units/page.tsx", {
    "@/server/brand-v3": { brandV3EnabledForOrg: async (org: string) => { assert.equal(org, session.orgId); seen.push("flag"); return true; } },
    "@/server/mgt175-lists": { readMgt175List: async (s: Session, kind: ListKind) => {
      assert.equal(s, session); seen.push(kind); return data;
    } },
    "@/server/brand-v4": { pageBrandV4: async () => false }, "@/components/v4/units-list": {}, "@/server/onboarding-progress": {},
    "@/components/v3/m/lists/list": { Mgt175List, Mgt175ListLoading },
    "@/components/management-empty-state": { ManagementEmptyState: () => null },
    "@/server/consent-gate": { requireCurrentConsent: async () => { seen.push("consent"); } },
    "@/server/session": { getSession: async () => session },
    "@/server/queries": { searchSpaces: async () => assert.fail("flag ON legacy read") },
    "@/server/b040-staff-ui": { staffInviteVisible: async () => assert.fail("flag ON legacy invite read") },
    "@/server/perms": { can },
  });
  const render = page.default as (props: { searchParams: Promise<object> }) => Promise<React.ReactElement>;
  const element = await render({ searchParams: Promise.resolve({ q: "Synthetic", tab: "mine" }) });
  const children = (element.props as { children: React.ReactElement[] }).children;
  assert.ok(children.some(c => c.type === "link" && (c.props as { href?: string }).href === "/brand/v3/mgt175.css"));
  const suspense = children.find(c => c.type === React.Suspense);
  assert.ok(suspense);
  // Like B057 S4, resolve the async Server Component within Suspense before static render.
  const inner = (suspense.props as { children: React.ReactElement }).children;
  const body = await (inner.type as (p: unknown) => Promise<React.ReactElement>)(inner.props);
  const globals = globalThis as typeof globalThis & { React?: typeof React };
  const previousReact = globals.React;
  let html: string;
  try {
    globals.React = React;
    html = renderToStaticMarkup(body);
  } finally {
    if (previousReact === undefined) Reflect.deleteProperty(globals, "React"); else globals.React = previousReact;
  }
  assert.deepEqual(seen, ["consent", "flag", "units"]);
  assert.match(html, /data-testid="v3-unit-list"/);
  assert.match(html, /Synthetic MGT175 room/);
  assert.ok(html.includes(`/m/units/room/${roomId}`));
  assert.match(html, /name="tab" value="mine"/);
  assert.doesNotMatch(html, /data-testid="space-list"/);
});

test("MGT-51 / B-017: denied custom invite permission hides U0 instead of breaking the units page", async () => {
  const loaded = compiled("src/server/b040-staff-ui.ts", {
    "./b017-custom-role-governance": { guardEffectiveSession: async () => { throw new FlowError("errors.forbidden"); } },
    "./errors": { FlowError }, "./unit-line-invite": { staffCanManage },
  });
  const visible = loaded.staffInviteVisible as (s: Session) => Promise<boolean>;
  assert.equal(await visible({ kind: "staff", role: "manager" } as Session), false);
});

test("MGT-39 / MGT-51: M4 lease guidance without unit-link count replace unavailable cards", () => {
  const panel = html("panel");
  assert.doesNotMatch(panel, /data-status|已加入 \d+／4/);
  assert.ok(panel.includes(unitInviteGuidance["zh-TW"].pointer));
  assert.match(panel, new RegExp(`href="/m/leases/${leaseId}"`));
  assert.doesNotMatch(panel, /有效到|line:\/\/msg|\/join\/|<svg|複製連結|列印邀請卡/);
  const empty = html("panel", { ...fixture, currentLeaseId: null });
  assert.ok(empty.includes(unitInviteGuidance["zh-TW"].noLease));
  assert.match(empty, /href="\/m\/leases\/new"[^>]*>建立租約/);
  assert.doesNotMatch(empty, /<svg|產生邀請/);
});

test("MGT-52: old QR view shows pointer without count, even at 4/4, without a scannable QR", () => {
  const full = { ...fixture, bindings: Array.from({ length: 4 }, (_, i) => ({ ...fixture.bindings[0], id: String(i) })) };
  assert.doesNotMatch(html("qr", full), /已加入 \d+／4|data-status/);
  assert.ok(html("qr", full).includes(makeT("zh-TW")("es_DASH_C_leases")));
  assert.doesNotMatch(html("qr", full), /<svg|data-qr|有效到/);
  assert.doesNotMatch(html("qr"), /<svg|data-qr|返回邀請面板/);
});

test("MGT-39 / R-a4 / R-a6: all token surfaces have no-referrer, self-only scripts, and no href query contains the token", () => {
  assert.equal(staffInviteHeaders["Referrer-Policy"], "no-referrer");
  assert.equal(staffInviteHeaders["Cache-Control"], "no-store");
  assert.match(staffInviteHeaders["Content-Security-Policy"], /script-src 'self'/);
  for (const screen of ["panel", "qr", "print", "rotate", "tenants", "remove", "lease"] as const) {
    const doc = html(screen);
    assert.match(doc, /name="referrer" content="no-referrer"/);
    for (const [, href] of doc.matchAll(/href="([^"]+)"/g)) {
      const url = new URL(href.replaceAll("&amp;", "&"), "https://staging.condola.app");
      assert.ok(!decodeURIComponent(url.search).includes(token));
    }
    assert.deepEqual([...doc.matchAll(/<script[^>]*src="([^"]+)"/g)].map(m => m[1]), []);
  }
});

test("MGT-42 / R-b1 / R-b6: M7 never pre-ticks even matching names or previously linked tenants", () => {
  const data = { ...fixture, bindings: [...fixture.bindings, { ...fixture.bindings[0], id: "other", pending: false }] };
  const doc = html("lease", data);
  assert.equal(doc.match(/type="checkbox"/g)?.length, 1);
  assert.doesNotMatch(doc, /\bchecked(?:=|\s|>)/);
  assert.match(doc, /不會自動對上租約當事人/);
  assert.match(doc, /先略過，稍後再選/);
  assert.match(doc, /name="bindingIds"/);
});

test("MGT-39 / MGT-41: print steps, escaping of names, and joined times use approved bilingual copy", () => {
  const unsafe = { ...fixture, firm: '<script>alert("x")</script>', bindings: [{ ...fixture.bindings[0], name: '<img src=x onerror="x">' }] };
  assert.match(html("print", { ...unsafe, place: unsafe.firm }), /&lt;script&gt;/);
  assert.doesNotMatch(html("tenants", unsafe), /<img/);
  assert.doesNotMatch(html("print"), /<li>|<svg|列印邀請卡/);
  assert.match(html("tenants"), /LINE 名稱：Test LINE/);
  assert.match(html("tenants", { ...fixture, bindings: [] }), /還沒有租客加入/);
  for (const screen of ["panel", "qr", "print", "rotate", "tenants", "remove", "lease"] as const) {
    assert.doesNotMatch(html(screen, { ...fixture, locale: "en" }), /[\u3400-\u9fff]/);
  }
});

test("MGT-39: local QR vector independently decoded by macOS CoreImage; capacity fails closed", () => {
  const matrix = inviteQrMatrix(`https://staging.condola.app/join/${token}`);
  assert.equal(matrix.length, 41);
  assert.equal(createHash("sha256").update(JSON.stringify(matrix)).digest("hex"), "db9f48539fee38f31d7622565e39bc321b3010b897ccaead987c1edba9229984");
  assert.throws(() => inviteQrMatrix("x".repeat(135)), /capacity/);
});


test("MGT-39 / R-a4: no-referrer native forms need same-origin document Fetch Metadata; cross-site and forged Host fail closed", () => {
  const url = "https://staging.condola.app/m/units/fixture/invite";
  const base = { origin: "null", host: "staging.condola.app", "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
  const request = (headers: Record<string, string>) => new Request(url, { method: "POST", headers });
  assert.equal(staffInviteMutationAllowed(request(base)), true);
  assert.equal(staffInviteMutationAllowed(request({ origin: "https://staging.condola.app", host: base.host })), true);
  for (const change of [{ "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" }, { "sec-fetch-mode": "cors" }, { "sec-fetch-dest": "iframe" }, { origin: "https://untrusted.invalid" }, { host: "untrusted.invalid" }]) {
    assert.equal(staffInviteMutationAllowed(request({ ...base, ...change })), false);
  }
  assert.equal(staffInviteMutationAllowed(request({ origin: "null", host: base.host })), false);
  assert.equal(staffInviteMutationAllowed(request({ host: base.host })), false);
});

// Opening/issuance regression coverage now lives in bug1-dead-join.test.tsx.

test("React page uses the guarded loader and generic loader error inside the manager layout", async () => {
  const session = { kind: "staff", role: "admin", locale: "zh-TW" } as Session;
  let consent = false;
  const deps = {
    "@/components/staff-invite/panel": { StaffInvitePanel }, "@/components/staff-invite/panel.css": {},
    "@/i18n/staff-invite": { staffInviteCopy }, "@/server/errors": { FlowError },
    "@/server/session": { getSession: async () => session },
    "@/server/consent-gate": { requireCurrentConsent: async () => { consent = true; } },
    "next/navigation": { notFound: () => { throw new Error("not-found"); } },
    "next/headers": { headers: async () => new Headers({ host: "localhost" }) },
    "@/server/portal-invite": { portalInviteOrigin: () => "http://localhost" },
  };
  for (const fail of [false, true]) {
    consent = false;
    const page = compiled("src/app/m/units/[unitId]/invite/[[...view]]/page.tsx", {
      ...deps, "@/server/b040-staff-ui": { staffInvitePage: async () => { assert.ok(consent); if (fail) throw new Error("private failure"); return { data: fixture, screen: "panel" }; } },
    });
    const render = page.default as (p: { params: Promise<object> }) => Promise<React.ReactNode>;
    const result = renderToStaticMarkup(await render({ params: Promise.resolve({ unitId }) }));
    assert.match(result, /name="referrer" content="no-referrer"/);
    assert.equal(result.includes("private failure"), false);
    assert.match(result, fail ? /role="alert"/ : /data-screen="panel"/);
  }
  const config = compiled("next.config.ts", {}).default as { headers: () => Promise<{ source: string; headers: { key: string; value: string }[] }[]> };
  const rule = (await config.headers()).find(r => r.source === "/m/units/:unitId/invite/:path*");
  assert.equal(rule?.headers.find(h => h.key === "Referrer-Policy")?.value, "no-referrer");
});

test("M6/M7 preserve the server-formatted joined time across browser locale/ICU differences", () => {
  const data = { ...fixture, bindings: [{ ...fixture.bindings[0], joinedAtLabel: "11/10\u200909:12" }] };
  for (const screen of ["tenants", "lease"] as const) {
    assert.ok(html(screen, data).includes("11/10\u200909:12"));
    assert.ok(!html(screen, data).includes(data.bindings[0].joinedAt));
  }
});
