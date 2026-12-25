import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import ts from "typescript";
import * as i18n from "../i18n";
import * as paymentCopy from "../i18n/lanes/brand-v3-owner-payment";
import * as mgt226 from "../i18n/lanes/brand-v3-mgt226";
import * as copy from "../i18n/lanes/brand-v3";
import * as repairCopy from "../i18n/repair-approval";
import * as rules from "./repair-approval-rules";
import * as wire from "../app/o/approvals/decision-request";
import { Illustration } from "../components/v3/illustrations";
import { WaitMark } from "../components/v3/wait-mark";
import * as partyRelay from "../components/v3/party-relay";
import * as ticketRelayLane from "../i18n/lanes/brand-v3-ticket-relay";
import * as partyRelayLane from "../i18n/lanes/brand-v3-party-relay";
import type { EstimateRow, OwnerHomeState } from "../components/v3/owner/home";
import * as overviewFlag from "./b062-owner-overview";
import * as renewalUI from "../components/v3/o/renewal/renewal";
import { maskOwnerRenewalTenants, type OwnerRenewalHome } from "./b094-owner-renewal";

const requireHere = createRequire(import.meta.url);
const source = (path: string) => readFileSync(path, "utf8");
function compile(text: string, mocks: Record<string, unknown>) {
  const code = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", code)((name: string) => {
    if (name === "next/link") name = "@/components/link"; // Historical source uses the original module.
    if (name in mocks) return mocks[name];
    if (["react", "react/jsx-runtime", "node:crypto"].includes(name)) return requireHere(name);
    throw new Error(`Unmocked dependency: ${name}`);
  }, exports);
  return exports;
}
const row: EstimateRow = { ticketId: "11111111-1111-4111-8111-111111111111", versionId: "22222222-2222-4222-8222-222222222222", requestId: "33333333-3333-4333-8333-333333333333", version: "2", property: "松山公寓", item: "水龍頭", amount: "NT$5,200", vendor: "水務廠商", scope: "更換進水零件", managementExplanation: "請依這個範圍施工", emergency: null };
const emergency = compile(source("src/app/o/approvals/emergency.tsx"), { "@/server/repair-approval-rules": rules });
const uiMocks = { "../../../i18n/lanes/brand-v3-owner-payment": paymentCopy, "../../../i18n/lanes/brand-v3-mgt226": mgt226, "./payment": {}, "../completion-check": {}, "../../../i18n": i18n, "../../../i18n/lanes/brand-v3": copy, "../../../i18n/repair-approval": repairCopy,
  "../../../server/repair-approval-rules": rules, "../../../app/o/approvals/decision-request": wire,
  "../../../app/o/approvals/emergency": emergency, "../illustrations": { Illustration }, "../wait-mark": { WaitMark },
  "../party-relay": partyRelay, "../../../i18n/lanes/brand-v3-ticket-relay": ticketRelayLane,
  "../../../i18n/lanes/brand-v3-party-relay": partyRelayLane,
  "../o/renewal/renewal": renewalUI,
  "next/navigation": { useRouter: () => ({ refresh() {}, replace() {} }) },
  "@/components/link": { __esModule: true, default: ({ children, ...props }: React.PropsWithChildren<{ href: string }>) => <a {...props}>{children}</a> } };
const ui = compile(source("src/components/v3/owner/home.tsx"), uiMocks);
const Home = ui.OwnerHomeV3 as React.ComponentType<{ name: string; locale: i18n.Locale; state: OwnerHomeState; estimate?: string; summary?: React.ReactNode; signing?: React.ReactNode; overviewHref?: string }>;
const Panel = ui.EstimatePanel as React.ComponentType<{ row: EstimateRow; locale: i18n.Locale; onClose: () => void; firm?: string | null }>;

test("O-HOME / O-ROW / OWN-26-AC1…4: uncapped rows, NONAME, no summary or other task types", () => {
  const rows = Array.from({ length: 57 }, (_, n) => ({ ...row, versionId: String(n) }));
  for (const name of ["林小姐", "", "  "]) {
    const html = renderToStaticMarkup(<Home name={name} locale="zh-TW" state={{ status: "ready", rows }} />);
    assert.match(html, /有 57 件事項待你處理。/);
    assert.equal(html.includes("林小姐，有"), Boolean(name.trim()));
    assert.equal((html.match(/data-testid="owner-estimate-row"/g) ?? []).length, 57);
    assert.match(html, /松山公寓水龍頭/); assert.match(html, /估價 NT\$5,200/); assert.match(html, /待核准/);
    assert.doesNotMatch(html, /owner-primary|總覽|空租|續約|退租|確認已收到/);
  }
});
test("OWN-37-AC1 / WALK-1222 E5: while a signing waits, 首頁 never says nothing waits", () => {
  const signing = <section data-testid="signer-v3-task" />;
  const only = renderToStaticMarkup(<Home name="林小姐" locale="zh-TW" state={{ status: "ready", rows: [] }} signing={signing} />);
  assert.match(only, /<h1[^>]*>首頁<\/h1>/); assert.match(only, /signer-v3-task/);
  // Spec-Change: MGT-203-AC5 (2026-12-22): the signing is the first line of the tasks card, which never says that nothing waits.
  assert.doesNotMatch(only, /目前沒有待你處理|owner-empty/); assert.match(only, /owner-task-card[\s\S]*signer-v3-task/);
  const both = renderToStaticMarkup(<Home name="林小姐" locale="zh-TW" state={{ status: "ready", rows: [row] }} signing={signing} />);
  assert.match(both, /有 1 件事項待你處理。/); assert.match(both, /owner-task-card/);
  assert.match(renderToStaticMarkup(<Home name="林小姐" locale="zh-TW" state={{ status: "error" }} signing={signing} />), /目前無法載入，請再試一次。/);
});
test("FE-OWNEMPTY / O-EMPTY / O-STATES / OWN-26-AC6…8 / P52: zero lead sentence, errors never masquerade as zero", () => {
  const empty = renderToStaticMarkup(<Home name="林小姐" locale="zh-TW" state={{ status: "ready", rows: [] }} />);
  assert.match(empty, /<h1[^>]*>林小姐，目前沒有待你處理的事項。<\/h1>/); assert.doesNotMatch(empty, /首頁/);
  assert.match(empty, /data-v3-illustration="20"/); assert.match(empty, /data-testid="owner-empty"/);
  assert.match(empty, /<header class="v3-lead"><h1[^>]*>/);
  // Spec-Change: OWN-26 O-EMPTY, WALK-1222 E5 (2026-12-22): the heading says it once; the card no longer repeats it.
  assert.equal(empty.match(/目前沒有待你處理的事項/g)?.length, 1);
  assert.doesNotMatch(empty, /<h3/);
  assert.doesNotMatch(empty, /0 件|看總覽|owner-primary|owner-summary/);
  for (const name of ["", "  "]) { // OV-SH-NONAME: the headline drops the name part.
    const noName = renderToStaticMarkup(<Home name={name} locale="zh-TW" state={{ status: "ready", rows: [] }} />);
    assert.match(noName, /<h1[^>]*>目前沒有待你處理的事項。<\/h1>/); assert.doesNotMatch(noName, /，目前沒有|首頁/);
  }
  const en = renderToStaticMarkup(<Home name="Lin" locale="en" state={{ status: "ready", rows: [] }} />);
  assert.match(en, /<h1[^>]*>Lin, nothing needs you right now\.<\/h1>/);
  assert.match(renderToStaticMarkup(<Home name="" locale="en" state={{ status: "ready", rows: [] }} />), /<h1[^>]*>Nothing needs you right now\.<\/h1>/);
  // Order: lead, summary row only when its reader supplies data, then O-EMPTY with 「看總覽」 only when 總覽 is live.
  const full = renderToStaticMarkup(<Home name="林小姐" locale="zh-TW" state={{ status: "ready", rows: [] }}
    summary={<a href="/o/overview">summary</a>} overviewHref="/o/overview" />);
  const at = (needle: string) => { const index = full.indexOf(needle); assert.ok(index >= 0, needle); return index; };
  assert.ok(at("目前沒有待你處理的事項。</h1>") < at('data-testid="owner-summary"'));
  assert.ok(at('data-testid="owner-summary"') < at('data-testid="owner-empty"'));
  assert.match(full, /<a class="owner-text-link" href="\/o\/overview">看總覽<\/a>/); assert.doesNotMatch(full, /owner-primary/);
  assert.doesNotMatch(renderToStaticMarkup(<Home name="林小姐" locale="zh-TW" state={{ status: "error" }} summary="summary" />), /owner-summary/);
  const failed = renderToStaticMarkup(<Home name="林小姐" locale="zh-TW" state={{ status: "error" }} />);
  assert.match(failed, /目前無法載入，請再試一次。/); assert.match(failed, /再試一次/);
  assert.equal((failed.match(/<button/g) ?? []).length, 1);
  assert.doesNotMatch(failed, /0 件|目前沒有|data-v3-illustration/);
});
test("O-EST / OWN-31-AC1 / P52: fields, optional version and unlabeled management explanation", () => {
  for (const version of ["1", "2"]) {
    const html = renderToStaticMarkup(<Panel row={{ ...row, version }} locale="zh-TW" onClose={() => {}} />);
    // Spec-Change: hub tone-formal-r16.md § 第 16b 輪 (Ron 2026-11-30 「A 全部照建議改 (Recommended)」): pre-r16 3.0 strings, built pages too.
    for (const label of ["核准此筆估價", "物件", "項目", "估價", "廠商", "說明", row.scope, row.managementExplanation!]) assert.ok(html.includes(label));
    assert.equal(html.includes("第 2 版"), version === "2");
    assert.doesNotMatch(html, /管理方說明|填收據抬頭|v3-completion/);
    assert.match(html, /<dd><p>更換進水零件<\/p><p>請依這個範圍施工<\/p><\/dd>/);
    assert.equal((html.match(/owner-primary/g) ?? []).length, 1);
  }
});

// Run the actual client handlers with React hook storage; fetch is the only write boundary.
function harness(component: "EstimatePanel" | "OwnerHomeV3", props: Record<string, unknown>) {
  const slots: unknown[] = []; let cursor = 0;
  const effects: (() => void | (() => void))[] = [];
  const hooks = { ...React,
    useState(initial: unknown) { const index = cursor++; if (!(index in slots)) slots[index] = initial;
      return [slots[index], (value: unknown) => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }]; },
    useRef(initial: unknown) { const index = cursor++; if (!(index in slots)) slots[index] = { current: initial }; return slots[index]; },
    useId: () => "panel-id", useEffect(fn: () => void | (() => void)) { effects.push(fn); },
  };
  const exports = compile(source("src/components/v3/owner/home.tsx"), { ...uiMocks, react: hooks });
  const Component = exports[component] as (props: Record<string, unknown>) => React.ReactElement;
  return { render() { cursor = 0; effects.length = 0; return Component(props); }, effects };
}
type Element = React.ReactElement<Record<string, unknown>>;
function all(node: React.ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(all);
  if (!React.isValidElement(node)) return [];
  const element = node as Element;
  return [element, ...all(element.props.children as React.ReactNode)];
}
function button(tree: React.ReactNode, label: string) {
  const found = all(tree).find(node => node.type === "button" && node.props.children === label);
  assert.ok(found, `missing button ${label}`); return found;
}
function click(tree: React.ReactNode, label: string) { (button(tree, label).props.onClick as () => void)(); }
async function submit(tree: React.ReactNode) {
  const form = all(tree).find(node => node.type === "form")!;
  (form.props.onSubmit as (event: { preventDefault(): void }) => void)({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
}
function changeReason(tree: React.ReactNode, value: string) {
  const field = all(tree).find(node => node.type === "textarea")!;
  (field.props.onChange as (event: { target: { value: string } }) => void)({ target: { value } });
}

test("O-EST / O-EST-BACK / OWN-31-AC1…5: all outcomes post existing API, reasons, retries, conflicts, done clock", async t => {
  for (const outcome of ["approved", "rejected", "more_information"] as const) {
    let closed: boolean | undefined; const bodies: wire.DecisionRequest[] = [];
    t.mock.method(globalThis, "fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
      assert.equal(url, "/api/owner-repair-decision"); assert.equal(init?.method, "POST");
      bodies.push(JSON.parse(String(init?.body))); return Response.json({ status: "recorded" });
    });
    const h = harness("EstimatePanel", { row, locale: "zh-TW", firm: "安居物業", onClose: (done: boolean) => { closed = done; } });
    let tree = h.render();
    if (outcome !== "approved") {
      click(tree, "退回"); tree = h.render();
      if (outcome === "more_information") { click(tree, "要求補充資料"); tree = h.render(); }
      await submit(tree); assert.equal(bodies.length, 0);
      assert.match(renderToStaticMarkup(h.render()), /請確認決定與原因。/);
      changeReason(h.render(), "  請補充規格  "); tree = h.render();
    }
    await submit(tree);
    assert.deepEqual(bodies, [{ requestId: row.requestId, versionId: row.versionId, decision: outcome, reason: outcome === "approved" ? null : "請補充規格" }]);
    if (outcome === "approved") {
      tree = h.render(); const html = renderToStaticMarkup(tree);
      assert.match(html, /估價已核准/); assert.match(html, /v3-wait/); assert.match(html, /核准版本/);
      assert.doesNotMatch(html, /owner-primary|completion-check|填收據抬頭/);
      // PLT-52-AC8 / O-EST-DONE-RELAY: 屋 done 「已核准」, 廠 到場維修 handed over with the clock, no navy, no tick.
      assert.match(html, /aria-label="報修進度，你已核准，交給廠商到場維修"/);
      assert.doesNotMatch(html, /turn-tag|aria-current/);
      assert.match(html, /data-party="v" data-wait="true"/);
      click(tree, "關閉"); assert.equal(closed, true);
    } else {
      // PLT-52-AC8 / O-EST-BACK-DONE: the panel stays with the recorded decision, reason and relay until 關閉.
      tree = h.render(); const html = renderToStaticMarkup(tree);
      assert.equal(closed, undefined);
      assert.match(html, /<h2[^>]*>核准此筆估價<\/h2>/); assert.match(html, /決定已記錄。/);
      const word = outcome === "rejected" ? "退回" : "補資料";
      assert.match(html, new RegExp(`<dt>你的決定</dt><dd>${word}</dd>`)); assert.match(html, /<dt>原因<\/dt><dd>請補充規格<\/dd>/);
      assert.match(html, new RegExp(`aria-label="報修進度，你已${word}，交給管理方重新估價"`));
      assert.match(html, /data-party="m" data-wait="true"/); assert.doesNotMatch(html, /turn-tag|aria-current|owner-primary/);
      assert.match(html, /重新估價/); assert.match(html, /安居物業/);
      click(tree, "關閉"); assert.equal(closed, true);
    }
    t.mock.restoreAll();
  }
  let calls = 0; const bodies: wire.DecisionRequest[] = [];
  t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, init?: RequestInit) => { bodies.push(JSON.parse(String(init?.body))); calls++; if (calls === 1) throw new Error("offline"); return Response.json({ status: "rejected_conflict" }); });
  const h = harness("EstimatePanel", { row, locale: "zh-TW", onClose() {} });
  click(h.render(), "退回"); changeReason(h.render(), "保留原因"); await submit(h.render());
  assert.match(renderToStaticMarkup(h.render()), /再試一次/);
  assert.equal(all(h.render()).find(node => node.type === "textarea")!.props.value, "保留原因");
  await submit(h.render()); assert.deepEqual(bodies[0], bodies[1]);
  assert.match(renderToStaticMarkup(h.render()), /版本或決定已變更，請重新查看。/);
  assert.doesNotMatch(renderToStaticMarkup(h.render()), /owner-primary/);
});

test("O-EST-BACK: whitespace and over-limit reasons never write; cancel/close never write", async t => {
  let writes = 0; let closes = 0;
  t.mock.method(globalThis, "fetch", async () => { writes++; return Response.json({ status: "recorded" }); });
  const h = harness("EstimatePanel", { row, locale: "zh-TW", onClose: () => { closes++; } });
  click(h.render(), "退回");
  for (const value of ["   ", "長".repeat(4001)]) { changeReason(h.render(), value); await submit(h.render()); }
  assert.equal(writes, 0);
  click(h.render(), "取消"); assert.match(renderToStaticMarkup(h.render()), /核准此筆估價/);
  click(h.render(), "關閉"); assert.equal(closes, 1); assert.equal(writes, 0);
});

test("O-HOME / O-EST-DONE: removal after a decided close; pending deep link admission", t => {
  const originalFrame = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (callback: FrameRequestCallback) => { callback(0); return 1; };
  t.after(() => { globalThis.requestAnimationFrame = originalFrame; });
  {
    const h = harness("OwnerHomeV3", { name: "林小姐", locale: "zh-TW", state: { status: "ready", rows: [row] } });
    const tree = h.render();
    (button(tree, "核准估價").props.onClick as (event: unknown) => void)({ currentTarget: { isConnected: false } });
    const panel = all(h.render()).find(node => typeof node.type === "function" && node.type.name === "EstimatePanel")!;
    assert.ok(panel); assert.match(renderToStaticMarkup(h.render()), /有 1 件/);
    (panel.props.onClose as (done: boolean) => void)(true);
    const html = renderToStaticMarkup(h.render()); assert.doesNotMatch(html, /owner-estimate-row|0 件/); assert.match(html, /目前沒有待你處理/);
  }
  for (const estimate of [row.ticketId, "unknown", "decided"]) {
    const h = harness("OwnerHomeV3", { name: "", locale: "zh-TW", state: { status: "ready", rows: [row] }, estimate });
    h.render(); h.effects[0]();
    assert.equal(all(h.render()).some(node => typeof node.type === "function" && node.type.name === "EstimatePanel"), estimate === row.ticketId);
  }
});

const actor = { kind: "owner", name: "林小姐", locale: "zh-TW", orgId: "org" };
const Stub = () => <span />;
function pageMocks(v3: boolean, pending = [row], overview: boolean | "throws" = false, reads: string[] = []) {
  return {
    "@/server/session": { getSession: async () => actor },
    "@/server/consent-gate": { requireCurrentConsent: async () => {} },
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (session: unknown) => session },
    "@/server/brand-v2": { brandV2EnabledForOrg: async () => true },
    "@/server/brand-v3": { brandV3EnabledForOrg: async () => v3 }, "@/i18n": i18n,
    "@/server/auth": { ownerPrivacy: async () => ({ name: "管理公司", showName: false, showPhone: false }) },
    "@/server/queries": { ownerHome: async () => [{ lease_id: "lease", tenant_name: "Hidden Name", tenant_phone: "0912345678", phone_visible: true, property_name: "物件", unit_label: "A", room_label: null, currency: "TWD", rent: "1000" }] },
    "@/server/format": { moneyLabel: () => "NT$10" }, "@/server/sandbox-data": { displaySampleName: (name: string) => name },
    "@/components/notification-center-entry": { NotificationCenterEntry: Stub },
    "@/components/v3/owner/home": { OwnerHomeV3: Home },
    "@/components/v3/owner/payment-records": {}, "@/server/b062-owner-payments": {},
    "@/server/b062-owner-payment-actions": {}, "@/server/b062-owner-payment-context": { isOwnerPaymentPersona: () => false },
    "@/server/owner-home-v3": { ownerHomeEstimates: async () => ({ status: "ready", rows: pending }) },
    // B-094 RO-RENEW (OWN-36-AC1…AC3) is OFF for the existing byte-parity tests.
    "@/server/b094-owner-renewal": { ownerRenewalHome: async () => ({ state: "off" }), maskOwnerRenewalTenants: (home: unknown) => home },
    "@/server/repair-approval": { repairApprovalsEnabled: async () => true, ownerPending: async () => pending.map(r => ({ ticket_id: r.ticketId })), ownerHistory: async () => [] },
    "@/server/repair-rules": { isUuid: (id: string) => /^[0-9a-f-]{36}$/.test(id) },
    "./approval-cards": { ApprovalCards: Stub }, "../approval-cards": { ApprovalHistoryCards: Stub },
    // B-093 (OWN-35-AC2): under brand_v3 a decided ticket renders the RO-DECIDED read-only view.
    "@/components/v3/o/decided/decided": { DecidedLoading: Stub },
    "@/components/v3/o/decided/page": { DecidedTicketPage: ({ ticketId }: { ticketId: string }) => <i data-decided-view={ticketId} /> },
    "next/navigation": { redirect: (url: string) => { throw new Error(`REDIRECT:${url}`); }, notFound: () => { throw new Error("NOT_FOUND"); } },
    "next/headers": { cookies: async () => ({ get: () => undefined }) },
    "@/lib/cookie-names": { joinedNoticeCookieName: () => "joined" }, "@/components/line-join-notice": { LineJoinNotice: () => null },
    // B-092 RO-UNITS replaces the interim tenant card under v3 (OQ-095).
    "@/server/b092-owner-units": { ownerUnits: async () => ({ state: "ready", rows: [] }) },
    "@/server/brand-v4": { pageBrandV4: async () => false }, "@/components/v4/owner-home": {}, "@/components/v4/owner-units": {},
    "@/components/v3/owner/units": { OwnerUnitsView: ({ result }: { result: { state: string } }) => <section data-owner-units={result.state} />, shownNext: () => undefined },
    "@/components/v3/topup/entry": { OwnerSettlementCard: () => null },
    // B-064: the notification landing on 首頁 (via=n only); these renders carry no notification context.
    "@/components/v3/notifications/owner-landing": { ownerLanding: async () => ({ kind: "none" }) },
    // B001-S3 signer UI: the 3.0 signing card on 首頁; these renders have no 3.0 signing (OFF parity unchanged).
    "@/components/esign-signer-v3-route": { SigningHome3: async () => null, OwnerSigningHome3: async () => ({ signing: null, signings: 0 }) },
    // B-062 O-HOME summary row (OWN-27-AC1/AC2) and the live 總覽 link on O-EMPTY.
    "@/components/v3/owner/overview": { OWNER_OVERVIEW_HREF: "/o/overview", OwnerSummaryLoading: () => <i data-summary-loading="" />,
      ownerOverviewLandingHref: (_params: unknown, property: string) => `/o/overview?property=${property}#owner-property-${property}` },
    "@/components/v3/o/overview/page": { OwnerSummaryRow: ({ session }: { session: unknown }) => { reads.push("summary"); return <a data-summary-row={session === actor ? "actor" : "other"} href="/o/overview" />; } },
    // B-062 (PENDING-RON PR-008 a): the real fail-closed predicate over a recording lookup.
    "@/server/b062-owner-overview": { ownerHomeV1EnabledForOrg: (orgId: string) => overviewFlag.ownerHomeV1EnabledForOrg(orgId, async id => {
      reads.push(`owner_home_v1:${id}`); if (overview === "throws") throw new Error("flag lookup failed"); return overview; }) },
  };
}
const pageFunction = (text: string, mocks: Record<string, unknown>) => compile(text, mocks).default as (props?: unknown) => Promise<React.ReactNode>;
test("OWN-38-AC8 home records route requires owner persona and enabled payment flag", async () => {
  for (const [persona, enabled] of [[true,true],[true,false],[false,true]] as const) {
    let reads = 0;
    const page = pageFunction(source("src/app/o/page.tsx"), {
      ...pageMocks(true),
      "@/server/b062-owner-payment-context": {isOwnerPaymentPersona:()=>persona,ownerPaymentsEnabled:async()=>enabled},
      "@/server/b062-owner-payments": {ownerPaymentRecords:async()=>{reads++;return [];}},
      "@/server/b062-owner-payment-actions": {ownerPendingPaymentsAction:async()=>assert.fail("unexpected pending read")},
      "@/components/v3/owner/payment-records": {PaymentRecords:()=> <h1>款項紀錄</h1>},
    });
    const html = renderToStaticMarkup(await page({searchParams:Promise.resolve({paymentRecords:"1"})}));
    assert.equal(html.includes("<h1>款項紀錄</h1>"),persona && enabled);
    assert.equal(reads,persona && enabled ? 1 : 0);
  }
});


test("O-HOME / OQ-055: OFF /o and approvals HTML equal baseline; ON preserves exact privacy table", async () => {
  for (const path of ["src/app/o/page.tsx", "src/app/o/approvals/page.tsx", "src/app/o/approvals/[ticketId]/page.tsx"]) {
    const before = execFileSync("git", ["show", `7adc7c343dd3f408655a815cf19b49b669e9f6ad:${path}`], { encoding: "utf8" });
    const props = { params: Promise.resolve({ ticketId: row.ticketId }), searchParams: Promise.resolve({}) };
    const mocks = pageMocks(false);
    const baseline = renderToStaticMarkup(await pageFunction(before, mocks)(props));
    assert.equal(renderToStaticMarkup(await pageFunction(source(path), mocks)(props)), baseline);
  }
  const html = renderToStaticMarkup(await pageFunction(source("src/app/o/page.tsx"), pageMocks(true))({ searchParams: Promise.resolve({}) }));
  // B-092 (OWN-33-AC3, OQ-095): under v3 the interim tenant table is gone; 「我的物件」 follows the task cards.
  assert.doesNotMatch(html, /v3-owner-legacy|<table|Hidden Name|0912345678/);
  assert.ok(html.indexOf("owner-task-card") < html.indexOf('data-owner-units="ready"'));
  const failed = renderToStaticMarkup(await pageFunction(source("src/app/o/page.tsx"), { ...pageMocks(true), "@/server/owner-home-v3": { ownerHomeEstimates: async () => ({ status: "error" }) } })({ searchParams: Promise.resolve({}) }));
  assert.doesNotMatch(failed, /v3-owner-legacy|data-owner-units|0 件/);
});
test("B-094 RO-RENEW OWN-36-AC1…AC3: v3-only read, privacy masking, ready-only CSS, and isolated read failure", async () => {
  const data: OwnerRenewalHome = { state: "ready", rule: "ask_every_time", today: "2027-03-02",
    questions: [{ leaseId: "synthetic", property: "測試公寓", unit: null, room: null, tenant: "陳怡君", endDate: "2027-04-30", revision: 0, proposalRevision: 0, proposalRent: null, undecided: false }],
    renewed: [], moveOuts: [] };
  let renewalReads = 0;
  const mocks = { ownerRenewalHome: async () => { renewalReads++; return data; }, maskOwnerRenewalTenants };
  const props = { searchParams: Promise.resolve({}) };
  const page = source("src/app/o/page.tsx");
  const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} };
  const renderPage = (node: React.ReactNode) => renderToStaticMarkup(<AppRouterContext.Provider value={router}>{node}</AppRouterContext.Provider>);
  const legacy = renderPage(await pageFunction(page, { ...pageMocks(false), "@/server/b094-owner-renewal": mocks })(props));
  assert.equal(renewalReads, 0);
  assert.doesNotMatch(legacy, /owner-renewal/);
  const masked = renderPage(await pageFunction(page, { ...pageMocks(true), "@/server/b094-owner-renewal": mocks })(props));
  assert.equal(renewalReads, 1);
  assert.match(masked, /租客的租約 2027-04-30 到期，要續租嗎？/);
  assert.doesNotMatch(masked, /陳怡君/);
  assert.match(masked, /href="\/brand\/v3\/owner-renewal\.css"/);
  const shown = renderPage(await pageFunction(page, { ...pageMocks(true), "@/server/b094-owner-renewal": mocks,
    "@/server/auth": { ownerPrivacy: async () => ({ name: "測試物業", showName: true, showPhone: false }) },
    "@/server/sandbox-data": { displaySampleName: (name: string) => name === "陳怡君" ? "王小明" : name },
  })(props));
  assert.match(shown, /王小明的租約 2027-04-30 到期，要續租嗎？/);
  assert.doesNotMatch(shown, /陳怡君/);
  const failed = renderPage(await pageFunction(page, { ...pageMocks(true), "@/server/b094-owner-renewal": {
    ...mocks, ownerRenewalHome: async () => { throw new Error("synthetic read failure"); },
  } })(props));
  assert.match(failed, /目前無法載入，請再試一次。/);
  assert.match(failed, /data-testid="owner-estimate-row"/);
  assert.doesNotMatch(failed, /owner-renewal\.css/);
});
test("FE-OWNEMPTY: no interim tenant box without tenants; one 首頁 at most; OFF keeps the empty legacy table", async () => {
  const noTenants = { "@/server/queries": { ownerHome: async () => [] } };
  for (const pending of [[], [row]]) {
    const html = renderToStaticMarkup(await pageFunction(source("src/app/o/page.tsx"), { ...pageMocks(true, pending), ...noTenants })({ searchParams: Promise.resolve({}) }));
    assert.doesNotMatch(html, /v3-owner-legacy|<table/); assert.doesNotMatch(html, /首頁/);
    assert.match(html, /data-owner-units="ready"/);
    assert.equal(html.includes("林小姐，目前沒有待你處理的事項。"), pending.length === 0);
    assert.equal(html.includes('data-testid="owner-empty"'), pending.length === 0);
    // Spec-Change: B-062 O-HOME / O-EMPTY (screens.md; OWN-26-AC6, OWN-27-AC1/AC2, OWN-33-AC1/AC3), owner_home_v1 ON:
    // the summary row sits in the owner-summary slot before the task card, O-EMPTY's 「看總覽」 links to the live 總覽,
    // and 「我的物件」 has left 首頁 for 總覽.
    const on = renderToStaticMarkup(await pageFunction(source("src/app/o/page.tsx"), { ...pageMocks(true, pending, true), ...noTenants })({ searchParams: Promise.resolve({}) }));
    assert.ok(on.indexOf('data-summary-row="actor"') > -1 && on.indexOf('data-testid="owner-summary"') < on.indexOf("owner-task-card"));
    assert.equal(on.includes('<a class="owner-text-link" href="/o/overview">看總覽</a>'), pending.length === 0);
    assert.match(on, /href="\/brand\/v3\/owner-overview\.css"/);
    assert.doesNotMatch(on, /data-owner-units/);
  }
  const before = execFileSync("git", ["show", "7adc7c343dd3f408655a815cf19b49b669e9f6ad:src/app/o/page.tsx"], { encoding: "utf8" });
  const off = { ...pageMocks(false), ...noTenants };
  const baseline = renderToStaticMarkup(await pageFunction(before, off)({ searchParams: Promise.resolve({}) }));
  assert.equal(renderToStaticMarkup(await pageFunction(source("src/app/o/page.tsx"), off)({ searchParams: Promise.resolve({}) })), baseline);
  assert.match(baseline, /<table class="t"><tbody><\/tbody><\/table>/);
});
test("B-062 / PR-008 a: brand_v3 ON with owner_home_v1 OFF or a failed lookup renders 首頁 byte-identical to origin/main", async () => {
  // Spec-Change: PENDING-RON PR-008 option a (coordinator 2026-11-29): the summary row, 「看總覽」 and the stylesheet only while ON.
  const base = execFileSync("git", ["show", "135bb2ea8da6cdfb2a2e280b0e9f440f070bbdda:src/app/o/page.tsx"], { encoding: "utf8" });
  for (const pending of [[], [row]]) for (const overview of [false, "throws"] as const) {
    const reads: string[] = [];
    const before = renderToStaticMarkup(await pageFunction(base, pageMocks(true, pending, overview, reads))({ searchParams: Promise.resolve({}) }));
    assert.deepEqual(reads, [], "the base page reads no flag");
    const after = renderToStaticMarkup(await pageFunction(source("src/app/o/page.tsx"), pageMocks(true, pending, overview, reads))({ searchParams: Promise.resolve({}) }));
    assert.equal(after, before, `owner_home_v1 ${overview}, ${pending.length} rows`);
    assert.deepEqual(reads, ["owner_home_v1:org"], "one flag lookup, no summary read");
    assert.doesNotMatch(after, /owner-summary|owner-overview\.css|\/o\/overview/);
  }
  const reads: string[] = [];
  const on = renderToStaticMarkup(await pageFunction(source("src/app/o/page.tsx"), pageMocks(true, [], true, reads))({ searchParams: Promise.resolve({}) }));
  assert.deepEqual(reads, ["owner_home_v1:org", "summary"]);
  assert.match(on, /data-summary-row="actor"/);
  // B-064 OWN-29-AC6: a property parent landing goes to 總覽 (scrolled to the property) only while ON; OFF is unchanged.
  const P = "66666666-6666-4666-8666-666666666666";
  const parent = { "@/components/v3/notifications/owner-landing": { ownerLanding: async () => ({ kind: "parent", property: P, notice: <i data-notice="" /> }) } };
  for (const overview of [false, "throws"] as const) {
    const props = { searchParams: Promise.resolve({ via: "n", property: P }) };
    const before = renderToStaticMarkup(await pageFunction(base, { ...pageMocks(true, [], overview), ...parent })(props));
    assert.equal(renderToStaticMarkup(await pageFunction(source("src/app/o/page.tsx"), { ...pageMocks(true, [], overview), ...parent })(props)), before);
    assert.match(before, /data-notice=""/);
  }
  await assert.rejects(pageFunction(source("src/app/o/page.tsx"), { ...pageMocks(true, [], true), ...parent })({ searchParams: Promise.resolve({ via: "n", property: P }) }),
    new RegExp(`REDIRECT:/o/overview\\?property=${P}#owner-property-${P}`));
  // brand_v3 OFF never reads owner_home_v1.
  const offReads: string[] = [];
  await pageFunction(source("src/app/o/page.tsx"), pageMocks(false, [row], true, offReads))({ searchParams: Promise.resolve({}) });
  assert.deepEqual(offReads, []);
});
test("OQ-055 / O-EST: ON redirects list and pending detail; decided and unknown stay read-only", async () => {
  await assert.rejects(pageFunction(source("src/app/o/approvals/page.tsx"), pageMocks(true))(), /REDIRECT:\/o$/);
  const detail = pageFunction(source("src/app/o/approvals/[ticketId]/page.tsx"), pageMocks(true));
  await assert.rejects(detail({ params: Promise.resolve({ ticketId: row.ticketId }) }), new RegExp(`REDIRECT:/o\\?estimate=${row.ticketId}`));
  for (const id of ["44444444-4444-4444-8444-444444444444", "55555555-5555-4555-8555-555555555555"]) {
    const html = renderToStaticMarkup(await detail({ params: Promise.resolve({ ticketId: id }) }));
    assert.doesNotMatch(html, /<form|<button|owner-home-v3/);
    assert.ok(html.includes(`data-decided-view="${id}"`));
  }
});

test("O-HOME / OWN-26-AC9: reader admission, emergency completeness, errors and exact scaled money", async () => {
  let enabled = false; let fail = false; let hasEmergency = false; let history = false; let pendingCalls = 0; let guarded = 0;
  let admitted: boolean | "fail" = true;
  const reader = compile(source("src/server/owner-home-v3.ts"), {
    // B-017: the effective-session guard runs (with no permission key, as on owner pages) before any read.
    "./b017-custom-role-governance": { guardEffectiveSession: async (session: unknown, key: unknown) => { assert.equal(key, null); guarded++; return session; } },
    "./repair-approval": {
      repairApprovalsEnabled: async () => { assert.ok(guarded > 0, "guard before the flag read"); return enabled; },
      ownerPending: async (_session: unknown, options: unknown) => { pendingCalls++; assert.deepEqual(options, { homeDetails: true }); if (fail) throw new Error("unavailable");
        return [{ ticket_id: row.ticketId, version_id: row.versionId, version_no: "2", property_name: row.property, item: row.item, vendor_name: row.vendor, amount_minor: "520000", currency: "TWD", minor_unit: 2, work_scope: row.scope, has_emergency: hasEmergency }]; },
      ownerHistory: async () => history ? [{ version_id: row.versionId, emergency_category: "water" }] : [],
    }, "./owner-home-admission": {
      approvalActorAdmitted: async () => { if (admitted === "fail") throw new Error("unavailable"); return admitted; },
    }, "./repair-approval-rules": rules, "./sandbox-data": { displaySampleName: (name: string) => name },
  });
  const read = reader.ownerHomeEstimates as (session: unknown) => Promise<OwnerHomeState>;
  assert.deepEqual(await read(actor), { status: "ready", rows: [] }); assert.equal(pendingCalls, 0);
  enabled = true; const ready = await read(actor); assert.equal(ready.status, "ready");
  if (ready.status === "ready") { assert.equal(ready.rows[0].amount, "NT$5,200"); assert.equal(ready.rows[0].managementExplanation, null); }
  fail = true; assert.deepEqual(await read(actor), { status: "error" }); fail = false;
  hasEmergency = true; assert.deepEqual(await read(actor), { status: "error" }); history = true;
  assert.equal((await read(actor)).status, "ready");
  // Design self-test 12/21 #5: an owner with no current property has nothing pending, never a load failure;
  // the gateway is not called. A failed admission read still fails closed.
  const calls = pendingCalls; admitted = false;
  assert.deepEqual(await read(actor), { status: "ready", rows: [] }); assert.equal(pendingCalls, calls);
  admitted = "fail"; assert.deepEqual(await read(actor), { status: "error" }); assert.equal(pendingCalls, calls); admitted = true;
  const amount = reader.ownerEstimateAmount as (amount: string, currency: string, scale: number) => string;
  assert.equal(amount("900719925474099312", "USD", 2), "USD 9,007,199,254,740,993.12");
  assert.equal(amount("5200", "TWD", 0), "NT$5,200");
  const query = source("src/server/repair-approval.ts");
  assert.match(query, /gateway \+ "\(" \+ args/);
  assert.match(query, /t\.id=r\.ticket_id AND t\.org_id=\$1 AND t\.property_id=r\.property_id/);
  assert.match(query, /p\.id=r\.property_id AND p\.org_id=\$1/);
});
test("O-EST emergency fields preserve the existing read-only card content", () => {
  const history = { version_id: row.versionId, emergency_category: "water", emergency_reason: "水管破裂", emergency_photo_refs: [{ id: "photo-reference" }], emergency_notice_intent_at: "2026-11-15T10:00:00Z" } as NonNullable<EstimateRow["emergency"]>;
  const html = renderToStaticMarkup(<Panel row={{ ...row, emergency: history }} locale="zh-TW" onClose={() => {}} />);
  for (const value of ["緊急例外", "水務", "水管破裂", "photo-reference", "通知意圖", "意圖已記錄"]) assert.ok(html.includes(value));
});

test("OWN-31: the vendor field renders the assigned contact or the empty marker", () => {
  for (const vendor of ["Assigned Vendor", null]) {
    const html = renderToStaticMarkup(<Panel row={{ ...row, vendor }} locale="zh-TW" onClose={() => {}} />);
    assert.ok(html.includes(`<dt>廠商</dt><dd>${vendor ?? "—"}</dd>`));
    assert.doesNotMatch(html, /Stale Vendor Text/);
  }
});
test("O-EMPTY drawing 20 / O-STATES / OWN-26-AC3: token-only adopted drawing and scoped responsive CSS", () => {
  const svg = renderToStaticMarkup(<Illustration name="20" />);
  assert.match(svg, /M62 46c-6-12 2-24 14-24/); assert.doesNotMatch(svg, /#[0-9a-f]{3,8}\b/i);
  for (const match of svg.matchAll(/(?:fill|stroke)="([^"]+)"/g)) assert.ok(match[1] === "none" || match[1].startsWith("var(--c-"));
  const css = source("public/brand/v3/owner.css");
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b/i); assert.match(css, /min-height:44px/);
  assert.match(css, /@media\(min-width:64em\)/);
  for (const line of css.split("\n").filter(line => line.includes(" { "))) assert.ok(line.trim().startsWith('html[data-brand="v2"][data-brand-v3]'));
});

test("O-EST / OWN-31-AC5: in-flight duplicate submit is ignored and edited retries get a new request ID", async t => {
  let resolveResponse: (response: Response) => void = () => {};
  const bodies: wire.DecisionRequest[] = [];
  t.mock.method(globalThis, "fetch", async (_url: RequestInfo | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    if (bodies.length === 1) return new Promise<Response>(resolve => { resolveResponse = resolve; });
    return Response.json({ status: "recorded" });
  });
  const h = harness("EstimatePanel", { row, locale: "zh-TW", onClose() {} });
  click(h.render(), "退回"); changeReason(h.render(), "原原因");
  await submit(h.render()); await submit(h.render()); assert.equal(bodies.length, 1);
  resolveResponse(Response.json({ status: "busy" })); await new Promise(resolve => setImmediate(resolve));
  changeReason(h.render(), "修改原因"); await submit(h.render());
  assert.equal(bodies.length, 2); assert.notEqual(bodies[0].requestId, bodies[1].requestId);
  assert.equal(bodies[1].reason, "修改原因");
});

test("O-EST / OWN-31-AC3: Escape closes without submitting", t => {
  let writes = 0; let closed: boolean | undefined; let prevented = false;
  t.mock.method(globalThis, "fetch", async () => { writes++; return Response.json({ status: "recorded" }); });
  const h = harness("EstimatePanel", { row, locale: "zh-TW", onClose: (done: boolean) => { closed = done; } });
  const dialog = h.render() as Element;
  (dialog.props.onCancel as (event: { preventDefault(): void }) => void)({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true); assert.equal(closed, false); assert.equal(writes, 0);
});

test("B3 O-ROW/O-EST emergency copy keeps actions, omits owner-turn total and contradictory preapproval note", () => {
  const emergency = { ...row, emergency: { emergency_category: "water", emergency_reason: "Fixture", emergency_photo_refs: [], emergency_notice_intent_at: null } as unknown as NonNullable<EstimateRow["emergency"]> };
  const html = renderToStaticMarkup(<Home name="" locale="zh-TW" state={{ status: "ready", rows: [emergency] }} />);
  assert.match(html, /已緊急處理・仍可核准/); assert.doesNotMatch(html, /有 1 件|輪到你/);
  const panel = renderToStaticMarkup(React.createElement(ui.EstimatePanel as React.ComponentType<{ row: EstimateRow; locale: string; onClose: () => void }>,
    { row: emergency, locale: "zh-TW", onClose: () => {} }));
  assert.match(panel, /已緊急處理・仍可核准/); assert.ok(!panel.includes(copy.brandV3OwnerHomeCopy("zh-TW").note));
  assert.match(panel, /核准估價/);
});

test("PLT-52-AC6 / AC7 (GS-59, GS-60): O-EST relay after the rows, before the note and buttons; emergency has no marker", () => {
  const html = renderToStaticMarkup(<Panel row={row} locale="zh-TW" onClose={() => {}} firm="安居物業" />);
  const at = (needle: string) => { const index = html.indexOf(needle); assert.ok(index >= 0, needle); return index; };
  assert.ok(at("</dl>") < at('data-testid="owner-estimate-relay"'));
  assert.ok(at('data-testid="owner-estimate-relay"') < at(copy.brandV3OwnerHomeCopy("zh-TW").note));
  assert.ok(at(copy.brandV3OwnerHomeCopy("zh-TW").note) < at("owner-panel-actions"));
  assert.match(html, /aria-label="報修進度共五步，現在輪到你核准估價"/); assert.match(html, /安居物業/);
  // GS-43: the 廠商 row keeps the vendor's name; the relay itself carries role words and the company only.
  const relay = html.slice(at('data-testid="owner-estimate-relay"'), html.indexOf("</ol>", at('data-testid="owner-estimate-relay"')));
  assert.ok(!relay.includes(row.vendor!)); assert.match(relay, />廠商</);
  const emergency = { ...row, emergency: { emergency_category: "water", emergency_reason: "Fixture", emergency_photo_refs: [], emergency_notice_intent_at: null } as unknown as NonNullable<EstimateRow["emergency"]> };
  const urgent = renderToStaticMarkup(<Panel row={emergency} locale="zh-TW" onClose={() => {}} firm="安居物業" />);
  assert.match(urgent, /data-relay="emergency"/); assert.match(urgent, /aria-label="報修進度共五步"/);
  assert.doesNotMatch(urgent, /turn-tag|aria-current|輪到你|第 \d+ 天/); assert.match(urgent, /已緊急處理・仍可核准/);
});

test("PLT-52-AC6: a conflict answer withdraws the 你 claim (no relay); a retryable failure keeps it", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ status: "rejected_conflict" }));
  const h = harness("EstimatePanel", { row, locale: "zh-TW", firm: "安居物業", onClose() {} });
  assert.match(renderToStaticMarkup(h.render()), /owner-estimate-relay/);
  await submit(h.render());
  const html = renderToStaticMarkup(h.render());
  assert.match(html, /版本或決定已變更，請重新查看。/); assert.doesNotMatch(html, /owner-estimate-relay/);
  t.mock.restoreAll();
  t.mock.method(globalThis, "fetch", async () => { throw new Error("offline"); });
  const retry = harness("EstimatePanel", { row, locale: "zh-TW", firm: "安居物業", onClose() {} });
  await submit(retry.render());
  assert.match(renderToStaticMarkup(retry.render()), /owner-estimate-relay/);
});

test("OWN-36-AC1 R2: stale alert remains visible when refresh removes the question", () => {
  const renewal: Extract<OwnerRenewalHome, { state: "ready" }> = {
    state: "ready", rule: "delegate_unless_lower", today: "2027-03-02", renewed: [], moveOuts: [],
    questions: [{ leaseId: "synthetic", property: "測試公寓", unit: null, room: null, tenant: "陳怡君",
      endDate: "2027-04-30", revision: 0, proposalRevision: 1, proposalRent: { rentMinor: "1100000", currency: "TWD", minorUnit: 2 }, undecided: false }],
  };
  const props = { name: "測試屋主", locale: "zh-TW", state: { status: "ready", rows: [] }, renewal };
  const h = harness("OwnerHomeV3", props);
  const card = all(h.render()).find(node => node.type === renewalUI.OwnerRenewalQuestion);
  assert.ok(card);
  (card.props.onStale as (message: string) => void)("狀態已變更，請重新整理。");
  props.renewal = { ...renewal, questions: [] };
  const refreshed = all(h.render());
  assert.ok(refreshed.some(node => node.props.role === "alert" && node.props.children === "狀態已變更，請重新整理。"));
  assert.ok(!refreshed.some(node => node.type === renewalUI.OwnerRenewalQuestion));
});
