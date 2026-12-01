import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import ts from "typescript";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { Illustration } from "./v3/illustrations";
import { emptyPageAction } from "@/lib/empty-cta";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { LocaleProvider } from "./locale";
import { DashboardContent } from "./dashboard-content";
import { EmptyState } from "./empty-state";
import { OnboardingProgress } from "./onboarding-progress";
import { can, PERMS, ROLE_KEYS } from "@/server/perms";
import { setupChecklist } from "@/server/onboarding-progress-rules";
import { resolveEmptyCta, type EmptyPage } from "@/lib/empty-cta";
import type { SetupProgress } from "@/server/onboarding-progress";
import type { Session } from "@/server/types";

// Existing JSX modules use the Next compiler's automatic runtime in production.
Object.assign(globalThis, { React });
const session = { kind: "staff", role: "admin", locale: "zh-TW", environment: "live", name: "Test", calendar: "gregorian" } as Session;
const emptyData = { properties: [{ id: "property", name: "Property without units", received: "0", billed: "0" }],
  received: 0, outstanding: 0, owingCount: 0, pending: 0, tickets: 0, occupied: 0, rooms: 0, owing: [], expiring: [] };
function progress(step: 0 | 1 | 2 | 3 | 4, flag = false): SetupProgress {
  const done = [step > 0, step > 1, step > 2, step > 3] as const;
  return { step, checklistOn: flag, hasUnits: step >= 2, inviteMode: "lease", inviteHref: "/m/leases/one", unmappedEntryOk: true, customAuthority: false,
    tenantJoined: step === 4, permissions: PERMS.map(([key]) => key), checklist: flag ? setupChecklist(done, step === 4 ? "2026-11-13T12:00:00Z" : null, () => true) : null };
}
const render = (node: React.ReactNode) => renderToStaticMarkup(<LocaleProvider locale="zh-TW">{node}</LocaleProvider>);
function dashboard(setup: SetupProgress, actor = session) {
  const cta = resolveEmptyCta({ page: "DASH", setup, can: key => can(actor, key) });
  return render(<DashboardContent session={actor} setup={setup} cta={cta} data={emptyData} query={{}} v2={false} />);
}
function primaryCount(html: string) { return [...html.matchAll(/class="btn pri"/g)].length; }

test("MGT-54-AC1 MGT-55-AC1/AC6: actual dashboard body with properties but no units has no KPIs or empty cards", () => {
  for (const flag of [true, false]) for (const mode of ["m4", "lease", "no_lease"] as const) {
    const html = dashboard({ ...progress(1, flag), inviteMode: mode });
    assert.match(html, /先建立第一個單位/); assert.match(html, /href="\/m\/import"/);
    assert.match(html, /手動新增/); assert.match(html, /先看看範例公司/);
    assert.doesNotMatch(html, /class="card kpi"|empty-DASH_pay|empty-DASH_lease|NT\$0|目前沒有資料。/);
    assert.equal(primaryCount(html), 1);
  }
});
test("MGT-54-AC3 MGT-56-AC8: flag OFF dashboard/messages/leases/tickets/notifications contain no checklist wording", () => {
  for (const role of ROLE_KEYS) for (const step of [0, 1, 2, 3, 4] as const) {
    const actor = { ...session, role }, setup = progress(step);
    for (const page of ["MSG", "LEASE", "TIX", "NOTI"] as const satisfies readonly EmptyPage[]) {
      const html = render(<EmptyState id={page} locale="zh-TW" cta={resolveEmptyCta({ page, setup, can: key => can(actor, key) })} />);
      assert.doesNotMatch(html, /設定清單|[0-4]／[34]|下一步|live-onboarding/);
      assert.ok(primaryCount(html) <= 1);
    }
    const html = dashboard(setup, actor);
    assert.doesNotMatch(html, /設定清單|[0-4]／[34]|下一步|live-onboarding|NT\$0/);
    if (step >= 2) assert.equal(primaryCount(html), 0);
  }
});
test("MGT-55-AC3 MGT-56-AC7: denied dashboard leaves sample link and hint without a mobile primary", () => {
  const html = dashboard(progress(0), { ...session, role: "accountant" });
  assert.match(html, /請管理者完成設定。/); assert.match(html, /先看看範例公司/);
  assert.doesNotMatch(html, /手動新增|es-primary|匯入物件/); assert.equal(primaryCount(html), 0);
});
test("MGT-54-AC2/AC5: collapsed checklist is an expandable, read-only details element; manager n／3", () => {
  const setup = progress(4, true);
  setup.step = 3; setup.tenantJoined = false;
  const html = render(<OnboardingProgress progress={setup} locale="zh-TW" cta={{ primary: null, links: [], showAdminHint: false }} />);
  assert.match(html, /<details/); assert.doesNotMatch(html, /<details[^>]* open|<form|class="btn pri"/);
  assert.match(html, /設定完成/); assert.match(html, /查看/);
  const manager = progress(1, true);
  manager.checklist = setupChecklist([true, false, false, false], null, key => can("manager", key));
  const managerHtml = render(<OnboardingProgress progress={manager} locale="zh-TW" cta={{ primary: null, links: [], showAdminHint: false }} />);
  assert.match(managerHtml, /0／3/); assert.doesNotMatch(managerHtml, /填公司資料/);
});
test("MGT-56-AC5/AC11: decorative approved SVG sizes and both approved copy replacements", () => {
  const html = dashboard(progress(2));
  // Spec-Change: hub tone-formal-r16.md § 第 16b 輪 (Ron 2026-11-30 「A 全部照建議改 (Recommended)」): es_DASH_pay_reason.
  assert.match(html, /租約生效後即會開始記錄。/);
  assert.match(html, /width="56" height="56"[^>]*aria-hidden="true"/);
  const lease = render(<EmptyState id="LEASE" locale="zh-TW" />);
  assert.match(lease, /建租約時租客可以先略過，送簽前再加入並確認。/);
  assert.match(lease, /width="96" height="96"[^>]*aria-hidden="true"/);
});

// B-125: tone-formal-r16.md § 訊息 M6–M9; MGT-55 empty messages, joined and unjoined.
// Exercise the shared renderer with the real effective-v3 helper and synthetic flag lookups.
const requireHere = createRequire(import.meta.url);
function compileEmptyState(mocks: Record<string, unknown>) {
  const source = readFileSync("src/components/management-empty-state.tsx", "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name in mocks) return mocks[name];
    if (name === "react/jsx-runtime") return requireHere(name);
    if (name === "@/i18n/lanes/brand-v3-messages") return requireHere("../i18n/lanes/brand-v3-messages");
    throw new Error(`Unmocked dependency: ${name}`);
  }, exports);
  return exports.ManagementEmptyState as (props: { session: Session; page: "MSG"; progress: SetupProgress }) => Promise<React.ReactElement>;
}
test("B-125 M6–M9: messages select approved v3 copy only for effective brand_v3; v2 stays identical", async () => {
  for (const tenantJoined of [false, true]) for (const locale of ["zh-TW", "en"] as const) {
    const setup = { ...progress(tenantJoined ? 4 : 3), tenantJoined };
    const actor = { ...session, orgId: "synthetic-org", locale };
    const cta = resolveEmptyCta({ page: "MSG", setup, can: key => setup.permissions.includes(key), pageAction: emptyPageAction("MSG") });
    const legacy = render(<EmptyState id={tenantJoined ? "MSG_joined" : "MSG"} locale={locale} cta={cta} />);
    for (const [v2, v3, failure] of [[true, true, false], [true, false, false], [false, true, false], [true, true, true]]) {
      const effective = v2 && v3 && !failure;
      const Management = compileEmptyState({
        "@/server/brand-v3": { brandV3EnabledForOrg: (org: string) => {
          assert.equal(org, actor.orgId);
          return brandV3EnabledForOrg(org, {}, async () => { if (failure) throw new Error("synthetic read failure"); return v3; }, async () => v2);
        } },
        "./v3/illustrations": { Illustration },
        "@/lib/empty-cta": { emptyPageAction, resolveEmptyCta },
        "@/server/onboarding-progress": { readSetupStep: () => { throw new Error("supplied progress must be used"); } },
        "./empty-state": { EmptyState },
      });
      const html = render(await Management({ session: actor, page: "MSG", progress: setup }));
      if (!effective) assert.equal(html, legacy, "v2 markup remains byte-identical");
      const expected = locale === "en"
        ? tenantJoined ? ["No messages yet", "Messages from tenants will appear here."] : ["Chat once tenants join", "No tenants have joined yet, so there are no messages. Share an invitation with your tenants."]
        : effective
          ? tenantJoined ? ["尚無訊息", "租客傳來的訊息將顯示於此。"] : ["租客加入後即可對話", "尚無租客加入，因此尚無訊息。請先將邀請傳給租客。"]
          // Spec-Change: hub tone-formal-r16.md (Ron 2026-11-23 「A擴大」/「A」): r16 replaces these strings on built pages too,
          // so the v2 catalog now carries the same r16 wording (M6–M9) as the v3 lane.
          : tenantJoined ? ["尚無訊息", "租客傳來的訊息將顯示於此。"] : ["租客加入後即可對話", "尚無租客加入，因此尚無訊息。請先將邀請傳給租客。"];
      for (const text of expected) assert.ok(html.includes(text), text);
      assert.equal(primaryCount(html), primaryCount(legacy), "copy selection preserves the existing CTA");
    }
  }
});
