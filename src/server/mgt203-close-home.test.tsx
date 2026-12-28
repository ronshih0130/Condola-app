import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { fullBillView } from "./j32-full-bill-preview";
import { billsView } from "./b169-bills";
import { CloseMonthSwitch, MonthCloseChecklist } from "../components/v3/m/month-close";
import type { CloseChecks } from "./b3-month-close";
import type { Locale } from "../i18n";

const requireHere = createRequire(import.meta.url);
type Compiled = Record<string, (...args: never[]) => unknown>;
/** Compiles one page or component with the given mocks; every other relative import is the real module. */
function compile(file: string, mocks: Record<string, unknown>): Compiled {
  const code = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
  const exports: Compiled = {};
  new Function("require", "exports", code)((name: string) => name in mocks ? mocks[name]
    : requireHere(name.startsWith("@/") ? resolve("src", name.slice(2)) : name.startsWith(".") ? resolve(dirname(file), name) : name), exports);
  return exports;
}

// ---------- 月結 ----------
const clear: CloseChecks = { bank: 0, statements: 0, changed: 0, expenses: 0, reports: 0, totals: [], closedAt: null };
const close = (month: string, changes: Partial<CloseChecks> = {}, locale: Locale = "zh-TW", today = "2026-12") => renderToStaticMarkup(
  <MonthCloseChecklist month={month} today={today} locale={locale} checks={{ ...clear, ...changes }} action={async () => {}} />);

test("MGT-203-AC2: a month outside the current year names its year in the switch, heading, button and closed message", () => {
  const html = close("2025-01");
  assert.match(html, /<h1>2025 年 1 月月結：所有項目皆已處理完。<\/h1>/);
  assert.match(html, /完成 2025 年 1 月月結</);
  assert.match(close("2025-01", { expenses: 2 }), /<h1>2025 年 1 月月結：還有 1 件事尚未處理完。<\/h1>/);
  assert.match(close("2027-01", { closedAt: "2027-02-01 09:00" }), /<h1>2027 年 1 月已月結。<\/h1><p>2027 年 1 月的金額已固定/);
  for (const month of ["2025-01", "2027-01"]) assert.match(
    renderToStaticMarkup(<CloseMonthSwitch month={month} today="2026-12" title="月結" locale="zh-TW" />), new RegExp(`<span>${month.slice(0, 4)} 年 1 月</span>`));
});
test("MGT-203-AC2: this year's months stay as short as before; a link to a month outside the current year names it", () => {
  assert.match(close("2026-11"), /<h1>11 月月結：所有項目皆已處理完。<\/h1>/);
  assert.match(close("2026-11", { closedAt: "2026-12-01 09:00" }), /<h1>11 月已月結。<\/h1>/);
  assert.match(renderToStaticMarkup(<CloseMonthSwitch month="2026-11" today="2026-12" title="月結" locale="zh-TW" />), /<span>11 月<\/span>/);
  assert.match(close("2025-03", { earlier: "2025-01" }), /請先完成 2025 年 1 月月結。.*前往 2025 年 1 月月結/);
  assert.match(close("2026-03", { earlier: "2025-12" }), /請先完成 2025 年 12 月月結。/);
  assert.match(close("2027-02", { earlier: "2026-12" }), /請先完成 2026 年 12 月月結。/);
  assert.match(close("2026-03", { earlier: "2026-01" }), /請先完成 1 月月結。/);
});

test("MGT-203-AC3: the page's button only opens the dialog; the one submit button is inside it and off until it opens", () => {
  const html = close("2026-11");
  assert.match(html, /<button type="button"[^>]*data-testid="close-month-submit"[^>]*aria-haspopup="dialog"[^>]*>完成 11 月月結<\/button>/);
  assert.equal(html.match(/type="submit"/g)?.length, 1, "nothing else in the form can save");
  const dialog = html.match(/<dialog[^]*?<\/dialog>/)?.[0] ?? "";
  assert.match(dialog, /<h2[^>]*>完成 2026 年 11 月月結？<\/h2>/);
  assert.match(dialog, /月結後無法重新開啟。這個月和更早月份的金額都會固定，要修改只能更正並重新交付。/);
  assert.match(dialog, />取消<\/button>/);
  assert.match(dialog, /<button type="submit"[^>]*disabled=""[^>]*>完成月結<\/button>/);
  assert.match(html, /<form class="v3-close"[^>]*>[^]*name="month" value="2026-11"[^]*<dialog[^]*name="note"[^]*<\/form>/, "same form, same fields");
  const en = close("2026-11", {}, "en");
  for (const text of ["Close November 2026?", "Amounts for this month and all earlier months are fixed; changes need a correction and a new report.",
    ">Close month</button>", ">Cancel</button>"]) assert.ok(en.includes(text), text);
});
test("MGT-203-AC3: a month that can't be closed offers no dialog to open", () => {
  for (const changes of [{ expenses: 1 }, { notEnded: true }, { earlier: "2026-09" }]) {
    assert.match(close("2026-11", changes), /<button[^>]*data-testid="close-month-submit"[^>]*disabled=""/);
  }
});

test("MGT-203-AC4: a month that hasn't ended never says that everything is done", () => {
  const open = close("2026-12", { notEnded: true });
  assert.doesNotMatch(open, /所有項目皆已處理完/);
  assert.match(open, /<h1[^>]*>12 月尚未結束，月底後才能月結。<\/h1>/);
  assert.equal(open.match(/尚未結束/g)?.length, 1, "said once");
  const pending = close("2026-12", { notEnded: true, expenses: 2 });
  assert.match(pending, /還有 1 件事尚未處理完。/);
  assert.match(pending, /<p role="note"[^>]*>12 月尚未結束，月底後才能月結。<\/p>/);
  const earlier = close("2026-12", { notEnded: true, earlier: "2026-10" });
  assert.doesNotMatch(earlier, /所有項目皆已處理完|尚未結束/);
  assert.equal(earlier.match(/請先完成 10 月月結。/g)?.length, 1);
  assert.match(earlier, /href="\/m\/close\?month=2026-10"/);
  assert.match(close("2026-12", { notEnded: true }, "en"), /2026-12 isn&#x27;t over yet\. You can close it after the last day\./);
});

const read: string[] = [];
async function closePage(v3: boolean, params: { month?: string } = { month: "2026-11" }) {
  const actor = { orgId: "org", userId: "user", locale: "zh-TW", kind: "staff" };
  const page = compile("src/app/m/close/page.tsx", {
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async () => actor },
    "@/server/consent-gate": { requireCurrentConsent: async () => {} }, "@/server/session": { getSession: async () => actor },
    "@/server/b3-month-close": { monthCloseReadiness: async (_session: unknown, month: string) => { read.push(month); return v3 ? clear : null; }, monthToClose: async () => v3 ? "2026-10" : null }, "@/server/report-left-over": { readMonthLeft: async () => v3 ? [] : assert.fail("only under 3.0") },
    "@/server/perms": { can: () => true }, "@/server/auth-actions": { actionCloseMonth: async () => {} },
    "@/server/money": { taipeiToday: () => "2026-12-22" }, "@/server/db": { tx: async () => null, maybe: async () => null },
    "@/server/org-guard": { requireOrgScope: () => ({}) }, "@/components/ui": { ErrorBanner: () => null, PageHeader: () => null },
    "@/components/v3/m/month-close": { MonthCloseChecklist: ({ today }: { today: string }) => <i data-today={today} />, CloseMonthSwitch: () => null },
    "@/server/utility-reconciliation": { utilityReconciliation: async () => [{ id: "run", property: "測試公寓", unit: "2 樓", currency: "TWD",
      start: "2026-11-01", end: "2026-11-30", status: "approved", reconciliation: null }] },
  });
  return renderToStaticMarkup(await (page.default as unknown as (p: unknown) => Promise<React.ReactElement>)({ searchParams: Promise.resolve(params) }));
}
test("MGT-203-AC3: 電費核對 shows the period without the stored status word on the 3.0 page; the old page is unchanged", async () => {
  const v3 = await closePage(true);
  assert.match(v3, /測試公寓 · 2 樓<\/strong> \(2026-11-01 – 2026-11-30\)/);
  assert.doesNotMatch(v3, /approved/);
  assert.match(v3, /<i data-today="2026-12"><\/i>/, "the current month decides whether a year is named");
  assert.match(v3, /href="\/brand\/v3\/esign\.css"/, "the shared 3.0 dialog styles");
  const old = await closePage(false);
  assert.match(old, /\(2026-11-01 – 2026-11-30, approved\)/);
  assert.doesNotMatch(old, /brand\/v3/);
});

// ---------- 屋主首頁 ----------
const Link = ({ children, ...props }: React.PropsWithChildren<{ href: string }>) => <a {...props}>{children}</a>;
const { OwnerHomeV3 } = compile("src/components/v3/owner/home.tsx", {
  "@/components/link": { __esModule: true, default: Link }, "next/navigation": { useRouter: () => ({ refresh() {}, replace() {} }) },
  "../o/renewal/renewal": { OwnerRenewalNotices: () => null }, "./payment": {},
}) as unknown as { OwnerHomeV3: React.FC<Record<string, unknown>> };
const ownerHome = (props: Record<string, unknown>) => renderToStaticMarkup(
  <OwnerHomeV3 name="林小姐" locale="zh-TW" state={{ status: "ready", rows: [] }} {...props} />);
const card = <section data-testid="signing-card">待簽署的租約</section>;
const estimate = { ticketId: "t", versionId: "v", version: "1", requestId: "r", property: "松山公寓", item: "水龍頭", amount: "NT$5,200",
  vendor: null, scope: "", managementExplanation: null, emergency: null };

test("MGT-203-AC5: leases waiting for this owner's signature are the first line and are listed in 待你處理", () => {
  const html = ownerHome({ signing: card, signings: 2 });
  assert.match(html, /<h1[^>]*>林小姐，有 2 份租約待你簽署。<\/h1>/);
  assert.match(html, /<h2 id="owner-tasks-title">待你處理<\/h2><section data-testid="signing-card">/);
  assert.equal(html.match(/signing-card/g)?.length, 1);
  assert.doesNotMatch(html, /目前沒有待你處理|owner-empty/);
  assert.match(ownerHome({ signing: card, signings: 1, name: " " }), /<h1[^>]*>有 1 份租約待你簽署。<\/h1>/);
  assert.match(ownerHome({ signing: card, signings: 2, locale: "en" }), /<h1[^>]*>林小姐, 2 leases are waiting for your signature\.<\/h1>/);
});
test("MGT-203-AC5: other tasks and a failed read keep the signing line first; without a signing nothing changes", () => {
  const both = ownerHome({ signing: card, signings: 1, state: { status: "ready", rows: [estimate] } });
  assert.match(both, /<h1[^>]*>林小姐，有 1 份租約待你簽署。<\/h1>/);
  assert.ok(both.indexOf("signing-card") < both.indexOf("owner-estimate-row"));
  const failed = ownerHome({ signing: card, signings: 1, state: { status: "error" } });
  assert.match(failed, /有 1 份租約待你簽署。/);
  assert.match(failed, /role="alert"><p>目前無法載入，請再試一次。/);
  assert.match(ownerHome({ signing: null, signings: 0 }), /<h1[^>]*>林小姐，目前沒有待你處理的事項。<\/h1>/);
  assert.match(ownerHome({ state: { status: "ready", rows: [estimate] } }), /<h1[^>]*>林小姐，有 1 件事項待你處理。<\/h1>/);
});
test("MGT-203-AC5: the count is the leases the signing reader returned for this owner, one card each", async () => {
  const views = ["a", "b"].map(id => ({ versionId: id, leaseId: id }));
  const route = (tasks: unknown[]) => compile("src/components/esign-signer-v3-route.tsx", {
    "../server/esign/actions-v3": {}, "../server/esign/signer-ui": { signerTasksUI3: async () => tasks },
    "./esign-signer-v3": { SigningTaskV3: ({ view, party }: { view: { leaseId: string }; party: string }) => <i data-lease={view.leaseId} data-party={party} /> },
  }).OwnerSigningHome3 as unknown as (session: unknown) => Promise<{ signing: React.ReactNode; signings: number }>;
  const two = await route(views)({ kind: "owner" });
  assert.equal(two.signings, 2);
  assert.match(renderToStaticMarkup(<>{two.signing}</>), /signer\.css"[^>]*\/><i data-lease="a" data-party="o"><\/i><i data-lease="b" data-party="o">/);
  assert.deepEqual(await route([])({ kind: "owner" }), { signing: null, signings: 0 });
});

// ---------- 租客的「我的租約」 ----------
type Signed = { status?: string; online?: boolean; scans?: number; paper?: boolean; open?: boolean; voided?: boolean };
async function tenantLease({ status = "active", online, scans = 0, paper, open, voided }: Signed) {
  const view = { caseId: "case", versionId: "version", versionStatus: "completed", company: "公司" };
  const parts = compile("src/components/esign-signer-v3-route.tsx", { "../server/esign/actions-v3": {}, "../server/esign/signer-ui": {}, "./esign-signer-v3": {} });
  const route = compile("src/components/v3/tenant/lease-route.tsx", {
    "../../../server/esign/signer-ui": { signerCompletedUI3: async () => online ? view : null, signerVoidedUI3: async () => voided ? view : null,
      signerLeaseUI3: async () => open ? { ...view, status: "completed", versionStatus: "signing" } : null },
    "../../../server/brand-v4": { pageBrandV4: async () => false }, "../../v4/signer-pages": {}, "../../v4/tenant-lease": {}, // 4.0 has its own test
    "../../esign-signer-v3-route": { ...parts, SignerPaper3: async () => paper ? <p>signed on paper</p> : null },
    "../../../server/b090-tenant-lease-repair": { tenantLeaseView: async () => ({ state: "ready", terms: {},
      signedPdfs: Array.from({ length: scans }, (_, n) => ({ id: `scan${n}`, current: n === 0, created_at: "2026-01-01T00:00:00Z" })),
      money: { lease: { place: "測試公寓", firm: "公司", status } } }) },
    "./lease": { TenantLeaseV3: ({ before, after }: { before: React.ReactNode; after: React.ReactNode }) => <>{before}{after}</> },
    "./handover-entry": { TenantHandoverLeaseEntry: () => null }, "./intent-entry": {}, "../topup/entry": { TenantSettlementEntry: () => null },
    "../../first-period-summary": { FirstPeriodSummary: () => null },
    "../../pdf-download-button": { PdfDownloadButton: ({ href, label }: { href: string; label: string }) => <a href={href}>{label}</a> },
  }).TenantLeaseV3Route as unknown as (p: unknown) => React.ReactElement<{ children: React.ReactElement<{ children: React.ReactElement }> }>;
  const body = route({ session: { locale: "zh-TW", calendar: "gregorian", orgId: "org" }, leaseId: "lease" }).props.children.props.children;
  return renderToStaticMarkup(await (body.type as (p: unknown) => Promise<React.ReactElement>)(body.props));
}
const UNSIGNED = /href="\/api\/pdf\/leases\/lease">下載 PDF<\/a>/;
test("MGT-203-AC6: a lease signed online offers only 下載已簽署的租約", async () => {
  const html = await tenantLease({ online: true });
  assert.match(html, /<a href="\/api\/esign\/case\/version\?final=1"[^>]*>下載已簽署的租約<\/a>/);
  assert.doesNotMatch(html, /\/api\/pdf\/leases\/|下載 PDF/);
});
test("MGT-203-AC6: a signed scan or paper file on the page also replaces the unsigned file", async () => {
  const scan = await tenantLease({ scans: 2 });
  assert.doesNotMatch(scan, UNSIGNED);
  assert.match(scan, /href="\/t\/lease\/signed\/scan0" download/);
  const paper = await tenantLease({ paper: true });
  assert.doesNotMatch(paper, UNSIGNED);
  assert.match(paper, /signed on paper/);
  assert.doesNotMatch(paper, /t-ls-docs/, "no empty card");
});
// Spec-Change: MGT-203-AC6: a tenant is offered only signed copies; without one there is no download and no empty card.
test("MGT-203-AC6: with no signed file to offer, the tenant gets no file and no empty card", async () => {
  // tenant_signed_pdf off, a paper or imported lease without a file, or e-signing not readable: every reader returns nothing.
  for (const state of [{}, { status: "pending_signature" }, { status: "ended" }, { open: true }, { voided: true }] satisfies Signed[]) {
    const none = await tenantLease(state);
    assert.doesNotMatch(none, UNSIGNED, `offered without a signed copy: ${JSON.stringify(state)}`);
    assert.doesNotMatch(none, /t-ls-docs|download|下載/, JSON.stringify(state));
  }
  // An earlier scan stays beside a signing that is still open or was voided, alone.
  for (const state of [{ open: true, scans: 1 }, { voided: true, scans: 1 }, { status: "pending_signature", scans: 1 }] satisfies Signed[]) {
    const scan = await tenantLease(state);
    assert.doesNotMatch(scan, UNSIGNED, JSON.stringify(state));
    assert.match(scan, /t-ls-docs[^]*href="\/t\/lease\/signed\/scan0" download/, JSON.stringify(state));
  }
});
test("MGT-203-AC6: tenant_signed_pdf off reaches the page as no scans, through the real reader", async () => {
  const { tenantSignedLeasePdfs } = compile("src/server/queries.ts", {
    "./b017-custom-role-governance": { guardEffectiveSession: async (s: unknown) => s, withEffectiveReadAuthority: async (_c: unknown, _s: unknown, _p: unknown, run: () => unknown) => run(), effectiveReadOptions: () => ({}) },
    "./db": { tx: async (_u: string, run: (c: unknown) => unknown) => run({}), maybe: async () => ({ enabled: false }), many: async () => assert.fail("no scan is read while the setting is off") },
  }) as unknown as { tenantSignedLeasePdfs: (s: unknown, l: string) => Promise<unknown[]> };
  const before = process.env.TENANT_SIGNED_PDF_ENABLED;
  process.env.TENANT_SIGNED_PDF_ENABLED = "true";
  try {
    assert.deepEqual(await tenantSignedLeasePdfs({ kind: "tenant", orgId: "org", userId: "user" }, "lease"), []);
  } finally { if (before === undefined) delete process.env.TENANT_SIGNED_PDF_ENABLED; else process.env.TENANT_SIGNED_PDF_ENABLED = before; }
});

// ---------- 帳單預覽 ----------
test("MGT-203-AC7: the bill list doesn't name a lease that starts after its month", () => {
  const lease = (start: string) => ({ leaseId: randomUUID(), place: "測試公寓", tenant: null, start, pending: true });
  const held = [lease("2026-12-31"), lease("2027-01-01"), lease("2028-01-01")];
  for (const view of [fullBillView, billsView] as unknown as ((p: unknown, tried?: boolean) => { held?: typeof held; heldCount?: number })[]) {
    const december = view({ state: "ready", month: "2026-12", rows: [], held, heldCount: 3 }, false);
    assert.deepEqual(december.held, [held[0]]);
    assert.equal(december.heldCount, 1);
    const january = view({ state: "ready", month: "2027-01", rows: [], held, heldCount: 3 }, false);
    assert.deepEqual(january.held, held.slice(0, 2));
    const none = view({ state: "ready", month: "2026-01", rows: [], held, heldCount: 3 }, false);
    assert.equal(none.heldCount, 0);
    assert.equal(view({ state: "ready", month: "2026-01", rows: [] }, false).heldCount, undefined);
  }
});

test("MGT-193-AC2: 月結 from the menu opens the month that has to be closed first; an address with a month keeps it", async () => {
  const opened = async (v3: boolean, params: { month?: string }) => { read.length = 0; await closePage(v3, params); return read[0]; };
  assert.equal(await opened(true, {}), "2026-10");
  assert.equal(await opened(true, { month: "2026-11" }), "2026-11");
  assert.equal(await opened(true, { month: "2026-13" }), "2026-10", "no month at all");
  assert.equal(await opened(false, {}), "2026-12", "the older design keeps the current month");
});
