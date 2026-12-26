import { listSuite } from "../../scripts/run-test-lists.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { OwnerReportViewV4 } from "../components/v4/owner-report";
import { StaffReportV4 } from "../components/v4/staff-report";
import { Illustration } from "../components/v3/illustrations";
import { StatementChangedChip } from "../components/statement-changed-chip";
import ts from "typescript";
import postcss from "postcss";
import * as i18n from "../i18n";
import * as billingPreview from "../i18n/billing-preview";
import * as ownerFee from "../i18n/lanes/brand-v3-owner-fee";
import * as settledReport from "../i18n/lanes/brand-v3-settled-report";
import * as settledStaff from "../i18n/lanes/brand-v3-settled-staff";
import { settlementHref } from "../components/v3/m/money/open-topups";
import * as unreportedWords from "../i18n/lanes/brand-v3-unreported";
import { ownerNetLedgerCopy } from "../i18n/owner-net-ledger";
import { reportRepliesCopy } from "../i18n/owner-finance-replies";
import { repliesPanelView } from "./owner-finance-replies-presentation";
import { buildStatementPdf } from "./pdf-docs";
import { attributePaymentBig, buildSnapshot, paidPerLineBig } from "./owner-net-ledger-rules";
import { ledgerPanelView } from "./owner-net-ledger-presentation";
import * as copy from "../i18n/lanes/brand-v3";
import * as correctStaff from "../i18n/lanes/brand-v3-expense-correct-staff";
import * as taipowerWords from "../i18n/lanes/brand-v3-taipower";
import * as leftWords from "../i18n/lanes/brand-v3-left-over";
import * as leftNoteView from "../components/v3/m/left-over-note";
import * as leftRules from "./report-left-over-rules";
import * as format from "./format";
import * as statementFormat from "./statement-format";
import * as statementGroupsModule from "./statement-groups";
import * as moneyCopy from "../i18n/lanes/brand-v3-money";
import * as closeCopy from "../i18n/lanes/brand-v3-close";
import * as money from "./money";
import { monthLabel } from "../components/v3/m/month-close";
import * as listFormat from "../components/v3/m/wide-list-format";
import { ConfirmScreenshot } from "../components/v3/m/money/screenshot";
import * as lateCopy from "../i18n/lanes/brand-v3-late-payment";
import { MonthSwitch } from "../components/v3/month-switch";
import * as privacy from "./privacy";
import { LineJoinNotice } from "../components/line-join-notice";
import { resolveStatements } from "./statement-current";
import { firstReportLines } from "./owner-first-report-items";
import type { Session } from "./types";
import type { OwnerReportData } from "./owner-report-v3";

const BASE = "1c8b89a37fa297966ede8e461b4df6a2d12e88d5";
const source = (path: string) => readFileSync(path, "utf8");
const old = (path: string) => execFileSync("git", ["show", `${BASE}:${path}`], { encoding: "utf8" });
const requireHere = createRequire(import.meta.url);
function compile<T = Record<string, React.ComponentType<Record<string, unknown>>>>(code: string, mocks: Record<string, unknown>): T {
  const js = ts.transpileModule(code, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports = {};
  new Function("require", "exports", js)((name: string) => {
    if (name === "next/link") name = "@/components/link"; // Historical source uses the original module.
    if (name in mocks) return mocks[name];
    // These pages are read here as they are without Brand 4.0; its own test draws the 4.0 ones.
    if (/^@\/components\/v4\/(staff-reports|staff-reports-empty|report-preview)$/.test(name)) return {};
    if (name === "@/server/brand-v4") return { pageBrandV4: async () => false };
    if (name === "react" || name === "react/jsx-runtime") return requireHere(name);
    throw new Error(`Unmocked ${name}`);
  }, exports);
  return exports as T;
}
const actor: Session = { kind: "owner", role: null, orgId: "org", liveOrgId: "org", userId: "owner", sessionId: "session", name: "Owner", email: "", locale: "zh-TW", environment: "live", calendar: "gregorian", leaseId: null };
const statementGuard = {
  guardEffectiveSession: async (session: Session, key: string) => {
    assert.equal(key, "stmt.view");
    return session;
  },
};
const row = { versionId: null, versionNo: 1, id: "s1", owner_id: "o", owner_name: "Owner", properties: "A", period_start: "2026-10-01", period_end: "2026-10-31", currency: "TWD", opening: "70000", rent: "1500000", other: "5000", fee: "150000", expenses: "30000", payouts: "20000", closing: "1375000", status: "issued" };
const lines = [{ line_type: "rent", description: "A", amount: "1500000" }, { line_type: "expense", description: "Private Tenant repair", amount: "-30000" }];
const link = { __esModule: true, default: "a" };
// Spec-Change: CALC-1 (hub b4142bfe calc-rows-proposed.md CALC-1/CALC-RPR; CoS 2026-12-10)
// Execute the actual statement formatter while keeping the baseline on the shared formatter.
const docMocks = { "@/components/brand": { BrandImage: () => <span data-testid="logo" /> }, "@/server/format": format, "@/server/statement-format": statementFormat,
  "@/components/v3/m/wide-list-format": listFormat, "@/server/statement-groups": statementGroupsModule, "@/i18n/lanes/brand-v3-settled-report": settledReport };
const document = compile(source("src/components/statement-document.tsx"), docMocks);
// Loaded this way, so that this file also runs, and fails in the tests of the list, on code from before it.
const chargeRows = existsSync("src/server/report-charge-rows.ts") ? requireHere("./report-charge-rows") as typeof import("./report-charge-rows") : undefined;
const previewRows = { "@/server/report-charge-rows": chargeRows, "@/components/statement-document": document, "@/server/statement-groups": statementGroupsModule, "@/server/report-left-over-rules": leftRules, "@/components/v3/m/left-over-note": leftNoteView, "@/server/format": format, "@/server/money": money,
  "@/i18n/lanes/brand-v3-close": closeCopy, "@/components/v3/m/month-close": { monthLabel }, "@/server/owner-report-check": { previewEarlierReport: async () => null },
  "@/i18n/lanes/brand-v3-settled-staff": settledStaff, "@/server/sandbox-data": { displaySampleName: (name: string) => name } };
const pageHeader = compile(source("src/components/ui.tsx"), { "@/i18n/errors": {} });
const pdf = { PdfDownloadButton: (props: Record<string, unknown>) => <button data-href={props.href}>{String(props.label)}</button> };
const ledgerPanel = { OwnerNetLedgerPanel: ({ view }: { view: unknown }) => <div data-testid="ledger">{JSON.stringify(view)}</div> };
const repliesPanel = { OwnerReportReplies: ({ view }: { view: unknown }) => <div data-testid="replies">{JSON.stringify(view)}</div> };
function ui(loader: unknown = async () => { throw new Error("unavailable"); }, panels: Record<string, unknown> = {}) {
  return compile<{
    OwnerReportView: React.ComponentType<{ data: OwnerReportData; locale: i18n.Locale }>;
    OwnerReportLoading: React.ComponentType<{ locale: i18n.Locale }>;
    OwnerReportPage: (props: { session: Session; month: unknown }) => Promise<React.ReactElement>;
  }>(source("src/components/v3/o/report/page.tsx"), {
    "../../month-switch": { MonthSwitch },
    "@/components/link": link, "@/i18n": i18n, "@/i18n/lanes/brand-v3": copy,
    "@/components/statement-document": document, "@/components/pdf-download-button": pdf,
    "@/components/owner-net-ledger-panel": ledgerPanel, "@/components/owner-report-replies": repliesPanel,
    ...panels,
    "@/server/owner-report-v3": { loadOwnerReport: loader },
    "@/components/v3/illustrations": { Illustration },
    "@/i18n/lanes/brand-v3-late-payment": lateCopy, "@/i18n/lanes/brand-v3-money": moneyCopy, "@/server/format": format, "../../m/money/screenshot": { ConfirmScreenshot }, "../../m/wide-list-format": listFormat,
  });
}
function model(overrides: Record<string, unknown> = {}) {
  const reads: string[] = [];
  const queryMocks = {
    listStatements: async (...args: unknown[]) => { assert.equal(args.length, 1); return [row]; },
    ownerStatementPropertyNames: async (_s: Session, ids: string[]) => ids.map(id => ({ id, properties: "A", versionId: null })),
    statementDetail: async (_s: Session, id: string) => { reads.push(id); return { statement: row, lines }; },
    ownerStatementRentSource: async () => ({ count: 1, date: "2026-10-05" }), ownerStatementRentPayments: async () => null, ...overrides,
  };
  const loaded = compile<{
    selectReportMonth: (rows: typeof row[], month: unknown) => { month?: string; previous?: string; next?: string; rows: typeof row[] };
    loadOwnerReport: (session: Session, month: unknown) => Promise<OwnerReportData>;
  }>(source("src/server/owner-report-v3.ts"), {
    "./queries": queryMocks, "./owner-rent-payments": { ownerStatementRentPayments: queryMocks.ownerStatementRentPayments },
    "./owner-first-report-items": { firstReportLines, ownerFirstReportItems: async () => [], ...overrides }, "@/i18n": i18n, "./privacy": privacy,
    "./b086-screenshots": { screenshotsEnabledForOrg: async () => false, screenshotListed: async () => false, ...overrides },
    "./auth": { ownerPrivacy: async () => ({ showName: false }), tenantDisplayNames: async () => ["Private Tenant"] },
    "./owner-net-ledger": { ownerNetLedgerView: async () => null },
    "./owner-net-ledger-presentation": { ledgerPanelView: () => assert.fail("no ledger") },
    "./owner-finance-replies": { ownerTransferHistory: async () => null, reportRepliesView: async () => null },
    "./owner-finance-replies-presentation": { repliesPanelView: () => assert.fail("no replies") },
  });
  return { ...loaded, reads };
}

test("PLT-81-AC4 the owner's report names the company just joined, only for the company that is open", async () => {
  let open = "org";
  const { OwnerJoinedNotice } = compile<{ OwnerJoinedNotice: () => Promise<React.ReactElement | null> }>(source("src/components/owner-joined-notice.tsx"), {
    "next/headers": { cookies: async () => ({ get: (name: string) => name === "joined" ? { value: "org" } : undefined }) },
    "@/lib/cookie-names": { joinedNoticeCookieName: () => "joined" }, "@/server/auth": { ownerPrivacy: async (id: string) => ({ name: `Firm ${id}` }) },
    "@/server/session": { getSession: async () => ({ ...actor, orgId: open }) }, "./line-join-notice": { LineJoinNotice },
  });
  assert.match(renderToStaticMarkup((await OwnerJoinedNotice())!), /role="status"[^>]*>已加入Firm org/);
  open = "other";
  assert.equal(await OwnerJoinedNotice(), null);
});

test("O-RPT / OWN-27-AC4 / OWN-02: OFF list and detail preserve the pinned owner shell with the v1 PDF pin and identity", async () => {
  for (const locale of ["zh-TW", "en"] as const) for (const v2 of [false, true]) for (const rent of ["0", "1500000", "-100000"]) for (const empty of [false, true]) {
    const detail = empty ? null : { statement: { ...row, rent }, lines };
    const mocks = {
      "react": React, "@/components/link": link, "next/navigation": { notFound: () => { throw new Error("404"); }, redirect: () => assert.fail("OFF redirect") },
      "@/i18n": i18n, "@/i18n/lanes/brand-v3": copy, "@/server/format": format, "@/server/statement-format": statementFormat, "@/server/consent-gate": { requireCurrentConsent: async () => {} },
      "@/server/session": { getSession: async () => ({ ...actor, locale }) },
      "@/server/b017-custom-role-governance": statementGuard,
      "@/server/brand-v2": { brandV2EnabledForOrg: async () => v2 }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => false },
      "@/components/v3/o/report/page": { OwnerReportPage: () => assert.fail("OFF v3"), OwnerReportLoading: () => assert.fail("OFF loading") },
      "@/components/owner-joined-notice": { OwnerJoinedNotice: () => assert.fail("OFF joined") },
      "@/components/v4/owner-report": {}, "@/server/brand-v4": { pageBrandV4: async () => false },
      "@/server/queries": { listStatements: async () => empty ? [] : [{ ...row, rent }], statementDetail: async () => detail },
      "@/server/auth": { ownerPrivacy: async () => ({ showName: false }), tenantDisplayNames: async () => ["Private Tenant"] },
      "@/server/privacy": privacy, "@/components/pdf-download-button": pdf, "@/components/statement-document": document,
      "@/server/owner-net-ledger": { ownerNetLedgerView: async () => ({ versions: [] }) },
      "@/server/owner-net-ledger-presentation": { ledgerPanelView: () => ({ original: true }) },
      "@/components/owner-net-ledger-panel": ledgerPanel, "@/components/owner-report-replies": repliesPanel,
      "@/server/owner-finance-replies": { ownerTransferHistory: async () => [], reportRepliesView: async () => ({ latestVersionId: null }) },
      "@/server/owner-finance-replies-presentation": { repliesPanelView: () => ({ original: true }) },
    };
    for (const path of ["src/app/o/statements/page.tsx", "src/app/o/statements/[id]/page.tsx"]) {
      type Page = { default: (p: unknown) => Promise<React.ReactNode> };
      const before = compile<Page>(old(path), { ...mocks, "@/components/statement-document": compile(old("src/components/statement-document.tsx"), docMocks) }).default;
      const after = compile<Page>(source(path), mocks).default;
      const props = { params: Promise.resolve({ id: row.id }), searchParams: Promise.resolve({ month: "invalid" }) };
      if (empty && path.includes("[id]")) { await assert.rejects(before(props), /404/); await assert.rejects(after(props), /404/); }
      else assert.equal(renderToStaticMarkup(await after(props)), renderToStaticMarkup(await before(props))
        .replace('data-testid="statement-document"', 'data-testid="statement-document" data-version-id="base" data-version-no="1"')
        .replace('/api/pdf/statements/s1"', '/api/pdf/statements/s1?version=base"'), `${path}/${locale}/${v2}/${rent}/${empty}`);
    }
  }
});

test("O-RPT: latest default, invalid/absent/array months and nearest issued navigation across gaps and years", () => {
  const { selectReportMonth } = model();
  const rows = [row, { ...row, id: "old", period_start: "2025-12-01" }, { ...row, id: "middle", period_start: "2026-07-01" }, { ...row, id: "draft", period_start: "2027-01-01", status: "draft" }];
  for (const value of [undefined, "", "2026-13", "2026-7", "2026-09", ["2026-07"], "2026-10&x=1"]) {
    const selected = selectReportMonth(rows, value);
    assert.equal(selected.month, "2026-10"); assert.equal(selected.previous, "2026-07"); assert.equal(selected.next, undefined);
  }
  const middle = selectReportMonth(rows, "2026-07"); assert.equal(middle.previous, "2025-12"); assert.equal(middle.next, "2026-10");
  assert.equal(selectReportMonth(rows, "2025-12").previous, undefined);
  assert.equal(selectReportMonth([], undefined).month, undefined);
});

test("O-RPT / OWN-27-AC4: payment month switch, issued neighbours across years and fixed empty slots", async () => {
  const { OwnerReportView } = ui();
  const nav = async (...neighbours: string[]) => {
    const rows = ["2026-12", ...neighbours].map(month => ({ ...row, id: month, period_start: month + "-01" }));
    const data = await model({ listStatements: async () => rows }).loadOwnerReport(actor, "2026-12");
    const html = renderToStaticMarkup(<OwnerReportView data={data} locale="zh-TW" />);
    const control = html.match(/<nav class="v3-money-month"[^>]*>(.*?)<\/nav>/);
    assert.ok(control);
    return control[1];
  };
  const both = await nav("2026-10", "2027-01");
  assert.equal(both.replace(/<[^>]+>/g, ""), "‹12 月›");
  assert.match(both, /href="\/o\/statements\?month=2026-10"/);
  assert.match(both, /href="\/o\/statements\?month=2027-01"/);
  assert.match(await nav("2026-10"), /‹<\/a><span>12 月<\/span><span aria-hidden="true"><\/span>$/);
  assert.match(await nav("2027-01"), /^<span aria-hidden="true"><\/span><span>12 月<\/span><a [^>]+>›/);
  const only = await nav();
  assert.doesNotMatch(only, /<a\b|‹|›/);
  assert.equal((only.match(/aria-hidden="true"/g) ?? []).length, 2);
  // WebKit excludes a flex-basis-only spacer from the switch's intrinsic width.
  assert.match(source("public/brand/v3/money.css"), /\.v3-money-month \[aria-hidden="true"\] *\{[^}]*width: 44px/);
});

test("O-RPT / OWN-02: every issued statement in the month, ordered property then currency", async () => {
  const rows = [{ ...row, id: "b", properties: "B" }, { ...row, id: "usd", currency: "USD" }, row, { ...row, id: "void", status: "void" }];
  const m = model({
    listStatements: async () => [...rows, { ...row, id: "historical", period_start: "2025-12-01" }],
    ownerStatementPropertyNames: async (_s: Session, ids: string[]) => {
      assert.deepEqual([...ids].sort(), ["b", "s1", "usd"]);
      return rows.filter(r => ids.includes(r.id)).map(r => ({ id: r.id, properties: r.properties, versionId: null }));
    },
  });
  const data = await m.loadOwnerReport(actor, "2026-10");
  assert.deepEqual(data.reports.map(r => r.id), ["s1", "usd", "b"]);
  assert.deepEqual(m.reads, ["s1", "usd", "b"]);
  assert.equal(data.previous, "2025-12");
});

test("O-RPT / OWN-27-AC4 / OWN-02 / OWN-21: original document figures and lines, privacy retained; no invented one-off section", async () => {
  for (const locale of ["zh-TW", "en"] as const) {
    const data = await model().loadOwnerReport({ ...actor, locale }, undefined);
    const { OwnerReportView } = ui();
    const html = renderToStaticMarkup(<OwnerReportView data={data} locale={locale} />);
    const Document = document.StatementDocument;
    const expected = renderToStaticMarkup(<Document v2 headings t={i18n.makeT(locale)} locale={locale} row={row} lines={data.reports[0].lines} note={<p className="small">{i18n.makeT(locale)("i_actor")}</p>} />);
    for (const id of ["statement-opening", "statement-rent", "statement-fee", "statement-payouts", "statement-net", "statement-closing", "statement-formula", "statement-line", "statement-line-amount"]) {
      const matches = (text: string) => [...text.matchAll(new RegExp(`data-testid="${id}"[^>]*>(.*?)</(?:td|p)>`, "g"))].map(m => m[1]);
      assert.deepEqual(matches(html), matches(expected), id); assert.ok(matches(expected).length, id);
    }
    assert.doesNotMatch(html, /Private Tenant|一次性費用|data-v3-illustration|owner-report-empty/);
    assert.match(html, new RegExp(copy.brandV3OwnerReportCopy(locale).note.replaceAll(".", "\\.")));
    assert.match(html, /data-href="\/api\/pdf\/statements\/s1\?version=base"/);
  }
});

test("O-RPT-SRC / D14: disclosure only within rent; hidden on unavailable or incomplete provenance", async () => {
  const { OwnerReportView } = ui();
  for (const read of [async () => ({ count: 2, date: "2026-10-05" }), async () => null, async () => { throw new Error("source unavailable"); }]) {
    const data = await model({ ownerStatementRentSource: read }).loadOwnerReport(actor, undefined);
    const html = renderToStaticMarkup(<OwnerReportView data={data} locale="zh-TW" />);
    if (data.reports[0].source) {
      assert.equal((html.match(/查來源/g) ?? []).length, 1);
      // Spec-Change: MGT-213-AC1 (adopted 2026-12-22) — the sum's line has the name of the heading below it, 「租金」.
      assert.match(html, /<td>租金<details[^>]*data-testid="report-rent-source"/);
      assert.match(html, /2 筆已確認的繳款・2026-10-05/);
    } else assert.doesNotMatch(html, /查來源|report-rent-source/);
    assert.match(html, /statement-rent/);
  }
});

test("O-RPT-EMPTY: approved heading and drawing 19 only, including draft/void-only histories", async () => {
  for (const locale of ["zh-TW", "en"] as const) for (const rows of [[], [{ ...row, status: "draft" }, { ...row, id: "void", status: "void" }]]) {
    const { loadOwnerReport } = model({ listStatements: async () => rows,
      ownerStatementPropertyNames: async () => assert.fail("no issued report has no property query"),
      statementDetail: async () => assert.fail("no issued report has no detail query"),
    });
    const { OwnerReportPage } = ui(loadOwnerReport);
    const html = renderToStaticMarkup(await OwnerReportPage({ session: { ...actor, locale }, month: "2026-10" }));
    assert.match(html, /data-testid="owner-report-empty"/);
    assert.match(html, /data-v3-illustration="19"/);
    assert.match(html, /aria-hidden="true" focusable="false"/);
    // Spec-Change: copy audit E7
    assert.match(html, new RegExp(`<h2>${locale === "en" ? "No owner statements yet" : "尚無月報"}</h2>`));
    assert.match(html, /d="M47 67l39 23 39-23"/);
    // MF-03 S9 sentence (CoS 2026-12-05): exactly one paragraph, the approved supporting sentence.
    assert.equal(html.match(/<p\b/g)?.length, 1);
    assert.match(html, new RegExp(`<p>${locale === "en" ? "After the first month ends, rent, management fees and company-advanced costs will appear here." : "第一個月結束後，此處會顯示租金、管理費和公司代墊的明細。"}</p>`));
    assert.doesNotMatch(html.replace(/<p>[^<]*<\/p>/, ""), /<p\b|<a\b|<button\b|<nav\b|<article\b|<details\b|statement-document|report-month|report-rent-source|owner-report-(loading|error)|data-testid="(ledger|replies)"|aria-busy|role="alert"/);
  }
});

test("O-STATES: blank loading and in-place error never show the empty state", async () => {
  const { OwnerReportLoading, OwnerReportPage } = ui();
  const loading = renderToStaticMarkup(<OwnerReportLoading locale="zh-TW" />);
  assert.match(loading, /aria-busy="true"/); assert.doesNotMatch(loading, /NT\$|0 件|statement-rent/);
  const failure = renderToStaticMarkup(await OwnerReportPage({ session: actor, month: "2026-10" }));
  assert.match(failure, /目前無法載入，請再試一次。/); assert.match(failure, /href="\/o\/statements\?month=2026-10"[^>]*>再試一次/);
  assert.doesNotMatch(failure, /statement-document|NT\$|btn pri/);
  // Spec-Change: copy audit E7
  for (const html of [loading, failure]) assert.doesNotMatch(html, /data-v3-illustration|owner-report-empty|尚無月報|No owner statements yet|第一個月結束後|After the first month ends/);
});

test("O-RPT / OWN-02: removed authority after listing produces error without partial figures", async () => {
  const { loadOwnerReport } = model({ statementDetail: async () => null });
  await assert.rejects(loadOwnerReport(actor, undefined), /Report unavailable/);
  const { OwnerReportPage } = ui(loadOwnerReport);
  const html = renderToStaticMarkup(await OwnerReportPage({ session: actor, month: undefined }));
  assert.match(html, /owner-report-error/); assert.doesNotMatch(html, /statement-rent/);
});

test("O-RPT: ON list resolves required searchParams and streams blank loading; detail redirects only authorized issued ids", async () => {
  const calls: string[] = [];
  const mocks = {
    "react": React, "@/components/link": link, "@/i18n": i18n, "@/i18n/lanes/brand-v3": copy, "@/server/format": format, "@/server/statement-format": statementFormat,
    "@/server/consent-gate": { requireCurrentConsent: async () => { calls.push("consent"); } },
    "@/server/session": { getSession: async () => actor }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => true },
    "@/server/b017-custom-role-governance": statementGuard,
    "@/server/brand-v2": { brandV2EnabledForOrg: async () => true },
    "@/components/v3/o/report/page": { OwnerReportPage: (p: { month: string }) => <div data-month={p.month} />, OwnerReportLoading: () => <div aria-busy="true" /> },
    "@/components/owner-joined-notice": { OwnerJoinedNotice: () => <p data-joined="" /> },
    "@/components/v4/owner-report": {}, "@/server/brand-v4": { pageBrandV4: async () => false },
    "@/server/queries": { listStatements: async () => assert.fail("ON legacy list"), statementDetail: async (_s: Session, id: string) => id === "allowed" ? { statement: row, lines } : null },
    "next/navigation": { redirect: (url: string) => { throw new Error(`REDIRECT ${url}`); }, notFound: () => { throw new Error("404"); } },
    "@/server/auth": { ownerPrivacy: async () => assert.fail("read after redirect") }, "@/server/privacy": privacy,
    "@/components/pdf-download-button": pdf, "@/components/statement-document": document,
    "@/components/owner-net-ledger-panel": ledgerPanel, "@/server/owner-net-ledger": {}, "@/server/owner-net-ledger-presentation": {},
    "@/components/owner-report-replies": repliesPanel, "@/server/owner-finance-replies": {}, "@/server/owner-finance-replies-presentation": {},
  };
  type Page = { default: (p: unknown) => Promise<React.ReactNode> };
  const list = compile<Page>(source("src/app/o/statements/page.tsx"), mocks).default;
  const html = renderToStaticMarkup(await list({ searchParams: Promise.resolve({ month: "2026-07" }) }));
  assert.match(html, /data-month="2026-07"/);
  assert.match(html, /<p data-joined=""><\/p><div data-month/); // PLT-81-AC4: the line about joining comes first.
  const detail = compile<Page>(source("src/app/o/statements/[id]/page.tsx"), mocks).default;
  await assert.rejects(detail({ params: Promise.resolve({ id: "allowed" }) }), /REDIRECT \/o\/statements\?month=2026-10/);
  await assert.rejects(detail({ params: Promise.resolve({ id: "foreign" }) }), /^Error: 404$/);
  assert.equal(calls.length, 3);
  // Layout and page can run concurrently. Even a staff member with stmt.view
  // must not enter the owner page's statement or tenant-privacy readers.
  const staffDetail = compile<Page>(source("src/app/o/statements/[id]/page.tsx"), {
    ...mocks, "@/server/session": { getSession: async () => ({ ...actor, kind: "staff", role: "manager" }) },
    "@/server/queries": { statementDetail: async () => assert.fail("non-owner statement read") },
  }).default;
  await assert.rejects(staffDetail({ params: Promise.resolve({ id: "allowed" }) }), /^Error: 404$/);
});

// Spec-Change: screens.md R1-STMT-ONE. Monetary and provenance SQL moved
// into one scoped projection. Exercise the TS bindings and pin the SQL below.
function queryReaders(result: unknown) {
  const text = source("src/server/queries.ts");
  const list = text.slice(text.indexOf("export async function listStatements"), text.indexOf("export type RosterRow"));
  const properties = text.slice(text.indexOf("export async function ownerStatementPropertyNames"), text.indexOf("export async function listTicketProperties"));
  const reader = paymentReader(result);
  const calls: unknown[][] = [];
  const deps = {
    guardEffectiveSession: async (s: Session) => s, admitCustomRead: async () => {}, resolveStatements,
    ownerRentAttribution: reader.ownerRentAttribution,
    requireOrgScope: (s: Session) => ({ orgId: s.orgId, environment: s.environment }),
    tx: async (user: string, fn: (client: object) => unknown, org: unknown, options: unknown) => {
      assert.equal(user, actor.userId);
      assert.deepEqual(org, { orgId: actor.orgId, environment: actor.environment });
      assert.deepEqual(options, { isolation: "repeatable read", readOnly: true });
      return fn({ query: (sql: string, params: unknown[]) => {
        assert.match(sql, /app.statement_document/);
        assert.match(sql, /WHERE s.org_id=\$1/);
        assert.doesNotMatch(sql, /rent_received_minor|closing_balance_minor|owner_statement_lines/);
        calls.push(params); return { rows: [] };
      } });
    },
    withEffectiveReadAuthority: async (_client: unknown, _session: Session, key: string, fn: () => unknown) => {
      assert.equal(key, "stmt.view"); return fn();
    },
  };
  const imports = `import { ${Object.keys(deps).join(",")} } from "test-deps";\n`;
  return { reader, calls, ...compile<{ listStatements: (s: Session) => Promise<unknown>; ownerStatementPropertyNames: (s: Session, ids: string[]) => Promise<unknown>; ownerStatementRentSource: (s: Session, id: string) => Promise<unknown> }>(imports + list + properties, { "test-deps": deps }) };
}

test("O-RPT-SRC / OWN-02: bound owner SQL, B-017 guard, same scope, read-only snapshot; incomplete sources hidden", async () => {
  const valid = { count: 2, date: "2026-10-05", payments: [{},{}] };
  for (const result of [null, { unavailable: true }, { ...valid, count: 0 }, { ...valid, count: 9007199254740992 }, valid]) {
    const r = queryReaders(result);
    assert.deepEqual(await r.ownerStatementRentSource(actor, "statement-id"), result === valid ? { count: 2, date: valid.date } : null);
    assert.deepEqual(r.reader.calls[0].params, ["statement-id", actor.orgId, actor.sessionId]);
    assert.deepEqual(r.reader.events, [["guard", actor, "stmt.view"], ["tx", actor.userId,
      { orgId: actor.orgId, environment: actor.environment }, { isolation: "repeatable read", readOnly: true }], ["authority", "stmt.view"]]);
  }
  const denied = queryReaders(null);
  assert.equal(await denied.ownerStatementRentSource({ ...actor, kind: "staff" }, "id"), null);
  assert.equal(denied.reader.calls.length, 0);
});

test("O-RPT / OWN-02: month property lookup stays bounded, owner-scoped and read-only", async () => {
  const reader = queryReaders(null);
  await reader.listStatements(actor);
  const ids = Array.from({ length: 205 }, (_, i) => `statement-${i}`);
  await reader.ownerStatementPropertyNames(actor, [...ids, ids[0]]);
  assert.equal(reader.calls.length, 4);
  assert.deepEqual(reader.calls[0], [actor.orgId, "owner", actor.sessionId, "list", null, null]);
  for (let i = 1; i <= 3; i++) {
    assert.deepEqual(reader.calls[i], [actor.orgId, "owner", actor.sessionId, "detail", ids.slice((i - 1) * 100, i * 100), null]);
  }
  const noQuery = queryReaders(null);
  assert.deepEqual(await noQuery.ownerStatementPropertyNames(actor, []), []);
  assert.deepEqual(await noQuery.ownerStatementPropertyNames({ ...actor, kind: "staff" }, ids), []);
  assert.equal(noQuery.calls.length, 0);
});

test("O-RPT / O-STATES: CSS stays v3-scoped, token colors, 44px targets, no filled primary", () => {
  const css = source("public/brand/v3/theme.css").split("/* Batch 2 O-RPT:")[1];
  const tree = postcss.parse(css.slice(css.indexOf("*/") + 2));
  tree.walkRules(rule => { for (const selector of rule.selectors) assert.ok(selector.startsWith('html[data-brand="v2"][data-brand-v3] .v3-owner-report')); });
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b|rgb\(|gradient\(/i);
  assert.match(css, /min-width: 44px; min-height: 44px/);
  assert.match(css, /\.btn:hover \{ background: var\(--c-surface\)/);
  const first = listSuite("unit")[0].files;
  assert.ok(first.includes("src/server/owner-report-v3.test.tsx"));
});

test("MGT-156-AC5 / R10-OWN-SHOT: confirmed lines; only eligible screenshots, flag OFF no button, lookup failure isolated", async () => {
  const payments = [
    { paymentId: "p1", date: "2026-11-12", amountMinor: "1200000", currency: "TWD", fromTenantReport: true },
    { paymentId: "p2", date: "2026-11-13", amountMinor: "100000", currency: "TWD", fromTenantReport: true },
    { paymentId: "p3", date: "2026-11-14", amountMinor: "200000", currency: "TWD", fromTenantReport: false },
    { paymentId: "p4", date: "2026-11-15", amountMinor: "300000", currency: "TWD", fromTenantReport: true },
  ];
  const { OwnerReportView } = ui();
  for (const on of [false, true]) {
    const calls: unknown[] = [];
    const data = await model({
      ownerStatementRentPayments: async () => payments,
      screenshotsEnabledForOrg: async (org: string) => { assert.equal(org, actor.orgId); return on; },
      screenshotListed: async (s: Session, id: string, _deps: unknown, statement: string) => {
        calls.push([s, id, statement]);
        if (id === "p4") throw new Error("lookup failed");
        return id === "p1";
      },
    }).loadOwnerReport(actor, undefined);
    const html = renderToStaticMarkup(<OwnerReportView data={data} locale="zh-TW" />);
    assert.match(html, /11\/12・<span class="num">NT\$12,000<\/span>・租客回報/);
    assert.equal((html.match(/data-testid="report-rent-payment"/g) ?? []).length, 4);
    assert.equal((html.match(/租客回報/g) ?? []).length, 3);
    assert.equal((html.match(/看轉帳截圖/g) ?? []).length, on ? 1 : 0);
    assert.deepEqual(calls, on ? ["p1", "p2", "p4"].map(id => [actor, id, row.id]) : []);
    assert.deepEqual(data.reports[0].rentPayments.map(p => p.hasScreenshot), [on, false, false, false]);
    assert.doesNotMatch(html, /<img[^>]*payment-report-screenshots/);
  }
});

test("MGT-200-AC2: a payment of a settled month keeps its date and says why it is in this report", async () => {
  const { OwnerReportView } = ui();
  const payment = { amountMinor: "100000", currency: "TWD", fromTenantReport: false };
  const show = async (days: string[], locale: i18n.Locale) => renderToStaticMarkup(<OwnerReportView locale={locale} data={await model({
    ownerStatementRentPayments: async () => days.map((date, n) => ({ ...payment, paymentId: `p${n}`, date })) }).loadOwnerReport(actor, undefined)} />);
  const lines = (html: string) => [...html.matchAll(/data-testid="report-late-payment">([^<]*)</g)].map(m => m[1]);
  const html = await show(["2026-09-30", "2026-10-01", "2025-12-31"], "zh-TW");
  assert.match(html, /9\/30・<span class="num">NT\$1,000<\/span>/);
  assert.deepEqual(lines(html), ["9 月已結算，因此計入本月報表。", "2025 年 12 月已結算，因此計入本月報表。"]);
  assert.deepEqual(lines(await show(["2026-09-30"], "en")), ["September was already settled, so it is included in this report."]);
});

test("MGT-200-AC7: what is dated before the first report says so, for a payment and an expense; without the answer the report still stands", async () => {
  const { OwnerReportView } = ui();
  const expense = { line_type: "expense", description: "Synthetic repair", amount: "30000" };
  const show = async (ownerFirstReportItems: () => Promise<unknown>) => renderToStaticMarkup(<OwnerReportView locale="zh-TW" data={await model({ ownerFirstReportItems,
    statementDetail: async () => ({ statement: row, lines: [...lines, expense] }),
    ownerStatementRentPayments: async () => [{ paymentId: "p0", date: "2026-09-28", amountMinor: "100000", currency: "TWD", fromTenantReport: false }] }).loadOwnerReport(actor, undefined)} />);
  const html = await show(async () => [{ payment: "p0", text: null, amount: "100000" }, { payment: null, text: "Synthetic repair", amount: "30000" }]);
  assert.match(html, /data-testid="report-late-payment">此筆日期早於第一份報表，因此計入本月報表。</);
  assert.match(html, /data-testid="statement-line">Synthetic repair<p class="small muted" data-testid="statement-line-under">此筆日期早於第一份報表，因此計入本月報表。</);
  assert.equal(html.match(/statement-line-under/g)?.length, 1);
  const plain = await show(async () => { throw new Error("Synthetic"); });
  assert.match(plain, /Synthetic repair/); assert.doesNotMatch(plain, /第一份報表/);
});

test("MGT-156-AC5: screenshot presence capped at 50 per statement, one warning; no provenance means no lookup", async t => {
  const logs = t.mock.method(console, "warn", () => {});
  const payments = Array.from({ length: 53 }, (_, i) => ({
    paymentId: String(i), date: "2026-11-12", amountMinor: "100", currency: "TWD", fromTenantReport: true,
  }));
  const seen: string[] = [];
  const data = await model({
    screenshotsEnabledForOrg: async () => true,
    ownerStatementRentPayments: async () => payments,
    screenshotListed: async (_s: Session, id: string) => { seen.push(id); return true; },
  }).loadOwnerReport(actor, undefined);
  assert.deepEqual(seen, payments.slice(0, 50).map(p => p.paymentId));
  assert.equal(data.reports[0].rentPayments.filter(p => p.hasScreenshot).length, 50);
  assert.equal(logs.mock.callCount(), 1);
  const none = await model({
    ownerStatementRentSource: async () => null,
    ownerStatementRentPayments: async () => assert.fail("no complete provenance"),
    screenshotListed: async () => assert.fail("no lookup"),
    screenshotsEnabledForOrg: async () => true,
  }).loadOwnerReport(actor, undefined);
  assert.deepEqual(none.reports[0].rentPayments, []);
});

// MGT-156-AC5: the list reader lives in owner-rent-payments.ts so queries.ts stays pinned to its reviewed edits.
function paymentReader(result: unknown) {
  const calls: Array<{ sql: string; params: unknown }> = []; const events: unknown[] = [];
  const mod = compile<{ ownerRentAttribution: (s: Session, id: string) => Promise<unknown>; ownerStatementRentPayments: (s: Session, id: string) => Promise<unknown> }>(source("src/server/owner-rent-payments.ts"), {
    "@/server/b017-custom-role-governance": {
      guardEffectiveSession: async (s: Session, key: string) => { events.push(["guard", s, key]); return s; },
      withEffectiveReadAuthority: async (_c: unknown, _s: Session, key: string, fn: () => unknown) => { events.push(["authority", key]); return fn(); },
    },
    "./db": {
      tx: async (user: string, fn: (client: object) => unknown, org: unknown, options: unknown) => { events.push(["tx", user, org, options]); return fn({}); },
      maybe: async (_client: unknown, sql: string, params: unknown) => { calls.push({ sql, params }); return { doc: result }; },
    },
    "./org-guard": { requireOrgScope: (s: Session) => ({ orgId: s.orgId, environment: s.environment }) },
  });
  return { calls, events, ...mod };
}

test("MGT-156-AC5: summary, payment list and B086 share the same scoped attribution and completeness check", () => {
  const sql = source("supabase/migrations/20261231130000_stmt_v1b_version_details.sql");
  assert.match(source("src/server/queries.ts"), /await ownerRentAttribution\(session, id, versionId\)/);
  assert.match(source("src/server/owner-rent-payments.ts"), /await ownerRentAttribution\(session, id, versionId\)/);
  assert.ok(sql.includes("app.statement_document(p_statement,'owner',p_session,'rent')"));
  for (const fragment of ["p.ledger_transaction_id=sl.ledger_transaction_id", "p.status='confirmed'", "NOT p.is_deposit",
    "p.id=sl.payment_id", "sum(amount_minor)=(m->>'company_rent_minor')", "count(DISTINCT payment_id)", "max(confirmed_at)",
    "p.updated_at<=cutoff", "s.issued_at ELSE v.created_at", "sum(sl.amount_minor) OVER (PARTITION BY p.id)",
    "attributed_minor>0 AND attributed_minor<=payment_amount", "count(*)=count(DISTINCT line_id)", "p.confirmed_at<=cutoff",
    "p.paid_on BETWEEN s.period_start AND s.period_end", "p.currency=s.currency", "p.property_id=sl.property_id",
    "c.user_id=actor AND c.is_owner AND c.archived_at IS NULL", "po.property_id=prop.id", "po.effective_from<=scope_day",
    "l.line_type='rent'", "r.collector='company' AND r.rent<>0", "'date',q.paid_on", "'fromTenantReport',q.source='tenant_portal'"]) {
    assert.ok(sql.includes(fragment), fragment);
  }
});

test("MGT-156-AC5: list reader returns raw paid date and precise minor amount, only with complete provenance", async () => {
  const payments = [{ paymentId: "p", date: "2026-11-12", amountMinor: "1200000", currency: "TWD", fromTenantReport: true }];
  const value = { count: 1, date: "2026-11-13", payments };
  const reader = paymentReader(value);
  assert.deepEqual(await reader.ownerStatementRentPayments(actor, "statement-id"), payments);
  assert.deepEqual(reader.calls[0].params, ["statement-id", actor.orgId, actor.sessionId]);
  assert.ok(reader.calls[0].sql.includes("app.statement_document(s.id,'owner',$3,'rent')"));
  assert.deepEqual(reader.events[0], ["guard", actor, "stmt.view"]);
  assert.deepEqual(reader.events[1], ["tx", actor.userId, { orgId: actor.orgId, environment: actor.environment }, { isolation: "repeatable read", readOnly: true }]);
  for (const result of [null, { unavailable: true }, { ...value, date: null }, { ...value, count: 2 }, { ...value, payments: null }]) {
    assert.equal(await paymentReader(result).ownerStatementRentPayments(actor, "statement-id"), null);
  }
  const denied = paymentReader(value);
  assert.equal(await denied.ownerStatementRentPayments({ ...actor, kind: "staff" }, "statement-id"), null);
  assert.equal(denied.calls.length, 0);
});

test("MGT-156-AC5: screenshot metadata gateway uses owner statement pin; tenant and staff views unchanged", async () => {
  const uuid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const statement = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const session = { ...actor, orgId: uuid, liveOrgId: uuid, userId: uuid, sessionId: uuid };
  const calls: unknown[][] = [];
  const { screenshotListed } = compile<{
    screenshotListed: (s: Session, id: string, deps?: object, statementId?: string) => Promise<boolean>;
  }>(source("src/server/b086-screenshots.ts"), {
    "./line/owner-report-kick": { scheduleOwnerReportKick: () => assert.fail("metadata reads must never schedule an OPR push") },
    "./b017-custom-role-governance": { guardEffectiveSession: async (s: Session) => s },
    "./brand-v2": { brandV2Enabled: () => true },
    "./db": { svc: async (_user: string, fn: (c: unknown) => unknown) => fn({
      query: async (sql: string, args: unknown[]) => {
        if (sql.includes("app.b086_read")) calls.push(args);
        return { rows: [{ result: { path: `org/${uuid}/payment-reports/${uuid}/sealed`, mime: "image/png", size: 9, sha256: "a".repeat(64) } }] };
      },
    }) },
    "./errors": { FlowError: Error },
    "./repair-rules": { isUuid: (v: string) => v === uuid || v === statement },
    "./b086-storage": { screenshotMeta: () => {} },
    "./paid-date": { assertPaidOn: () => assert.fail("metadata reads never check a payment date") },
  });
  assert.equal(await screenshotListed(session, uuid), false);
  assert.deepEqual(calls, []);
  for (const [kind, view] of [["owner", "owner"], ["tenant", "own"], ["staff", "history"]] as const) {
    assert.equal(await screenshotListed({ ...session, kind }, uuid, {}, statement), true);
    assert.deepEqual(calls.at(-1), [uuid, uuid, "live", uuid, kind, uuid, view, kind === "owner" ? statement : null, true]);
  }
});

async function renderPreview(input: typeof row & { directRent: string }, locale: i18n.Locale, prepay = "0", payments: unknown[] = [], v3 = false, baseline = false) {
  const ownerId = "00000000-0000-4000-8000-000000000011";
  const path = "src/app/m/statements/preview/page.tsx";
  const code = baseline ? execFileSync("git", ["show", `092dbc28:${path}`], { encoding: "utf8" }) : source(path);
  const Preview = compile<{ default: (props: unknown) => Promise<React.ReactNode> }>(code, {
    "@/components/link": link, "next/navigation": { redirect: () => assert.fail("unexpected redirect") },
    "@/i18n": i18n, "@/i18n/lanes/brand-v3": copy, "@/i18n/billing-preview": billingPreview, ...previewRows, "@/i18n/lanes/brand-v3-owner-fee": ownerFee,
    "@/server/brand-v3": { brandV3EnabledForOrg: async () => v3 },
    "@/server/statement-format": statementFormat, "@/server/consent-gate": { requireCurrentConsent: async () => {} },
    "@/server/session": { getSession: async () => ({...actor, locale}) },
    "@/server/perms": {can: () => false},
    "@/components/ui": {PageHeader: () => null}, "@/components/dialogs": {PreviewGenerateForm: () => null},
    "@/server/queries": {statementRoster: async () => [{owner_id:ownerId,period_start:"2026-10-01"}]},
    "@/server/statement-preview": {statementPreview: async () => ({
      ...input, start:input.period_start, end:input.period_end, directRent:BigInt(input.directRent), payouts:BigInt(input.payouts),
      fee:BigInt(input.fee), feeOffset:{assessed:BigInt(0),applied:BigInt(0),open:BigInt(0)}, rule:null, expenses:[], left:null, expenseTotal:BigInt(input.expenses), netInput:{prepayDraws:BigInt(prepay)}, propertyAmounts:[],payments,
    })},
  }).default;
  return renderToStaticMarkup(await Preview({searchParams:Promise.resolve({owner:ownerId,month:"2026-10"})}));
}

// Spec-Change: Design 2026-12-10 R1-STMT :149/:150/:209
test("CALC-1b / MGT-60-AC3: preview, issued document, owner report, B014 and PDF share the approved labels", async () => {
  const directRow = { ...row, opening: "0", rent: "20000", directRent: "10000", other: "0", fee: "0", expenses: "0", payouts: "5000", closing: "15000" };
  for (const locale of ["zh-TW", "en"] as const) {
    const t = i18n.makeT(locale);
    const directLabel = locale === "zh-TW" ? "屋主直收" : "Rent paid directly to the owner (shown only)";
    const payoutLabel = locale === "zh-TW" ? "公司已匯給屋主" : "Recorded company-to-owner transfers";
    const fmt = (value: string) => statementFormat.statementSignedMoney(value, directRow.currency, locale);
    const Document = document.StatementDocument;
    const html = renderToStaticMarkup(<Document t={t} locale={locale} row={directRow} />);
    assert.ok(html.includes(`<td>${directLabel}</td><td class="num" data-testid="statement-direct-rent">${fmt("10000")}</td>`));
    assert.ok(html.includes(`<td>${payoutLabel}</td><td class="num" data-testid="statement-payouts">${fmt("5000")}</td>`));
    assert.ok(html.includes(`data-testid="statement-closing">${fmt("15000")}</td>`));
    for (const oldAmount of [null, "0"]) {
      const oldDocument = renderToStaticMarkup(<Document t={t} locale={locale} row={{...directRow, directRent:oldAmount}} />);
      assert.doesNotMatch(oldDocument, /statement-direct-rent/);
    }
    const report = await model({statementDetail: async () => ({statement:directRow,lines:[]})})
      .loadOwnerReport({...actor,locale}, undefined);
    const { OwnerReportView } = ui();
    const ownerHtml = renderToStaticMarkup(<OwnerReportView data={report} locale={locale} />);
    assert.ok(ownerHtml.includes(directLabel));
    assert.ok(ownerHtml.includes(payoutLabel));
    const preview = await renderPreview(directRow, locale);
    assert.ok(preview.includes(`<dt>${directLabel}</dt><dd>${fmt("10000")}</dd>`));
    // Spec-Change: MGT-213-AC6 (2026-12-24) — what the company transferred is deducted, so it has a minus sign.
    assert.ok(preview.includes(`<dt>${payoutLabel}</dt><dd>${fmt("-5000")}</dd>`));
    const pdfDoc = buildStatementPdf({...directRow,orgId:"org",ownerName:"Owner",periodStart:"2026-10-01",
      periodEnd:"2026-10-31",lines:[],addresses:[],audience:"owner"},locale,"gregorian",t);
    const pdfRows = pdfDoc.blocks.flatMap(block => block.kind === "rows" ? block.rows : []);
    assert.deepEqual(pdfRows.find(line => line.label === directLabel),{label:directLabel,value:fmt("10000")});
    assert.deepEqual(pdfRows.find(line => line.label === payoutLabel),{label:payoutLabel,value:fmt("5000")});
    assert.equal(pdfRows.find(line => line.label === t("i_stmt_closing"))?.value,fmt("15000"));
    assert.equal(ownerNetLedgerCopy(locale).lines.direct_rent,directLabel);
    assert.equal(ownerNetLedgerCopy(locale).lines.payouts,payoutLabel);
  }
});

function tableRows(html: string) {
  const table = html.match(/<tbody>([\s\S]*?)<\/tbody>/)?.[1] ?? "";
  return [...table.matchAll(/<tr[^>]*><td>(.*?)<\/td><td[^>]*>(.*?)<\/td><\/tr>/g)]
    .map(([, label, value]) => [label, value.replace(/<[^>]+>/g, "")]);
}

for (const locale of ["zh-TW", "en"] as const) {
  test(`CALC-S3 / MGT-60-AC1, MGT-27: preview, document, O-RPT, PDF and B014 latest/history in ${locale}`, async () => {
    const t = i18n.makeT(locale), Document = document.StatementDocument;
    const labels = locale === "zh-TW"
      ? ["期初", "租金", "代收水電及其他費用", "屋主直收", "管理費", "代墊", "公司已匯給屋主", "應匯（期末）"]
      : ["Opening", "Rent", "Utilities and other charges", "Rent paid directly to the owner (shown only)",
        "Management fee", "Advances", "Recorded company-to-owner transfers", "Amount to transfer (closing balance)"];
    // Spec-Change: MGT-213-AC6 (2026-12-24) — the fee and the costs have a minus sign, a transfer that came back has none.
    const values = ["−NT$2", "NT$300", "NT$170", "NT$77", "−NT$60", "−NT$340", "NT$3", "NT$71"];
    const expected = labels.map((label,i) => [label,values[i]]);
    const current = { ...row, opening:"-200", rent:"30000", other:"17000", directRent:"7700", fee:"6000",
      expenses:"34000", payouts:"-300", closing:"7100", calculationPolicy:"calc-s3-v1" };
    const preview = await renderPreview(current,locale);
    assert.deepEqual([...preview.matchAll(/<dt>(.*?)<\/dt><dd>(.*?)<\/dd>/g)].map(m=>m.slice(1)), expected);
    const html = renderToStaticMarkup(<Document v2 t={t} locale={locale} row={current} />);
    assert.deepEqual(tableRows(html),expected);
    assert.doesNotMatch(html,/statement-net|statement-formula|owner-owes/);
    const data = await model({statementDetail: async () => ({statement:current,lines:[]}), ownerStatementRentSource: async () => null})
      .loadOwnerReport({...actor,locale},undefined);
    const { OwnerReportView } = ui();
    assert.deepEqual(tableRows(renderToStaticMarkup(<OwnerReportView data={data} locale={locale} />)),expected);
    const pdf = buildStatementPdf({...current,orgId:"org",ownerName:"Owner",periodStart:row.period_start,
      periodEnd:row.period_end,lines:[],addresses:[],audience:"owner"},locale,"gregorian",t);
    assert.deepEqual(pdf.blocks.flatMap(b=>b.kind==="rows" ? b.rows.map(r=>[r.label,r.value]) : []),expected);
    assert.doesNotMatch(JSON.stringify(pdf),/period net|本期淨額/i);

    const version = (version_no: number, calculationPolicy?: string, other = 17000) => ({
      id:"v"+version_no, version_no, actor_user_id:"u", actor_role:null, actor_name:null, created_at:"t", reason:"fix",
      snapshot:buildSnapshot({
        opening:BigInt(-200), companyRent:BigInt(30000), otherIncome:BigInt(other), directRent:BigInt(7700),
        managementFee:BigInt(6000), expenses:BigInt(other ? 34000 : 24000), payouts:BigInt(-300), prepayDraws:BigInt(0),
      }, {currency:"TWD", periodStart:row.period_start, periodEnd:row.period_end, statementId:row.id,
        calculationFingerprint:"f", calculationPolicy}),
    });
    const latest = version(5,"calc-s3-v1");
    const view = ledgerPanelView({latest,versions:[latest,version(4,"calc-s3-v1",0),version(3,"calc-s1-v1"),version(2)],
      currency:"TWD",minorUnit:2,timezone:"Asia/Taipei",canRecord:false,staff:false,deliveries:null,original:{issuedAt:"t",issuedBy:null,issuedByRole:null}},
    {statementId:row.id,locale});
    const { OwnerNetLedgerPanel } = compile(source("src/components/owner-net-ledger-panel.tsx"), {
      "next/navigation":{useRouter:()=>({})}, "@/i18n/owner-net-ledger":{ownerNetLedgerCopy}, "@/server/owner-net-ledger-actions":{},
    });
    const panel = renderToStaticMarkup(<OwnerNetLedgerPanel view={view} locale={locale} negativeLabel={t("owner_owes")} />);
    assert.deepEqual(tableRows(panel),expected);
    const history = [...panel.matchAll(/<ul>(.*?)<\/ul>/g)].map(m=>[...m[1].matchAll(/<li>(.*?)<\/li>/g)].map(li=>li[1]));
    const sep = locale === "zh-TW" ? "：" : ": ";
    assert.deepEqual(history[3],expected.map(pair=>pair.join(sep)));
    assert.deepEqual(history[2],expected.filter(([label])=>label!==labels[2])
      .map(([label,value])=>label+sep+(label===labels[7] ? "NT$1" : label===labels[5] ? "−NT$240" : value)));
    const legacy = ownerNetLedgerCopy(locale);
    for (const old of history.slice(0,2)) {
      assert.ok(old[2].startsWith(legacy.lines.direct_rent+sep));
      assert.equal(old[3],legacy.lines.other_income+sep+"NT$170");
      assert.ok(old.at(-1)?.startsWith(legacy.net+sep));
    }
    for (const calculationPolicy of [undefined,"calc-s1-v1"]) {
      const old = renderToStaticMarkup(<Document t={t} locale={locale} row={{...current,calculationPolicy}} />);
      assert.ok(old.includes(t("i_other_income")));
      assert.ok(!old.includes(labels[2]));
      assert.ok(old.includes("statement-formula"));
    }
  });

  test(`MGT-60-AC1: optional rows use exact minor units, transfers always appear in ${locale}`, async () => {
    const input = {...row, directRent:"0", other:"0", payouts:"0", closing:"1390000", calculationPolicy:"calc-s3-v1"};
    const preview = await renderPreview(input,locale);
    const t = i18n.makeT(locale);
    for (const key of ["i_stmt_direct_rent","i_stmt_collected_charges","i_stmt_prepay_draws"]) assert.ok(!preview.includes(t(key)));
    assert.ok(preview.includes(`<dt>${t("i_payouts")}</dt><dd>NT$0</dd>`));
    const tiny = await renderPreview({...input,other:"1",directRent:"1",closing:"1390001"},locale,"1");
    const labels = [...tiny.matchAll(/<dt>(.*?)<\/dt>/g)].map(m=>m[1]);
    assert.deepEqual(labels.slice(2,8),["i_stmt_collected_charges","i_stmt_direct_rent","i_fee","i_stmt_advances",
      "i_stmt_prepay_draws","i_payouts"].map(k=>t(k)));
    assert.match(labels[6], /非現金|non-cash/);
  });
}

test("V1B-R4 / MGT-25 / OWN-02: ledger OFF keeps v1 and corrected documents visible without the panel", async () => {
  const version = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  for (const versionId of [null, version]) {
    const rent = versionId ? "1200" : "16000";
    const statement = { ...row, versionId, versionNo: versionId ? 2 : 1, rent, closing: rent, calculationPolicy: "calc-s3-v1",
      opening: "0", other: "0", fee: "0", payouts: "0", expenses: "0" };
    const items = [{ line_type: "rent", amount: rent, description: versionId ? "Corrected rent" : "Original rent" }];
    const queries = {
      listStatements: async () => [statement],
      ownerStatementPropertyNames: async () => [{ id: row.id, properties: "A", versionId }],
      statementDetail: async () => ({ statement, lines: items }),
      ownerStatementRentSource: async () => null,
    };
    const data = await model(queries).loadOwnerReport(actor, "2026-10");
    const [report] = data.reports;
    assert.ok(report && !("unavailable" in report));
    assert.equal(report.ledger, null);
    assert.deepEqual(report.lines, items);
    const { OwnerReportView } = ui();
    const outputs = [renderToStaticMarkup(<OwnerReportView data={data} locale={actor.locale} />)];
    assert.doesNotMatch(outputs[0], /已變更/);
    for (const side of ["m", "o"]) {
      const Page = compile<StatementPage>(source(`src/app/${side}/statements/[id]/page.tsx`), {
        ...listMocks, "next/navigation": { notFound: () => assert.fail("unexpected 404") },
        "@/components/ui": pageHeader,
        "@/components/statement-document": document, "@/components/pdf-download-button": pdf,
        "@/components/owner-net-ledger-panel": ledgerPanel, "@/components/owner-report-replies": repliesPanel,
        "@/server/session": { getSession: async () => side === "o" ? actor : { ...actor, kind: "staff", role: "manager" } },
        "@/server/b017-custom-role-governance": statementGuard, "@/server/queries": queries,
        "@/server/auth": { ownerPrivacy: async () => ({ showName: true }) }, "@/server/privacy": privacy,
        "@/server/brand-v2": { brandV2EnabledForOrg: async () => true }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => side === "m" },
        "@/server/owner-net-ledger": { ownerNetLedgerView: async () => null },
        "@/server/owner-net-ledger-presentation": { ledgerPanelView: () => assert.fail("ledger OFF") },
        "@/server/owner-finance-replies": { ownerTransferHistory: async () => null, reportRepliesView: async () => null },
        "@/server/owner-finance-replies-presentation": {},
      }).default;
      const html = renderToStaticMarkup(await Page({ params: Promise.resolve({ id: row.id }) }));
      // MGT-27 / R1-STMT-ONE uses the current document even with the optional history panel off.
      if (side === "m" && versionId) assert.match(html, /<h1>Owner <span class="chip info"[^>]*>已變更<\/span><\/h1>/);
      else assert.doesNotMatch(html, /已變更/);
      outputs.push(html);
    }
    // Pin the pre-V1b (1931c28b) S3 amounts and item without requiring that branch in CI.
    const value = versionId ? "NT$12" : "NT$160";
    const expected = [["期初", "NT$0"], ["租金", value], ["管理費", "NT$0"], ["代墊", "NT$0"],
      ["公司已匯給屋主", "NT$0"], ["應匯（期末）", value]];
    for (const html of outputs) {
      assert.ok(html.includes("/api/pdf/statements/s1?version=" + (versionId ?? "base")));
      assert.ok(html.includes(`data-version-no="${statement.versionNo}"`));
      assert.doesNotMatch(html, /data-testid="ledger"|role="alert"/);
      if (versionId) assert.doesNotMatch(html, /Original rent|NT\$160/);
      assert.deepEqual(tableRows(html), expected);
      assert.deepEqual([...html.matchAll(/data-testid="statement-line(?:-amount)?">(.*?)<\/td>/g)].map(m => m[1]),
        [items[0].description, value]);
    }
    const doc = buildStatementPdf({ ...report.row, orgId: actor.orgId, ownerName: row.owner_name, audience: "owner",
      periodStart: row.period_start, periodEnd: row.period_end, addresses: [],
      lines: report.lines.map(({ line_type, ...item }) => ({ lineType: line_type, ...item })),
    }, actor.locale, actor.calendar, i18n.makeT(actor.locale));
    assert.deepEqual(doc.blocks.flatMap(b => b.kind === "rows" ? b.rows.map(r => [r.label, r.value]) : []),
      [...expected, [items[0].description, value]]);
  }
});

test("MGT-27 / D8: manager pins the displayed version and refuses mixed ledger or reply versions", async () => {
  const versionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const current = { ...row, versionId, versionNo: 2, calculationPolicy: "calc-s3-v1", rent: "1200", closing: "1200",
    opening: "0", other: "0", fee: "0", payouts: "0", expenses: "0" };
  let mismatch = "";
  const { default: Page } = compile<{ default: (props: unknown) => Promise<React.ReactNode> }>(
    source("src/app/m/statements/[id]/page.tsx"), {
      ...leftMocks, "@/server/perms": { can: () => true }, "@/components/link": link, "next/navigation": { notFound: () => assert.fail("unexpected 404") },
      "@/components/statement-changed-chip": { StatementChangedChip }, "@/components/once-submit": { OnceSubmit: () => null },
      "@/components/ui": pageHeader,
      "@/components/statement-document": document, "@/components/pdf-download-button": pdf,
      "@/components/owner-net-ledger-panel": ledgerPanel, "@/components/owner-report-replies": repliesPanel,
      "@/i18n": i18n, "@/i18n/lanes/brand-v3": copy,
      "@/server/session": { getSession: async () => ({ ...actor, role: "manager", kind: "staff" }) },
      "@/server/consent-gate": { requireCurrentConsent: async () => {} },
      "@/server/brand-v2": { brandV2EnabledForOrg: async () => true }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => true },
      "@/server/queries": { statementDetail: async () => {
        if (mismatch === "read") throw new Error("unavailable");
        return { statement: current, lines: [{ line_type: "rent", amount: current.rent, description: "Corrected rent" }] };
      } },
      "@/server/owner-net-ledger": { canRecoverStatement: async () => false, ownerNetLedgerView: async () => ({
        latest: mismatch === "ledger" ? null : { id: versionId, version_no: 2 }, versions: [],
      }) },
      "@/server/owner-net-ledger-presentation": { ledgerPanelView: () => null },
      "@/server/owner-finance-replies": { ownerTransferHistory: async () => null,
        reportRepliesView: async () => ({ latestVersionId: mismatch === "replies" ? null : versionId }) },
      "@/server/owner-finance-replies-presentation": { repliesPanelView: (input: { displayedVersionId: string }) => {
        assert.equal(input.displayedVersionId, versionId);
        return null;
      } },
    });
  const render = async () => renderToStaticMarkup(await Page({ params: Promise.resolve({ id: row.id }) }));
  const html = await render();
  assert.ok(html.includes("/api/pdf/statements/s1?version=" + versionId));
  assert.match(html, /Corrected rent/);
  assert.match(html, /data-version-no="2"/);
  assert.match(html, /<h1>Owner <span class="chip info"[^>]*>已變更<\/span><\/h1>/);
  for (mismatch of ["ledger", "replies", "read"]) {
    const failed = await render();
    assert.ok(failed.includes(copy.brandV3OwnerStateCopy(actor.locale).error));
    assert.doesNotMatch(failed, /已變更/);
    assert.doesNotMatch(failed, /Corrected rent|statement-document|api\/pdf/);
  }
});

test("MGT-27 / OWN-02: PDF GET accepts a current pin or no pin, rejects stale and ambiguous pins, refuses on D8", async () => {
  const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", version = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const seen: (string | undefined)[] = [];
  let failed = false;
  const { GET } = compile<{ GET: (request: Request, context: unknown) => Promise<Response> }>(
    source("src/app/api/pdf/statements/[id]/route.ts"), {
      "next/server": { NextResponse: Response }, "@/server/session": { getSession: async () => actor },
      "@/server/consent-gate": { requireCurrentConsent: async () => null },
      "@/server/b017-custom-role-governance": { guardEffectiveSession: async (s: Session) => s },
      "@/server/pdf-download": { statementPdfForSession: async (s: Session, key: string, pin?: string) => {
        seen.push(pin);
        if (failed) throw new Error("unavailable");
        return s === actor && key === id && (!pin || pin === version) ? { versionId: version } : null;
      } },
    });
  const get = async (query: string, status: number) => {
    const response = await GET(new Request("https://example.invalid/statements/" + id + query), { params: Promise.resolve({ id }) });
    assert.equal(response.status, status);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    if (status === 200) assert.deepEqual(await response.json(), { versionId: version });
    else assert.ok(!(await response.text()).includes(version));
  };
  await get("", 200);
  await get("?version=" + version, 200);
  await get("?version=base", 404);
  await get("?version=" + id, 404);
  await get("?version=invalid", 404);
  await get("?version=base&version=" + version, 404);
  assert.deepEqual(seen, [undefined, version, "base", id]);
  failed = true;
  await get("", 503);
});

const unavailableRow = { id: "legacy", owner_id: "other", owner_name: "Legacy", period_start: row.period_start,
  period_end: row.period_end, status: "issued", currency: "USD", unavailable: true };
/** MGT-198-AC5/AC8i: what the report list marks. */
let marks: import("./statement-corrections").ReportMarks = { settle: [], open: {}, rent: [] }, marksFail = false;
/** MGT-228: what the month's reports and one report couldn't deduct. */
const nothingLeft: leftRules.MonthLeft = [{ statementId: row.id, ownerId: "o", currency: "TWD", left: "0" }];
let monthLeft: leftRules.MonthLeft | "unreadable" = nothingLeft, reportLeft: leftRules.StoredReport | null | "unreadable" = null;
const leftMocks = { "@/i18n/lanes/brand-v3-left-over": leftWords, "@/components/v3/m/left-over-note": leftNoteView, "@/server/report-left-over-rules": leftRules,
  "@/server/report-left-over": { readMonthLeft: async () => monthLeft, readReportLeft: async () => reportLeft },
  "@/server/brand-v4": { pageBrandV4: async () => false }, "@/components/v4/staff-report": {} }; // 4.0 has its own test
const listMocks = {
  ...leftMocks, "@/server/perms": { can: () => true },
  "@/i18n/lanes/brand-v3-taipower": taipowerWords, "@/i18n/lanes/brand-v3-expense-correct-staff": correctStaff,
  "@/server/statement-corrections": { ownerReportMarks: async () => { if (marksFail) throw Error("Synthetic"); return marks; } }, "@/server/sandbox-data": { displaySampleName: (name: string) => name },
  "@/i18n/lanes/brand-v3-owner-fee": ownerFee, "@/components/v3/m/money/open-topups": { settlementHref },
  "@/components/link": link, "@/i18n": i18n, "@/i18n/lanes/brand-v3": copy, "@/server/statement-format": statementFormat,
  "@/components/statement-changed-chip": { StatementChangedChip }, "@/components/once-submit": { OnceSubmit: () => null },
  "@/server/consent-gate": { requireCurrentConsent: async () => {} },
  "@/server/session": { getSession: async () => actor },
  "@/server/brand-v2": { brandV2EnabledForOrg: async () => false },
  "@/server/brand-v3": { brandV3EnabledForOrg: async () => false },
  "@/components/ui": { PageHeader: () => null, ErrorBanner: () => null },
  "@/server/queries": { listStatements: async () => [unavailableRow, row] },
};
type StatementPage = { default: (props: unknown) => Promise<React.ReactNode> };

async function renderManagerRoster(roster: unknown[], locale: i18n.Locale = actor.locale, generate = false, v3 = false, expense = false, unreported: unknown[] | null = [], blocked: unknown[] = []) {
  const Page = compile<StatementPage>(source("src/app/m/statements/page.tsx"), {
    "@/i18n/lanes/brand-v3-unreported": unreportedWords, "@/server/unreported-items": { listUnreportedItems: async () => unreported ?? Promise.reject(new Error("synthetic")) },
    "@/server/errors": { logServerError: () => {} },
    ...listMocks, "@/components/management-empty-state": {}, "@/server/owner-transfers": {}, "@/i18n/owner-transfer": {},
    "@/components/dialogs": { StatementForm: () => null }, "@/components/rf": compile(source("src/components/rf.tsx"), {}),
    "@/server/auth-actions": {}, "@/server/actions": {}, "@/server/money": money,
    "@/i18n/lanes/brand-v3-close": closeCopy, "@/components/v3/m/month-close": { monthLabel }, "@/server/owner-report-check": { blockedReports: async () => v3 ? blocked : assert.fail("only under 3.0") },
    "@/server/session": { getSession: async () => ({ ...actor, kind: "staff", role: "manager", locale }) },
    "@/server/brand-v3": { brandV3EnabledForOrg: async () => v3 },
    "@/server/perms": { can: (_s: Session, permission: string) => (generate && permission === "stmt.generate") || (expense && permission === "exp.add"), rolesFor: () => [] },
    "@/server/queries": { ...listMocks["@/server/queries"], listOwners: async () => [], listProperties: async () => [],
      statementRoster: async () => roster },
  }).default;
  return renderToStaticMarkup(await Page({ searchParams: Promise.resolve({ month: "2026-10" }) }));
}

test("V1B-R3 / MGT-27: manager roster keeps good money and links a refused row to recovery", async () => {
  const html = await renderManagerRoster([unavailableRow, { ...row, generated: true }]);
  const [bad, good] = html.split("<tbody>")[1].split("</tr>");
  assert.ok(bad.includes(copy.brandV3OwnerStateCopy(actor.locale).error));
  assert.match(bad, /href="\/m\/statements\/legacy"/);
  assert.doesNotMatch(bad, /\$|data-version|chip|<form|已交付/);
  assert.match(good, /NT\$15,000/);
});

test("MGT-182-AC10: on 屋主報表 a report nobody can make says why, without a button; the others keep theirs", async () => {
  const pending = { ...row, id: null, generated: false }, year = money.taipeiToday().slice(0, 4);
  const rows = [{ ...pending, owner_id: "o1", owner_name: "王屋主", period_start: `${year}-10-01` }, { ...pending, owner_id: "o2", owner_name: "林屋主", period_start: `${year}-10-01` }];
  const [stopped, other] = (await renderManagerRoster(rows, "zh-TW", true, true, false, [], [{ ownerId: "o1", currency: row.currency, before: `${year}-09` }])).split("<tbody>")[1].split("</tr>");
  assert.match(stopped, /9 月報表目前無法更正，因此 10 月報表也無法製作。請聯絡租多啦。/);
  assert.doesNotMatch(stopped, /<a |<button/);
  assert.match(other, /預覽/);
  assert.doesNotMatch(other, /無法更正/);
});

test("MGT-193-AC5: under 3.0 屋主報表 has the 支出紀錄 link and no second expense form; v2 is unchanged", async () => {
  const v3 = await renderManagerRoster([row], "zh-TW", true, true, true);
  assert.match(v3, /href="\/m\/expenses"[^>]*data-testid="open-expenses"/);
  assert.doesNotMatch(v3, /data-testid="expense-form"|範例檔名|name="receipt"/);
  const v2 = await renderManagerRoster([row], "zh-TW", true, false, true);
  assert.match(v2, /data-testid="open-expenses"/); assert.match(v2, /data-testid="expense-form"/);
});

test("MGT-198-AC5, AC8i: the list marks what a report couldn't deduct and what staff settle themselves; 2.0 shows neither", async () => {
  marks = { settle: [{ expenseId: "e1", owner: "Former owner", property: "Synthetic", currency: "TWD", amount: "-700000" }, { expenseId: "e2", owner: "Other owner", property: "Synthetic", currency: "TWD", amount: "5000" }], open: {}, rent: [] };
  monthLeft = [{ statementId: row.id, ownerId: "o", currency: "TWD", left: "200000" }];
  try {
    const html = await renderManagerRoster([row], "zh-TW", true, true, true);
    assert.match(html, /href="\/m\/expenses\/e1">Former owner · Synthetic <span class="chip warn">待退還 NT\$7,000</);
    assert.match(html, /待向屋主收取 NT\$50</);
    assert.match(html, /data-testid="statement-open">尚有 NT\$2,000 未扣</);
    // MGT-228-AC11: what can't be read says so on the rows, and the page stays.
    monthLeft = "unreadable";
    assert.match(await renderManagerRoster([row], "zh-TW", true, true, true), /data-testid="statement-open">目前無法顯示未扣的金額，請稍後再試一次。</);
    monthLeft = [{ statementId: row.id, ownerId: "o", currency: "TWD", left: "older" }];
    assert.match(await renderManagerRoster([row], "zh-TW", true, true, true), /data-testid="statement-open">這份報表是舊版，未保存扣款明細，因此無法顯示未扣的金額。</);
    monthLeft = [];
    assert.match(await renderManagerRoster([row], "zh-TW", true, true, true), /data-testid="statement-open">目前無法顯示/, "the read didn't give this report back");
    monthLeft = nothingLeft;
    assert.doesNotMatch(await renderManagerRoster([row], "zh-TW", true, true, true), /statement-open/);
    marksFail = true;
    const failed = await renderManagerRoster([row], "zh-TW", true, true, true);
    assert.match(failed, /<p class="bd" role="alert">[^<]+<\/p>/, "what staff settle themselves can't be read: it says so in its place");
    assert.ok(failed.includes(`/m/statements/${row.id}`), "and the list is still there");
    marksFail = false;
    const reader = await renderManagerRoster([row], "zh-TW", false, true, false);
    assert.ok(reader.includes("待退還") && !reader.includes("/m/expenses/e1"), "no link without 支出");
    assert.doesNotMatch(await renderManagerRoster([row], "zh-TW", true, false, true), /待退還|未扣/);
  } finally { marks = { settle: [], open: {}, rent: [] }; marksFail = false; monthLeft = nothingLeft; }
});

test("MGT-200-AC8: the line stands above the list under 3.0 while an item is in no report, and is gone without one", async () => {
  const html = await renderManagerRoster([row], "zh-TW", true, true, false, [{}, {}]);
  assert.match(html, /有 2 筆款項或支出尚未列入任何屋主報表 <a href="\/m\/statements\/unreported"[^>]*>查看<\/a>/);
  assert.ok(html.indexOf("unreported-line") < html.indexOf("statement-list"));
  assert.match(await renderManagerRoster([row], "en", true, true, false, [{}]), /1 payments or expenses aren(&#x27;|')t in any owner report/);
  assert.doesNotMatch(await renderManagerRoster([row], "zh-TW", true, true), /unreported/);
  assert.doesNotMatch(await renderManagerRoster([row], "zh-TW", true, false, false, [{}]), /unreported/, "2.0 is unchanged");
  assert.match(await renderManagerRoster([row], "zh-TW", true, true, false, null), /data-testid="statement-list"/, "the reports are still there when the line can't be worked out");
});

test("V1B-R5 / MGT-27: R1-STMT marks only issued corrections in a mixed roster", async () => {
  const original = { ...row, generated: true };
  const corrected = { ...original, id: "s2", owner_id: "o2", versionNo: 2, versionId: "v2" };
  for (const locale of ["zh-TW", "en"] as const) {
    const t = i18n.makeT(locale);
    assert.equal(t("i_stmt_changed"), "已變更");
    const html = await renderManagerRoster([
      original, corrected, unavailableRow,
      { ...corrected, id: "s3", owner_id: "o3", versionNo: 3, versionId: "v3" },
      { ...corrected, id: "draft", owner_id: "o4", status: "draft" },
      { ...row, id: null, owner_id: "o5", generated: false, versionNo: undefined },
    ], locale);
    const [v1, v2, refused, v3, draft, pending] = html.split("<tbody>")[1].split("</tr>");
    assert.match(refused, /role="alert"/);
    for (const entry of [v1, refused, draft, pending]) assert.doesNotMatch(entry, /已變更|i_stmt_changed/);
    for (const entry of [v2, v3]) {
      const status = entry.split(`data-label="${t("i_status")}"`)[1].split("</td>")[0];
      assert.ok(status.includes(t("i_generated")));
      assert.match(status, /<span class="chip info"[^>]*>已變更<\/span>/);
      assert.equal(entry.match(/已變更/g)?.length, 1);
    }
  }
});

test("V1B-R3 / OWN-02: both owner lists keep the readable currency and refuse the incomplete one", async () => {
  const Page = compile<StatementPage>(source("src/app/o/statements/page.tsx"), {
    ...listMocks, "@/components/v3/o/report/page": {}, "@/components/owner-joined-notice": {}, "@/components/v4/owner-report": {}, "@/server/brand-v4": { pageBrandV4: async () => false },
  }).default;
  const legacy = renderToStaticMarkup(await Page({ searchParams: Promise.resolve({}) }));
  assert.ok(legacy.includes(copy.brandV3OwnerStateCopy(actor.locale).error));
  assert.match(legacy, /href="\/o\/statements\/s1"/);
  assert.doesNotMatch(legacy, /legacy|US\$|NT\$0/);
  const m = model({ ...listMocks["@/server/queries"] });
  const { OwnerReportPage } = ui(m.loadOwnerReport);
  const html = renderToStaticMarkup(await OwnerReportPage({ session: actor, month: "2026-10" }));
  assert.deepEqual(m.reads, [row.id]);
  assert.match(html, /statement-rent/);
  const bad = html.split('data-statement-id="legacy"')[1].split("</article>")[0];
  assert.ok(bad.includes(copy.brandV3OwnerStateCopy(actor.locale).error));
  assert.doesNotMatch(bad, /\$|statement-document|api\/pdf|ledger|replies|report-rent-source/);
});

test("V1B-R3 / OWN-02: a late document failure stays in its own report", async () => {
  const m = model({ listStatements: async () => [row, { ...row, id: "changed", currency: "USD" }],
    statementDetail: async (_s: Session, id: string) => {
      if (id === "changed") throw new Error("Statement unavailable");
      return { statement: row, lines };
    } });
  const { OwnerReportPage } = ui(m.loadOwnerReport);
  const html = renderToStaticMarkup(await OwnerReportPage({ session: actor, month: undefined }));
  assert.match(html, /statement-rent/);
  assert.ok(html.includes(copy.brandV3OwnerStateCopy(actor.locale).error));
  assert.doesNotMatch(html, /api\/pdf\/statements\/changed/);
});

test("V1B-R3 / MGT-25: another owner or currency's unavailable statement cannot redirect a pending preview", async () => {
  const owner = "00000000-0000-4000-8000-000000000011";
  const Page = compile<StatementPage>(source("src/app/m/statements/preview/page.tsx"), {
    ...listMocks, "next/navigation": { redirect: () => assert.fail("unrelated redirect") },
    "@/i18n/billing-preview": billingPreview, ...previewRows, "@/i18n/lanes/brand-v3-owner-fee": ownerFee, "@/server/perms": { can: () => true },
    "@/components/dialogs": { PreviewGenerateForm: () => <button data-testid="issue" /> },
    "@/server/queries": { statementRoster: async () => [unavailableRow, { ...unavailableRow, owner_id: owner },
      { ...row, id: null, owner_id: owner, generated: false }] },
    "@/server/statement-preview": { statementPreview: async (_s: Session, id: string) => {
      assert.equal(id, owner);
      return { ...row, start: row.period_start, end: row.period_end, expenseTotal: row.expenses,
        netInput: { prepayDraws: "0" }, propertyAmounts: [], payments: [], rule: { name: "Synthetic" }, feeOffset: calculated.feeOffset };
    } },
  }).default;
  const html = renderToStaticMarkup(await Page({ searchParams: Promise.resolve({ owner, month: "2026-10" }) }));
  assert.match(html, /statement-amount-preview/);
  assert.match(html, /data-testid="issue"/);
});

// One calculation, as `calculateStatement` returns it. A move-in bill's line is stored with its type as its description (move-in-invoice.ts).
const big = BigInt;
const calculated = {
  propertyAmounts: [
    { propertyId: "p1", name: "測試物件", rent: big(1200000), directRent: big(0), utility: big(30000), other: big(0) },
    { propertyId: "p2", name: "乙物件", rent: big(300000), directRent: big(0), utility: big(0), other: big(0) }],
  fee: big(150000), feeOffset: { assessed: big(150000), applied: big(150000), open: big(0) }, rule: { name: "租金百分比 10%", kind: "percent", percent_bp: 1000, hybrid_mode: null, fixed_amount_minor: null, minimum_minor: null },
  expenses: [
    { id: "e1", property_id: "p1", description: "更換水龍頭", category: "repair", receipt_file_id: null, incurred_on: "2026-10-20", applied: big(200000) },
    { id: "e2", property_id: "p1", description: null, category: "cleaning", receipt_file_id: null, incurred_on: "2026-10-05", applied: big(50000) },
    { id: "e3", property_id: "p1", description: "尚未扣款", category: "repair", receipt_file_id: null, incurred_on: "2026-10-06", applied: big(0) }],
} as unknown as Parameters<typeof statementGroupsModule.statementLines>[0] & Parameters<typeof statementGroupsModule.calculatedTerms>[0];
const groupsOf = (html: string) => [...html.matchAll(/<table[^>]*data-testid="statement-group"[^>]*><caption[^>]*>(.*?)<\/caption><tbody>(.*?)<\/tbody>/g)].map(([, heading, body]) =>
  [heading, ...[...body.matchAll(/<td data-testid="statement-line">(.*?)<\/td><td[^>]*>(.*?)<\/td>/g)].map(([, label, amount]) => `${label.replace(/<div[^>]*>(.*?)<\/div>/, "｜$1")}｜${amount}`)]);

test("MGT-236-AC15: the draft, the report and the PDF say the same about a corrected settlement; the draft has the staff's own sentence for what is still open", async () => {
  const owner = "00000000-0000-4000-8000-000000000011", figures = { ...row, opening: "0", rent: "0", other: "0", fee: "-45000", expenses: "0", payouts: "0", closing: "45000", calculationPolicy: "calc-s3-v1", feeReturned: "90000" };
  const settledTaken = ["甲物件"], settledOpen = [{ property: "乙物件", rent: "600000", net: "540000", fee: true, taken: true }, { property: "丙物件", rent: "100000", net: "90000", fee: true }];
  const lines = [{ line_type: "management_fee", description: "租金百分比 5%", amount: "-45000" }];
  const expected = ["甲物件的退租結算已更正，此份報表已扣回先前多計入的金額。", "乙物件的退租結算已更正，此份報表已扣回先前多計入的部分金額。租金尚有 NT$6,000 未扣回，將從之後的月報扣除，管理費也會一併調整。",
    "丙物件的退租結算已更正。先前計入的租金尚有 NT$1,000 未扣回，將從之後的月報扣除，管理費也會一併調整。"];
  const notes = (html: string, id = "statement-settled-note") => [...html.matchAll(new RegExp(`<p[^>]*data-testid="${id}"[^>]*>(.*?)</p>`, "g"))].map(found => found[1]);
  const fee = [["管理費退回", "已確認租金的 5%，減去退租結算更正後退回的 NT$900｜NT$450"]];
  const preview = renderToStaticMarkup(await compile<StatementPage>(source("src/app/m/statements/preview/page.tsx"), {
    ...listMocks, "@/i18n/billing-preview": billingPreview, ...previewRows, "next/navigation": { redirect: () => assert.fail("unrelated redirect") }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => true },
    "@/server/session": { getSession: async () => ({ ...actor, kind: "staff", role: "admin", locale: "zh-TW" }) }, "@/server/perms": { can: () => true },
    "@/components/dialogs": { PreviewGenerateForm: () => null },
    "@/server/queries": { statementRoster: async () => [{ ...row, id: null, owner_id: owner, owner_name: "王屋主", generated: false }] },
    "@/server/statement-preview": { statementPreview: async () => ({ ...figures, ...calculated, propertyAmounts: [], expenses: [], fee: big(-45000), feeOffset: { assessed: big(-45000), applied: big(-45000), open: big(0) },
      rule: { ...calculated.rule, percent_bp: 500 }, settledTaken, settledOpen, left: null, start: row.period_start, end: row.period_end, expenseTotal: big(0), netInput: { prepayDraws: "0" }, payments: [] }) },
  }).default({ searchParams: Promise.resolve({ owner, month: "2026-10" }) }));
  const report = { ...figures, feeKind: "percent", feePercentBp: "500", settledTaken, settledOpen };
  const finished = renderToStaticMarkup(<document.StatementDocument v2 headings t={i18n.makeT("zh-TW")} locale="zh-TW" row={report} lines={lines} />);
  assert.deepEqual([notes(finished), notes(preview)], [expected, expected.slice(0, 2)]);
  assert.equal(notes(preview, "settled-open-staff").length, 2, "both homes with open rent, for staff");
  assert.deepEqual([groupsOf(finished), groupsOf(preview)], [fee, fee]);
  assert.ok(tableRows(finished).some(([label, amount]) => label === "管理費退回" && amount === "NT$450"));
  const pdf = buildStatementPdf({ ...report, orgId: "org", ownerName: "Owner", headings: true, audience: "owner", periodStart: row.period_start, periodEnd: row.period_end, addresses: [],
    lines: lines.map(({ line_type, ...item }) => ({ lineType: line_type, ...item })) }, "zh-TW", "gregorian", i18n.makeT("zh-TW"));
  assert.ok(pdf.blocks.some(block => block.kind === "text" && JSON.stringify(block.lines) === JSON.stringify(expected)));
  assert.equal(JSON.stringify(pdf.blocks).match(/管理費退回/g)?.length, 2, "in the sum and over the row");
});

test("MGT-213-AC1/AC2: the preview shows the finished report's groups, rows and amounts, and no stored code", async () => {
  const owner = "00000000-0000-4000-8000-000000000011", figures = { ...row, opening: "0", rent: "1500000", other: "30000", fee: "150000", expenses: "250000", payouts: "0", closing: "1130000", calculationPolicy: "calc-s3-v1" };
  const line = { id: "l1", charge_type: "rent", description: "rent", quantity: "1", unit_amount_minor: "1200000", amount_minor: "1200000", service_period: null };
  const allocation = { id: "a1", amount_minor: "1200000", prior_minor: "0", lines: [line], residual: big(0), attributed: { rent: big(1200000), utility: big(0), deposit: big(2400000), other: big(0) } };
  // Spec-Change: MGT-213-AC6 (2026-12-24) — the fee and the costs have a minus sign.
  const expected = {
    "zh-TW": [["租金", "乙物件｜NT$3,000", "測試物件｜NT$12,000"], ["代收水電及其他費用", "電費｜NT$300"], ["管理費", "已確認租金的 10%｜−NT$1,500"],
      ["代墊", `${i18n.makeT("zh-TW")("i_exp_cat_cleaning")}｜10/5｜−NT$500`, "更換水龍頭｜10/20｜−NT$2,000"]],
    en: [["Rent", "乙物件｜NT$3,000", "測試物件｜NT$12,000"], ["Utilities and other charges", "Electricity｜NT$300"], ["Management fee", "10% of confirmed rent｜−NT$1,500"],
      ["Advances", `${i18n.makeT("en")("i_exp_cat_cleaning")}｜10/5｜−NT$500`, "更換水龍頭｜10/20｜−NT$2,000"]],
  };
  for (const locale of ["zh-TW", "en"] as const) {
    const preview = renderToStaticMarkup(await compile<StatementPage>(source("src/app/m/statements/preview/page.tsx"), {
      ...listMocks, "@/i18n/billing-preview": billingPreview, ...previewRows, "next/navigation": { redirect: () => assert.fail("unrelated redirect") }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => true },
      "@/server/session": { getSession: async () => ({ ...actor, kind: "staff", role: "admin", locale }) }, "@/server/perms": { can: () => true },
      "@/components/dialogs": { PreviewGenerateForm: () => null },
      "@/server/queries": { statementRoster: async () => [{ ...row, id: null, owner_id: owner, owner_name: "王屋主", generated: false }] },
      "@/server/statement-preview": { statementPreview: async () => ({ ...figures, ...calculated, left: null, start: row.period_start, end: row.period_end, expenseTotal: big(250000), netInput: { prepayDraws: "0" },
        payments: [{ id: "x1", is_deposit: false, unallocated: big(0), allocations: [allocation] }] }) },
    }).default({ searchParams: Promise.resolve({ owner, month: "2026-10" }) }));
    // What issuing stores, read back in any order.
    const stored = statementGroupsModule.statementLines(calculated).map(({ line_type, description, amount, date }) => ({ line_type, description, amount, date })).reverse();
    const report = { ...figures, feeKind: "percent", feePercentBp: "1000" };
    const finished = renderToStaticMarkup(<document.StatementDocument v2 headings t={i18n.makeT(locale)} locale={locale} row={report} lines={stored} />);
    assert.deepEqual(groupsOf(finished), expected[locale]);
    assert.deepEqual(groupsOf(preview), expected[locale]);
    assert.doesNotMatch(preview + finished, />(rent|deposit|cleaning|fee)[<｜]|尚未扣款/);
    assert.match(preview, new RegExp(`<tr class="muted"><td>${billingPreview.billingPreviewExceptions(locale).deposit}</td><td class="num">NT\\$24,000<`), "a deposit keeps its words and stands in no group");
    // Each group adds up to its line in the sum.
    const total = (text: string) => Number(text.split("NT$").at(-1)!.replaceAll(",", "")), sum = tableRows(finished);
    for (const [heading, ...rows] of groupsOf(finished)) assert.equal(rows.reduce((n, text) => n + total(text), 0), total(sum.find(([label]) => label === heading)![1]), heading);
    const pdf = buildStatementPdf({ ...report, orgId: "org", ownerName: "Owner", headings: true, audience: "owner", periodStart: row.period_start, periodEnd: row.period_end, addresses: [],
      lines: stored.map(({ line_type, ...item }) => ({ lineType: line_type, ...item })) }, locale, "gregorian", i18n.makeT(locale));
    assert.deepEqual(pdf.blocks.filter(block => block.kind === "rows" && block.heading).map(block => [block.heading, ...block.kind === "rows" ? block.rows.map(item => item.value) : []]),
      expected[locale].map(([heading, ...rows]) => [heading, ...rows.map(text => text.split("｜").at(-1))]));
    assert.match(JSON.stringify(pdf.blocks), /更換水龍頭 · [^"]*20/);
  }
});

// Words: hub partner-walk-words-1224.md, part 5.
const chargeLine = (id: string, charge_type: string, amount_minor: string, service_period: string | null, description = charge_type) =>
  ({ id, charge_type, description, quantity: "1", unit_amount_minor: amount_minor, amount_minor, service_period });
const paidFor = (id: string, invoice_id: string, amount: number, prior: number, lines: ReturnType<typeof chargeLine>[], attributed: Partial<Record<"rent" | "utility" | "deposit" | "other", number>>, is_deposit = false,
  // The second payment comes a day after the first.
  paid_on = /[2b]$/.test(id) ? "2026-10-06" : "2026-10-05") => ({
  id: `p-${id}`, is_deposit, paid_on, unallocated: big(0), allocations: [{ id, invoice_id, amount_minor: String(amount), prior_minor: String(prior), lines, residual: big(0),
    attributed: { rent: big(attributed.rent ?? 0), utility: big(attributed.utility ?? 0), deposit: big(attributed.deposit ?? 0), other: big(attributed.other ?? 0) } }] });
const january = "[2027-01-01,2027-02-01)", december = "[2026-12-01,2027-01-01)";
const homes = { full: { place: "南京套房 201", month: "2027-01" }, part: { place: "民生東路 3F", month: "2027-01" }, moveIn: { place: "南京套房 202", month: "2027-01" } };

test("owner report, the staff's list of recorded charges: each line names its home, and a partly paid bill shows what was received with the bill under it", async () => {
  const owner = "00000000-0000-4000-8000-000000000011";
  const payments = [
    paidFor("a1", "full", 2300000, 0, [chargeLine("l1", "rent", "2100000", january), chargeLine("l2", "utility", "200000", december, "電費 12/1–12/31")], { rent: 2100000, utility: 200000 }),
    paidFor("a2", "part", 2000000, 0, [chargeLine("l3", "rent", "3600000", january), chargeLine("l4", "add_on", "100000", null, "停車費")], { rent: 2000000 }),
  ];
  const expected = {
    "zh-TW": [["南京套房 201・1 月租金", "NT$21,000", ""], ["南京套房 201・12 月電費", "NT$2,000", ""], ["民生東路 3F・1 月租金", "NT$20,000", "帳單 NT$36,000"]],
    en: [["南京套房 201 · January rent", "NT$21,000", ""], ["南京套房 201 · December electricity", "NT$2,000", ""], ["民生東路 3F · January rent", "NT$20,000", "Bill NT$36,000"]],
  };
  const figures = { ...row, opening: "0", rent: "4100000", other: "200000", fee: "0", expenses: "0", payouts: "0", closing: "4300000", calculationPolicy: "calc-s3-v1" };
  for (const locale of ["zh-TW", "en"] as const) {
    const html = renderToStaticMarkup(await compile<StatementPage>(source("src/app/m/statements/preview/page.tsx"), {
      ...listMocks, "@/i18n/billing-preview": billingPreview, ...previewRows, "next/navigation": { redirect: () => assert.fail("unrelated redirect") }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => true },
      "@/server/session": { getSession: async () => ({ ...actor, kind: "staff", role: "admin", locale }) }, "@/server/perms": { can: () => true },
      "@/components/dialogs": { PreviewGenerateForm: () => null }, "@/server/queries": { statementRoster: async () => [{ ...row, id: null, owner_id: owner, owner_name: "王屋主", generated: false }] },
      "@/server/statement-preview": { statementPreview: async () => ({ ...figures, ...calculated, expenses: [], left: null, homes, start: "2026-10-01", end: "2026-10-31", expenseTotal: big(0), netInput: { prepayDraws: "0" }, payments }) },
    }).default({ searchParams: Promise.resolve({ owner, month: "2026-10" }) }));
    const list = html.slice(html.indexOf(`<h3>${billingPreview.billingPreviewCopy(locale).partial}</h3>`));
    const rows = [...list.matchAll(/<tr><td>(.*?)<div class="small muted">.*?<\/div><\/td><td class="num"><div class="small muted">.*?<\/div>(.*?)(?:<div class="small muted"><span class="v3-finance-value">(.*?)<\/span><\/div>)?<\/td><\/tr>/g)].map(([, name, amount, under]) => [name, amount, under ?? ""]);
    assert.deepEqual(rows, expected[locale]);
    // The list adds up to the rent and the electricity above it.
    assert.equal(rows.reduce((sum, [, amount]) => sum + Number(amount.replace(/\D/g, "")), 0), 43000);
  }
});

test("owner report, the staff's list: later payments, a deposit, credits and unknown homes", () => {
  assert.ok(chargeRows, "the staff's list names no home and shows whole bills");
  const list = (payments: unknown[], of: typeof homes | null = homes) => chargeRows.reportChargeRows(payments as Parameters<NonNullable<typeof chargeRows>["reportChargeRows"]>[0], of, "zh-TW")
    .map(({ name, received, bill }) => [name, Number(received), bill === null ? null : Number(bill)]);
  const both = [chargeLine("l1", "rent", "3600000", january), chargeLine("l2", "utility", "300000", december)];
  // The rest of the rent and the electricity come in a second payment.
  assert.deepEqual(list([paidFor("a", "part", 2000000, 0, both, {}), paidFor("b", "part", 1900000, 2000000, both, {})]),
    [["民生東路 3F・1 月租金", 2000000, 3600000], ["民生東路 3F・1 月租金", 1600000, 3600000], ["民生東路 3F・12 月電費", 300000, null]]);
  const moveIn = [chargeLine("l1", "rent", "1200000", null, "rent"), chargeLine("l2", "deposit", "2400000", null, "deposit")];
  assert.deepEqual(list([paidFor("a", "moveIn", 2400000, 0, moveIn, {}, true), paidFor("b", "moveIn", 1200000, 0, moveIn, {})]),
    [["南京套房 202・押金", 2400000, null], ["南京套房 202・1 月租金", 1200000, null]]);
  // A credit against electricity lowers what the electricity asks. A bill paid at once keeps its lines as they were made.
  const credited = [...both, chargeLine("l3", "credit", "-100000", null, "沖銷電費 11 月")];
  assert.deepEqual(list([paidFor("a", "full", 3700000, 0, credited, {})]).map(([, received]) => received), [3600000, 100000]);
  assert.deepEqual(list([paidFor("a", "full", 3800000, 0, credited, {})]), [["南京套房 201・1 月租金", 3600000, null], ["南京套房 201・12 月電費", 300000, null], ["南京套房 201・沖銷電費 11 月", -100000, null]]);
  // Electricity without its own dates has no month: the bill's month is another one. Spec-Change: MGT-198-AC4c — a period that isn't one calendar month is named by its days, not by its months.
  assert.deepEqual(list([paidFor("a", "full", 300000, 0, [chargeLine("l", "utility", "300000", null)], {})]), [["南京套房 201・電費", 300000, null]]);
  assert.deepEqual(list([paidFor("a", "full", 300000, 0, [chargeLine("l", "utility", "300000", "[2026-10-05,2026-12-05)")], {})]), [["南京套房 201・2026/10/5 至 12/4 電費", 300000, null]]);
  assert.deepEqual(list([paidFor("a", "gone", 300000, 0, [chargeLine("l", "rent", "300000", january)], {})], null), [["1 月租金", 300000, null]]);
});

test("owner report, the staff's list: by the day of the payment, then home, bill, line and id, whatever order the calculation has", () => {
  assert.ok(chargeRows, "the staff's list names no home and shows whole bills");
  const of = { ten: { place: "南京套房 10F", month: "2027-01" }, two: { place: "南京套房 2F", month: "2027-01" }, before: { place: "南京套房 2F", month: "2026-12" } };
  const rent = (id: string) => chargeLine(id, "rent", "100000", null), parking = chargeLine("l2", "add_on", "20000", null, "停車費");
  const pay = (id: string, bill: string, day: string, lines = [rent("l1")]) => paidFor(id, bill, lines.reduce((sum, line) => sum + Number(line.amount_minor), 0), 0, lines, {}, false, day);
  const sorted = [pay("9", "ten", "2026-10-03"), pay("8", "before", "2026-10-05"), pay("7", "two", "2026-10-05", [rent("l1"), parking]), pay("1", "ten", "2026-10-05"), pay("2", "ten", "2026-10-05"), pay("0", "two", "2026-10-20")];
  const keys = ["9:l1", "8:l1", "7:l1", "7:l2", "1:l1", "2:l1", "0:l1"];
  // The calculation returns them by id. Any order gives the same list, and the calculation keeps its own.
  const byId = [...sorted].sort((a, b) => a.id < b.id ? -1 : 1), kept = structuredClone(byId);
  for (const payments of [byId, [...byId].reverse(), sorted]) assert.deepEqual(
    chargeRows.reportChargeRows(payments as unknown as Parameters<NonNullable<typeof chargeRows>["reportChargeRows"]>[0], of, "zh-TW").map(line => line.key), keys);
  assert.deepEqual(byId, kept);
});

test("the staff's list follows the calculation: per kind of charge, its amounts are the calculation's", () => {
  const kinds = ["rent", "add_on", "late_fee", "one_off", "maintenance", "utility", "deposit", "adjustment", "credit"];
  let seed = 12241;
  const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  for (let turn = 0; turn < 3000; turn++) {
    const lines = Array.from({ length: 1 + next(6) }, () => { const charge_type = kinds[next(kinds.length)]; const credit = charge_type === "credit";
      return { charge_type, amount_minor: big(credit ? -next(500) : charge_type === "adjustment" ? next(400) - 200 : next(1000)), description: credit && next(2) ? "沖銷電費" : "x" }; });
    const paid = big(next(4000)), each = paidPerLineBig(lines, paid), whole = attributePaymentBig(lines, paid);
    const sum = (match: (type: string) => boolean) => each.reduce((total, line, n) => match(lines[n].charge_type) ? total + line.paid : total, big(0));
    assert.deepEqual({ rent: sum(type => type === "rent"), utility: sum(type => type === "utility"), deposit: sum(type => type === "deposit"),
      other: sum(type => !["rent", "utility", "deposit"].includes(type)) }, whole);
  }
});

test("MGT-213-AC6: from top to bottom the shown amounts add up to 應匯, on the preview, the report and its PDF, and a deduction isn't red", async () => {
  // Fee and costs; a cost and a transfer that come back; a report that ends below zero; nothing at all.
  const cases = [{ opening: "20000", rent: "1500000", other: "30000", fee: "150000", expenses: "250000", payouts: "100000" }, { opening: "-20000", rent: "300000", other: "0", fee: "30000", expenses: "-9000", payouts: "-1000" },
    { opening: "0", rent: "0", other: "0", fee: "0", expenses: "77000", payouts: "0" }, { opening: "0", rent: "0", other: "0", fee: "0", expenses: "0", payouts: "0" }];
  const shown = (text: string) => { const plain = text.replace(/<[^>]+>/g, "").replaceAll(",", ""); assert.match(plain, /^−?NT\$\d+$/); return Number(plain.replace("−", "-").replace("NT$", "")); };
  const minus = (value: string) => Number(value) > 0 ? "−" : "";
  for (const figures of cases) for (const locale of ["zh-TW", "en"] as const) for (const calculationPolicy of ["calc-s3-v1", "calc-s1-v1", null]) {
    const t = i18n.makeT(locale), s3 = calculationPolicy === "calc-s3-v1";
    const closing = String(Number(figures.opening) + Number(figures.rent) + Number(figures.other) - Number(figures.fee) - Number(figures.expenses) - Number(figures.payouts));
    const report = { ...row, ...figures, closing, directRent: "70000", calculationPolicy };
    const lines = [{ line_type: "management_fee", description: "fee", amount: figures.fee }, { line_type: "expense", description: "Heater", amount: figures.expenses }];
    // These don't count: rent paid directly to the owner, and, in the older calculations, the subtotal of the month.
    const skip = [t("i_stmt_direct_rent"), t("i_net_owner"), t("owner_owes")];
    const adds = (rows: string[][], where: string) => { const counted = rows.filter(([label]) => !skip.includes(label)); assert.ok(counted.length >= 6, where);
      assert.equal(counted.slice(0, -1).reduce((sum, [, amount]) => sum + shown(amount), 0), shown(counted.at(-1)![1]), `${where} ${calculationPolicy}`); };
    const html = renderToStaticMarkup(<document.StatementDocument v2 headings t={t} locale={locale} row={report} lines={lines} />);
    adds(tableRows(html), "report");
    if (s3) adds([...(await renderPreview(report, locale)).matchAll(/<dt>(.*?)<\/dt><dd>(.*?)<\/dd>/g)].map(m => m.slice(1)), "preview");
    const pdf = buildStatementPdf({ ...report, orgId: "org", ownerName: "Owner", headings: true, audience: "owner", periodStart: row.period_start, periodEnd: row.period_end, addresses: [],
      lines: lines.map(({ line_type, ...item }) => ({ lineType: line_type, ...item })) }, locale, "gregorian", t);
    const [sum, ...groups] = pdf.blocks.flatMap(block => block.kind === "rows" ? [block.rows.map(item => [item.label, item.value])] : []);
    adds(sum, "PDF");
    // The rows below have the sign of their line above.
    const under = groupsOf(html).map(([, ...rows]) => rows.map(text => text.split("｜").at(-1)!)).flat();
    assert.deepEqual(under, groups.flat().map(([, amount]) => amount));
    if (Number(figures.expenses)) assert.equal(under.at(-1), `${minus(figures.expenses)}NT$${Math.abs(Number(figures.expenses) / 100).toLocaleString("en-US")}`);
    const reds = [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].filter(([, cells]) => cells.includes('class="amount-neg"')).map(([, cells]) => cells.match(/<td>(.*?)<\/td>/)![1].replace(/<[^>]+>/g, ""));
    for (const label of reds) assert.ok(![t("i_fee"), t("i_stmt_advances"), t("i_payouts"), "fee", "Heater"].includes(label), label);
  }
});

test("MGT-213-AC5: when less than the full fee was deducted, down to 0, the reason stands under the fee's row on the preview, the report and its PDF", async () => {
  const owner = "00000000-0000-4000-8000-000000000011";
  const sentences = { "zh-TW": "管理費以這份報表中公司收到的租金為上限，因此扣除的金額較少。",
    en: "The management fee is limited to the rent the company received in this report, so less was deducted." };
  const heater = { expenseId: "e1", property: "測試物件", unit: "A", name: "Heater", date: "2026-10-12", bill: false, utility: false, total: "6000", deducted: "4000", left: "2000" }, money = (minor: number) => format.moneyLabel(String(minor), "TWD", "zh-TW");
  const percent = { ...calculated.rule!, kind: "percent", percent_bp: 1000 }, fixed = { ...percent, kind: "fixed", percent_bp: null };
  const cases = [{ rule: percent, assessed: 150000, applied: 60000 }, { rule: percent, assessed: 150000, applied: 0 },
    { rule: fixed, assessed: 98700, applied: 60000 }, { rule: fixed, assessed: 98700, applied: 0 }, { rule: fixed, assessed: 98700, applied: 98700 }];
  for (const locale of ["zh-TW", "en"] as const) for (const { rule, assessed, applied } of cases) {
    const fee = i18n.makeT(locale)("i_fee"), copyOf = ownerFee.ownerFeeCopy(locale), label = rule === fixed ? copyOf.fixed : copyOf.ofRent.replace("{n}", "10");
    const limited = applied < assessed, amount = `${applied ? "−" : ""}NT$${applied / 100}`; // Spec-Change: MGT-213-AC6 — with its minus sign
    const calc = { ...calculated, propertyAmounts: [{ ...calculated.propertyAmounts[1], rent: big(applied) }], expenses: [], fee: big(applied), rule,
      feeOffset: { assessed: big(assessed), applied: big(applied), open: big(assessed - applied) } };
    const figures = { ...row, opening: "0", rent: String(applied), other: "0", fee: String(applied), expenses: "0", payouts: "0", closing: "0", calculationPolicy: "calc-s3-v1" };
    const preview = renderToStaticMarkup(await compile<StatementPage>(source("src/app/m/statements/preview/page.tsx"), {
      ...listMocks, "@/i18n/billing-preview": billingPreview, ...previewRows, "next/navigation": { redirect: () => assert.fail("unrelated redirect") }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => true },
      "@/server/session": { getSession: async () => ({ ...actor, kind: "staff", role: "admin", locale }) }, "@/server/perms": { can: () => true },
      "@/components/dialogs": { PreviewGenerateForm: () => null },
      "@/server/queries": { statementRoster: async () => [{ ...row, id: null, owner_id: owner, owner_name: "王屋主", generated: false }] },
      "@/server/statement-preview": { statementPreview: async () => ({ ...figures, ...calc, left: limited ? { lines: [{ ...heater, expenseId: null, total: String(assessed), deducted: String(applied), left: String(assessed - applied) }, heater], rent: big(0) } : { lines: [], rent: big(0) }, start: row.period_start, end: row.period_end, expenseTotal: big(0), netInput: { prepayDraws: "0" }, payments: [] }) },
    }).default({ searchParams: Promise.resolve({ owner, month: "2026-10" }) }));
    const stored = statementGroupsModule.statementLines(calc).map(({ line_type, description, amount: minor, date }) => ({ line_type, description, amount: minor, date }));
    const report = { ...figures, feeKind: rule.kind, feePercentBp: rule.percent_bp?.toString() ?? null, feeLimited: limited };
    const finished = renderToStaticMarkup(<document.StatementDocument v2 headings t={i18n.makeT(locale)} locale={locale} row={report} lines={stored} />);
    const under = limited ? `<p class="small muted" data-testid="statement-line-under">${sentences[locale]}</p>` : "";
    // MGT-198-AC5, MGT-197-AC8: what is left is for staff, before they issue the report. The owner's report doesn't say it.
    const left = preview.match(/data-testid="statement-left-over">(.*?)<\/div>/)?.[1].replace(/<[^>]+>/g, "|");
    assert.doesNotMatch(preview, /amount-neg/, "MGT-213-AC6: a deduction isn't red");
    if (!limited) assert.equal(left, undefined);
    else if (locale === "zh-TW") assert.equal(left?.replace(/\|+/g, "|"), `|尚有 ${money(assessed - applied + 2000)} 未扣|管理費| ${money(assessed)}，這份報表扣了 ${money(applied)}，尚有 ${money(assessed - applied)} 未扣。|測試物件A：|Heater（10/12）|NT$60，這份報表扣了 NT$40，尚有 NT$20 未扣。|公司當月收到的房租不足以扣完。未扣的金額不會自動扣在下個月，請與屋主另行處理。|`);
    else assert.match(left?.replace(/\|+/g, "|") ?? "", /^\|NT\$[\d,.]+ still open\|Of the NT\$[\d,]+ \|management fee\|, this report deducts .+ is still open\..+What is still open isn&#x27;t deducted next month/);
    assert.doesNotMatch(finished, /statement-left-over|未扣|still open/);
    for (const html of [finished, preview]) assert.deepEqual(groupsOf(html).at(-1), [fee, `${label}${under}｜${amount}`]);
    const pdf = buildStatementPdf({ ...report, orgId: "org", ownerName: "Owner", headings: true, audience: "owner", periodStart: row.period_start, periodEnd: row.period_end, addresses: [],
      lines: stored.map(({ line_type, ...item }) => ({ lineType: line_type, ...item })) }, locale, "gregorian", i18n.makeT(locale));
    const block = pdf.blocks.find(item => item.kind === "rows" && item.heading === fee);
    assert.deepEqual(block?.kind === "rows" ? block.rows : null, [{ label, value: amount, ...(limited ? { note: sentences[locale] } : {}) }]);
  }
  // A report that did not store it says nothing. A fee of which nothing was deducted has no stored row and still stands there.
  const older = { line_type: "management_fee", description: "規則名稱", amount: "60000" };
  for (const feeLimited of [null, undefined, false]) assert.deepEqual(statementGroupsModule.statementGroups([older], { feeKind: "fixed", feeLimited }, "zh-TW")[0].rows, [{ label: "固定金額", date: null, amount: "60000" }]);
  assert.deepEqual(statementGroupsModule.statementGroups([], { feeKind: "hybrid", feeLimited: true }, "zh-TW")[0].rows, [{ label: "管理費", date: null, amount: "0", under: sentences["zh-TW"] }]);
  // Without Brand 3.0 the one list stays as it was.
  const plain = renderToStaticMarkup(<document.StatementDocument v2 t={i18n.makeT("zh-TW")} locale="zh-TW" lines={[]}
    row={{ ...row, opening: "0", rent: "0", other: "0", fee: "0", expenses: "0", payouts: "0", closing: "0", feeKind: "fixed", feeLimited: true }} />);
  assert.doesNotMatch(plain, /statement-line|上限/);
});

test("MGT-213-AC1: an older report's sum has the names of the headings; without Brand 3.0 page and PDF keep their words, order and one list", () => {
  const t = i18n.makeT("zh-TW"), older = { ...row, opening: "0", rent: "1500000", other: "0", fee: "150000", expenses: "200000", payouts: "0", closing: "1150000", calculationPolicy: null, feeKind: "percent", feePercentBp: "1000" };
  const stored = [{ line_type: "expense", description: "更換水龍頭", amount: "200000", date: "2026-10-20" }, { line_type: "management_fee", description: "租金百分比 10%", amount: "150000", date: null },
    { line_type: "rent", description: "測試物件", amount: "1500000", date: null }];
  const page = (headings: boolean) => renderToStaticMarkup(<document.StatementDocument v2 headings={headings} t={t} locale="zh-TW" row={older} lines={stored} />);
  const pdf = (headings: boolean) => buildStatementPdf({ ...older, headings, orgId: "org", ownerName: "Owner", audience: "owner", periodStart: row.period_start, periodEnd: row.period_end, addresses: [],
    lines: stored.map(({ line_type, ...item }) => ({ lineType: line_type, ...item })) }, "zh-TW", "gregorian", t).blocks.flatMap(block => block.kind === "rows" ? [[block.heading, ...block.rows.map(item => item.label)]] : []);
  const sum = (html: string) => tableRows(html).map(([label]) => label).filter(label => ["租金", "已繳租金", "代墊", "支出"].includes(label));
  assert.deepEqual(sum(page(true)), ["租金", "代墊"]);
  assert.deepEqual(sum(page(false)), ["已繳租金", "支出"]);
  assert.deepEqual(groupsOf(page(true)).map(([heading]) => heading), ["租金", "管理費", "代墊"]);
  assert.deepEqual(pdf(true).slice(1).map(([heading]) => heading), ["租金", "管理費", "代墊"]);
  assert.ok(pdf(true)[0].includes("租金") && pdf(true)[0].includes("代墊"));
  assert.ok(pdf(false)[0].includes("已繳租金") && pdf(false)[0].includes("支出"));
  assert.deepEqual(pdf(false).slice(1), [[t("pdf_lines"), "更換水龍頭", "租金百分比 10%", "測試物件"]]);
});

test("a note of several lines keeps its words apart in the owner's PDF", () => {
  const older = { ...row, opening: "0", rent: "0", other: "0", fee: "0", expenses: "200000", payouts: "0", closing: "-200000", calculationPolicy: null };
  const labels = buildStatementPdf({ ...older, headings: true, orgId: "org", ownerName: "Owner", audience: "owner", periodStart: row.period_start, periodEnd: row.period_end, addresses: [],
    lines: [{ lineType: "expense", description: "冷氣\r\n兩台", amount: "200000", date: "2026-10-20" }] }, "zh-TW", "gregorian", i18n.makeT("zh-TW")).blocks.flatMap(block => block.kind === "rows" ? block.rows.map(item => item.label) : []);
  assert.ok(labels.some(label => label.startsWith("冷氣 兩台")), JSON.stringify(labels));
});

test("MGT-218-AC3: of a split cost the owner reads that it is their part, on the page and in the PDF, in their language; every other line keeps its words", () => {
  const older = { ...row, opening: "0", rent: "1500000", other: "0", fee: "0", expenses: "400000", payouts: "0", closing: "1100000", calculationPolicy: null };
  const stored = [{ line_type: "expense", description: "更換水龍頭", amount: "100000", date: "2026-10-20", ownerPart: true }, { line_type: "expense", description: "repair", amount: "100000", date: "2026-10-21", ownerPart: true },
    { line_type: "expense", description: "更換水龍頭", amount: "200000", date: "2026-10-22" }, { line_type: "rent", description: "測試物件", amount: "1500000", date: null }];
  for (const [locale, headed, plain] of [
    ["zh-TW", ["更換水龍頭（屋主負擔部分）", "維修（屋主負擔部分）", "更換水龍頭"], ["更換水龍頭（屋主負擔部分）", "repair（屋主負擔部分）", "更換水龍頭", "測試物件"]],
    ["en", ["更換水龍頭 (owner's part)", "Maintenance (owner's part)", "更換水龍頭"], ["更換水龍頭 (owner's part)", "repair (owner's part)", "更換水龍頭", "測試物件"]]] as const) {
    const t = i18n.makeT(locale), text = (html: string) => html.replaceAll("&#x27;", "'");
    const page = (headings: boolean) => text(renderToStaticMarkup(<document.StatementDocument v2 headings={headings} t={t} locale={locale} row={older} lines={stored} />));
    const names = (html: string) => [...html.matchAll(/data-testid="statement-line">([^<]*)/g)].map(match => match[1]);
    const pdf = (headings: boolean) => buildStatementPdf({ ...older, headings, orgId: "org", ownerName: "Owner", audience: "owner", periodStart: row.period_start, periodEnd: row.period_end, addresses: [],
      lines: stored.map(({ line_type, ...item }) => ({ lineType: line_type, ...item })) }, locale, "gregorian", t).blocks.flatMap(block => block.kind === "rows" && block.heading ? [block.rows.map(item => item.label.split(" · ")[0])] : []);
    assert.deepEqual(names(page(true)).filter(name => name !== "測試物件"), headed);
    assert.deepEqual(pdf(true).at(-1), headed);
    assert.deepEqual(names(page(false)), plain);
    assert.deepEqual(pdf(false), [plain]);
  }
});

test("MGT-213-AC1: the fee's row by how that report was charged; a report without the new fields keeps its stored words", () => {
  const fee = (terms: object, description: string | null = "規則名稱") => statementGroupsModule.statementGroups([{ line_type: "management_fee", description, amount: "1" }], terms, "zh-TW")[0].rows[0].label;
  assert.equal(fee({ feeKind: "percent", feePercentBp: "850" }), "已確認租金的 8.5%");
  assert.equal(fee({ feeKind: "fixed" }), "固定金額");
  assert.equal(fee({ feeKind: "hybrid", feePercentBp: "1000" }), "規則名稱");
  assert.equal(fee({}), "規則名稱");
  assert.equal(fee({}, "fee"), "管理費");
  const cost = (description: string | null, date?: string) => statementGroupsModule.statementGroups([{ line_type: "expense", description, amount: "-1", date }], {}, "zh-TW")[0];
  assert.deepEqual(cost("租客"), { key: "expense", heading: "代墊", rows: [{ label: "租客", date: null, amount: "-1" }] });
  assert.equal(cost(null).rows[0].label, i18n.makeT("zh-TW")("i_expenses"));
  assert.deepEqual(statementGroupsModule.statementGroups([{ line_type: "other_income", description: "A", amount: "5" }], {}, "zh-TW").map(group => group.heading), [i18n.makeT("zh-TW")("i_other_income")],
    "an older report's sum calls it that");
  assert.deepEqual(statementGroupsModule.statementGroups([], {}, "zh-TW"), []);
});

test("MGT-197-AC5: a report without a fee setting is refused on the preview; only an administrator gets the link", async () => {
  const owner = "00000000-0000-4000-8000-000000000011";
  const show = async (role: string, rule: unknown, v3 = true, customRole?: { assigned: boolean }) => renderToStaticMarkup(await compile<StatementPage>(source("src/app/m/statements/preview/page.tsx"), {
    ...listMocks, "@/i18n/billing-preview": billingPreview, ...previewRows, "next/navigation": { redirect: () => assert.fail("unrelated redirect") }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => v3 },
    "@/server/session": { getSession: async () => ({ ...actor, kind: "staff", role, customRole }) }, "@/server/perms": { can: () => role !== "manager" },
    "@/components/dialogs": { PreviewGenerateForm: () => <button data-testid="issue" /> },
    "@/server/queries": { statementRoster: async () => [{ ...row, id: null, owner_id: owner, owner_name: "王屋主", generated: false }] },
    "@/server/statement-preview": { statementPreview: async () => ({ ...row, left: null, start: row.period_start, end: row.period_end, expenseTotal: row.expenses,
      netInput: { prepayDraws: "0" }, propertyAmounts: [], expenses: [], payments: [], rule, feeOffset: calculated.feeOffset }) },
  }).default({ searchParams: Promise.resolve({ owner, month: "2026-10" }) }));
  const admin = await show("admin", null);
  assert.match(admin, /尚未設定王屋主的管理費，無法產生報表。/);
  assert.match(admin, new RegExp(`href="/m/owners/${owner}/billing\\?report=2026-10#management-fee"[^>]*>設定管理費<`));
  assert.doesNotMatch(admin, /data-testid="issue"/);
  assert.match(await show("admin", null, true, { assigned: false }), /設定管理費<\/a>/, "custom roles on, none assigned: still an administrator");
  assert.doesNotMatch(await show("admin", null, true, { assigned: true }), /設定管理費<\/a>/);
  for (const role of ["accountant", "manager"]) {
    const html = await show(role, null);
    assert.match(html, /無法產生報表。/); assert.match(html, /請由管理員設定管理費。/);
    assert.doesNotMatch(html, /設定管理費<\/a>|data-testid="issue"/);
  }
  assert.match(await show("accountant", { name: "不收管理費" }), /data-testid="issue"/, "「不收管理費」 is a choice");
  assert.match(await show("admin", null, false), /data-testid="issue"/, "2.0 has no page to set it and keeps today's behaviour");
});

test("MGT-182-AC6: an earlier month without its report is named on the preview, with the way there instead of 「產生報表」", async () => {
  const owner = "00000000-0000-4000-8000-000000000011", year = money.taipeiToday().slice(0, 4);
  const show = async (earlier: string | null, role = "accountant", unreadable: { statementId: string; fixable: boolean } | null = null) => renderToStaticMarkup(await compile<StatementPage>(source("src/app/m/statements/preview/page.tsx"), {
    ...listMocks, "@/i18n/billing-preview": billingPreview, ...previewRows, "next/navigation": { redirect: () => assert.fail("unrelated redirect") }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => true },
    "@/server/session": { getSession: async () => ({ ...actor, kind: "staff", role }) }, "@/server/perms": { can: (_s: Session, key: string) => key !== "stmt.generate" || role !== "manager" },
    "@/components/dialogs": { PreviewGenerateForm: () => <button data-testid="issue" /> },
    "@/server/queries": { statementRoster: async () => [{ ...row, id: null, owner_id: owner, owner_name: "王屋主", generated: false }] },
    "@/server/statement-preview": { statementPreview: async () => unreadable ? assert.fail("it can't be calculated") : ({ ...row, start: row.period_start, end: row.period_end, expenseTotal: row.expenses,
      netInput: { prepayDraws: "0" }, propertyAmounts: [], expenses: [], left: null, payments: [], rule: { name: "10%" }, feeOffset: calculated.feeOffset }) },
    "@/server/owner-report-check": { previewEarlierReport: async (_s: Session, id: string, month: string) => { assert.deepEqual([id, month], [owner, "2026-10"]); return earlier && { month: earlier, unreadable }; } },
  }).default({ searchParams: Promise.resolve({ owner, month: "2026-10" }) }));
  const html = await show(`${year}-03`);
  assert.match(html, /3 月報表尚未製作，請先產生 3 月的報表。/);
  assert.match(html, new RegExp(`href="/m/statements/preview\\?owner=${owner}&amp;month=${year}-03"[^>]*>前往 3 月<`));
  assert.doesNotMatch(html, /data-testid="issue"/);
  assert.match(await show("2019-12"), /2019 年 12 月報表尚未製作，請先產生 2019 年 12 月的報表。/);
  assert.match(await show(null), /data-testid="issue"/);
  assert.doesNotMatch(await show(`${year}-03`, "manager"), /報表尚未製作/, "a person who can't make reports isn't asked to");
  // The report before it can't be read: that one is the reason, also when this one can't be calculated.
  const fix = await show(`${year}-03`, "accountant", { statementId: "s9", fixable: true }), stuck = await show(`${year}-03`, "accountant", { statementId: "s9", fixable: false });
  assert.match(fix, /目前無法讀取王屋主的 3 月報表，請更正報表。/);
  assert.match(stuck, /3 月報表目前無法更正，因此 (2026 年 )?10 月報表也無法製作。請聯絡租多啦。/);
  for (const page of [fix, stuck]) { assert.doesNotMatch(page, /data-testid="issue"|報表尚未製作/); }
  assert.match(fix, /href="\/m\/statements\/s9#correct"[^>]*>去更正</);
  assert.doesNotMatch(stuck, /去更正|class="btn/);
});

test("MGT-197-AC7: 「尚未設定」 is only for a report that isn't made yet; an issued one without a rule shows 「—」", async () => {
  const list = async (id: string | null) => renderManagerRoster([{ ...row, id, owner_id: "o1", fee_rule: null, generated: Boolean(id) }], "zh-TW", false, true);
  assert.match(await list(null), /尚未設定/);
  assert.doesNotMatch(await list("s1"), /尚未設定/);
});

test("MGT-228-AC5, AC11: staff read the note on the issued report, or that it can't be shown; the owner's page asks for nothing", async () => {
  const stored = (applied: string): leftRules.StoredReport => ({ id: row.id, month: "2026-10", ownerId: "o", currency: "TWD", older: false, held: [], report: null,
    lines: [{ expenseId: null, property: "", unit: null, name: "", date: null, bill: false, utility: false, assessed: "100000", applied }] });
  const show = async (answer: typeof reportLeft, v3 = true) => {
    reportLeft = answer;
    try {
      return renderToStaticMarkup(await compile<StatementPage>(source("src/app/m/statements/[id]/page.tsx"), { ...listMocks, "next/navigation": {}, "@/components/ui": { PageHeader: () => null },
        "@/components/statement-document": document, "@/components/pdf-download-button": { PdfDownloadButton: () => null }, "@/components/owner-net-ledger-panel": {}, "@/components/owner-report-replies": {},
        "@/server/session": { getSession: async () => ({ ...actor, kind: "staff", role: "manager" }) }, "@/server/brand-v3": { brandV3EnabledForOrg: async () => v3 },
        "@/server/queries": { statementDetail: async () => ({ statement: { ...row, status: "issued" }, lines }) }, "@/server/owner-net-ledger": { ownerNetLedgerView: async () => null },
        "@/server/owner-net-ledger-presentation": {}, "@/server/owner-finance-replies": { ownerTransferHistory: async () => null, reportRepliesView: async () => null }, "@/server/owner-finance-replies-presentation": {},
      }).default({ params: Promise.resolve({ id: row.id }) }));
    } finally { reportLeft = null; }
  };
  assert.match(await show(stored("40000")), /尚有 NT\$600 未扣<.*管理費<\/a> NT\$1,000，這份報表扣了 NT\$400，尚有 NT\$600 未扣。/);
  assert.doesNotMatch(await show(stored("100000")), /statement-left-over/);
  assert.match(await show("unreadable"), /目前無法顯示未扣的金額，請稍後再試一次。/);
  assert.match(await show({ ...stored("0"), older: true, lines: [] }), /這份報表是舊版，未保存扣款明細，因此無法顯示未扣的金額。/);
  assert.doesNotMatch(await show(stored("40000"), false), /未扣/, "2.0 stays as it is");
  for (const file of ["src/app/o/statements/[id]/page.tsx", "src/app/o/statements/page.tsx", "src/server/owner-report-v3.ts", "src/server/statement-current.ts"]) assert.doesNotMatch(source(file), /left-over/, file);
});

test("V1B-R3 / MGT-27: refused manager detail offers only the admitted correction form", async () => {
  const panel = compile(source("src/components/owner-net-ledger-panel.tsx"), {
    "next/navigation": { useRouter: () => ({}) }, "@/i18n/owner-net-ledger": { ownerNetLedgerCopy },
    "@/server/owner-net-ledger-actions": {},
  });
  for (const role of ["admin", "accountant", "manager", "maintenance", null] as const) {
    const session = { ...actor, role, kind: role ? "staff" : "owner" };
    const canRecord = role === "admin" || role === "accountant";
    const Page = compile<StatementPage>(source("src/app/m/statements/[id]/page.tsx"), {
      ...listMocks, "next/navigation": { notFound: () => assert.fail("unexpected 404") },
      "@/server/session": { getSession: async () => session },
      "@/components/statement-document": document, "@/components/pdf-download-button": pdf,
      "@/components/owner-net-ledger-panel": panel, "@/components/owner-report-replies": repliesPanel,
      "@/server/queries": { statementDetail: async () => { throw new Error("Statement unavailable"); } },
      "@/server/owner-net-ledger": { canRecoverStatement: async (s: Session, id: string) =>
        s === session && id === unavailableRow.id && canRecord },
      "@/server/owner-net-ledger-presentation": { ledgerPanelView }, "@/server/owner-finance-replies": {},
      "@/server/owner-finance-replies-presentation": {},
    }).default;
    const html = renderToStaticMarkup(await Page({ params: Promise.resolve({ id: unavailableRow.id }) }));
    const t = ownerNetLedgerCopy(actor.locale);
    assert.ok(html.includes(copy.brandV3OwnerStateCopy(actor.locale).error));
    assert.equal(html.includes('data-testid="owner-net-ledger"'), canRecord, String(role));
    assert.equal(html.includes(t.record), canRecord);
    assert.ok(!html.includes(t.none) && !html.includes(t.deliver));
    assert.doesNotMatch(html, /已變更/);
    assert.doesNotMatch(html, /statement-document|api\/pdf|replies|\$|<table/);
  }
});

// MGT-26 / MGT-27 / OWN-02 — 12/21 J7 self-test, list → preview → issued version.
test("J7 self-test #2: the list routes generation through the selected owner's preview", async () => {
  const owner_id = "00000000-0000-4000-8000-000000000011";
  const rows = [{ ...row, id: null, owner_id, generated: false }, { ...row, generated: true }];
  const html = await renderManagerRoster(rows, "zh-TW", true, true);
  const [pending, issued] = html.split("<tbody>")[1].split("</tr>");
  // R1-STMT (screens.md:151): an outline 「預覽」 row link, never a solid primary on the list.
  assert.match(pending, /<a class="btn" href="\/m\/statements\/preview\?owner=00000000-0000-4000-8000-000000000011&amp;month=2026-10"[^>]*>預覽<\/a>/);
  assert.doesNotMatch(pending + issued, /btn pri/);
  assert.match(issued, /href="\/m\/statements\/s1"/);
  assert.doesNotMatch(pending + issued, /<form|changed=1/);
  assert.match(html, /<form [^>]*action="\/m\/statements\/preview" method="get".*name="owner".*name="month"/);
  assert.doesNotMatch(await renderManagerRoster(rows, "zh-TW", false, true), />產生報表<\/a>/);
  assert.doesNotMatch(html, />產生報表<\/a>/);
  assert.match(await renderManagerRoster(rows, "zh-TW", true, false), /name="ownerContactId"/);
});

const historyTime = "2026-12-21 18:57:41.779003+00";
function statementHistoryPanels(staff: boolean, timezone: string, locale: i18n.Locale = "zh-TW", missing?: 1 | 2) {
  const snapshot = buildSnapshot({
    opening: BigInt(0), companyRent: BigInt(800000), directRent: BigInt(0), otherIncome: BigInt(0),
    managementFee: BigInt(0), expenses: BigInt(0), payouts: BigInt(500000), prepayDraws: BigInt(0),
  }, { currency: "TWD", periodStart: row.period_start, periodEnd: row.period_end, statementId: row.id, calculationFingerprint: "f" });
  const latest = { id: "v2", version_no: 2, reason: "Correction", actor_user_id: "staff-id",
    actor_role: missing === 2 ? null : "accountant", actor_name: missing === 2 ? null : "Named Accountant", created_at: historyTime, snapshot };
  const input = { statementId: row.id, locale };
  const ledger = ledgerPanelView({
    timezone, latest, versions: [latest], currency: "TWD", minorUnit: 2, canRecord: false, staff,
    original: { issuedAt: historyTime, issuedByRole: missing === 1 ? null : "admin", issuedBy: missing === 1 ? null : "Named Issuer" },
    deliveries: staff ? [{ id: "d", version_id: "v2", channel: "email", result: "accepted", adapter: "mock",
      actor_user_id: "staff-id", created_at: historyTime }] : null,
  }, input);
  const replies = repliesPanelView({ ...input, transfers: { minorUnit: 2, rows: [] }, displayedVersionId: latest.id,
    replies: { latestVersionId: latest.id, latestVersionNo: 2, confirmedCurrent: true, canReply: false,
      replies: [{ id: "r", version_id: latest.id, kind: "confirm", body: null, created_at: historyTime, actor_is_owner: true, timezone }] } });
  return { ledger, replies };
}

test("J7 self-test #3: issue, correction, delivery and reply times use the org's local minute", () => {
  for (const staff of [false, true]) {
    for (const [zone, expected] of [["Asia/Taipei", "2026-12-22 02:57"], ["America/Los_Angeles", "2026-12-21 10:57"]]) {
      const { ledger, replies } = statementHistoryPanels(staff, zone);
      assert.deepEqual(ledger.versions.map(v => v.createdAt), [expected, expected]);
      assert.equal(replies.replies?.items[0].createdAt, expected);
      if (staff) assert.equal(ledger.deliveries?.[0].createdAt, expected);
    }
  }
});

test("J7 self-test #4: owner history shows each operator's role and name or a row-local fallback (OWN-38-AC7)", async () => {
  const { OwnerReportView } = ui(undefined, {
    "@/components/owner-net-ledger-panel": compile(source("src/components/owner-net-ledger-panel.tsx"), {
      "next/navigation": { useRouter: () => ({}) }, "@/i18n/owner-net-ledger": { ownerNetLedgerCopy }, "@/server/owner-net-ledger-actions": {},
    }),
    "@/components/owner-report-replies": compile(source("src/components/owner-report-replies.tsx"), {
      "@/i18n/owner-finance-replies": { reportRepliesCopy }, "@/server/owner-finance-replies-actions": {},
    }),
  });
  const data = await model().loadOwnerReport(actor, undefined);
  for (const locale of ["zh-TW", "en"] as const) {
    const names = locale === "zh-TW" ? ["管理員Named Issuer", "會計Named Accountant"] : ["Admin Named Issuer", "Accountant Named Accountant"];
    for (const missing of [undefined, 1, 2] as const) {
      const panels = statementHistoryPanels(false, "Asia/Taipei", locale, missing);
      Object.assign(data.reports[0], panels);
      const html = renderToStaticMarkup(<OwnerReportView data={data} locale={locale} />);
      const expected = names.map((name, i) => missing === i + 1 ? null : name);
      assert.deepEqual(panels.ledger.versions.map(v => v.actor), expected);
      const copy = ownerNetLedgerCopy(locale);
      for (const [i, label] of expected.entries()) {
        const version = i === 0 ? copy.original : copy.version(2);
        assert.ok(html.includes(`<td>${version}</td><td>2026-12-22 02:57</td><td>${label ?? copy.staffActor}</td>`));
      }
      assert.doesNotMatch(html + JSON.stringify(panels), /staff-id/);
      assert.doesNotMatch(html, new RegExp(reportRepliesCopy(locale).transfersStaffNote.slice(0, 8)));
    }
    assert.deepEqual(statementHistoryPanels(true, "Asia/Taipei", locale).ledger.versions.map(v => v.actor), ["Named Issuer", "Named Accountant"]);
  }
});

test("J7 self-test #6: the transfer note's new-version sentence renders for staff only", async () => {
  const { OwnerReportReplies } = compile(source("src/components/owner-report-replies.tsx"), {
    "@/i18n/owner-finance-replies": { reportRepliesCopy }, "@/server/owner-finance-replies-actions": {},
  });
  const view = { transfers: [], replies: null };
  const staffNote = reportRepliesCopy("zh-TW").transfersStaffNote;
  assert.ok(renderToStaticMarkup(<OwnerReportReplies view={view} locale="zh-TW" staff />).includes(staffNote));
  const owner = renderToStaticMarkup(<OwnerReportReplies view={view} locale="zh-TW" />);
  assert.ok(owner.includes(reportRepliesCopy("zh-TW").transfersNote));
  assert.ok(!owner.includes(staffNote));
});

test("J7 self-test #6: transfer copy explains the deduction and the need for a new version", () => {
  assert.equal(reportRepliesCopy("zh-TW").transfersNote,
    "此為管理公司人工記錄的轉帳，會列入「公司已匯給屋主」並從應匯扣除；Condola 不經手任何資金。");
  // CoS 12/21: the version-generation instruction is for staff only; owners cannot generate versions.
  assert.equal(reportRepliesCopy("zh-TW").transfersStaffNote, "新增或沖銷轉帳後，須產生新版本，報表才會更新。");
  const en = reportRepliesCopy("en").transfersNote;
  assert.ok(en.includes(i18n.makeT("en")("i_payouts")));
  assert.match(en, /reduces the amount to transfer.*does not handle funds\.$/i);
  assert.match(reportRepliesCopy("en").transfersStaffNote, /new version.*adding or reversing/i);
});

test("J7 self-test #7: preview prices use bill currency and service periods end on the last covered day", async () => {
  const line = { description: "Rent", quantity: "1", unit_amount_minor: "800000.000000", amount_minor: "800000" };
  const payments = [{ unallocated: BigInt(0), allocations: [{ id: "a", amount_minor: "2400000", prior_minor: "0", attributed: { deposit: BigInt(0) }, residual: BigInt(0), lines: [
    { ...line, id: "1", service_period: "[2026-12-01,2027-01-01)" },
    { ...line, id: "2", service_period: "[2024-02-29,2024-03-01)", unit_amount_minor: "345.500000" },
    { ...line, id: "3", service_period: null },
  ] }] }];
  const input = { ...row, directRent: "0" };
  const html = await renderPreview(input, "zh-TW", "0", payments, true);
  assert.match(html, /單價：NT\$8,000/);
  assert.match(html, /服務期間：2026-12-01 – 2026-12-31/);
  assert.match(html, /服務期間：2024-02-29 – 2024-02-29/);
  assert.match(html, /單價：NT\$3\.455/);
  assert.ok(html.includes(billingPreview.billingPreviewCopy("zh-TW").pending));
  assert.match(html, /管理費：尚未設定/); // Spec-Change: MGT-197-AC7 — 「管理費」 and 「尚未設定」 under Brand 3.0
  assert.doesNotMatch(html, /800000\.000000|\[2026-12-01,2027-01-01\)/);
  const en = await renderPreview({ ...input, currency: "USD" }, "en", "0", payments, true);
  assert.match(en, /Unit amount: \$8,000\.00/);
  assert.match(en, /Service period: 2026-12-01 – 2026-12-31/);
  assert.equal(await renderPreview(input, "zh-TW", "0", payments, false),
    await renderPreview(input, "zh-TW", "0", payments, false, true));
  assert.match(await renderPreview(input, "zh-TW", "0", payments, false), /800000\.000000/);
});

test("Design N5 / MGT-60: R1-STMT-ONE preview uses issued amount columns and preserves the OFF definition list", async () => {
  const input = { ...row, directRent: "100", closing: "-900719925474099300" };
  const html = await renderPreview(input, "zh-TW", "0", [], true);
  assert.match(html, /<table class="t"><tbody><tr><td>期初.*?<td class="num">NT\$700<\/td>/);
  assert.match(html, /<tr class="muted"><td>屋主直收<\/td><td class="num">NT\$1<\/td>/);
  assert.match(html, /<td class="num"><span class="amount-neg">−NT\$9,007,199,254,740,993<\/span>/);
  assert.doesNotMatch(html, /<dl>/);
  assert.match(await renderPreview(input, "zh-TW"), /<dl>/);
});

test("MGT-213-AC1/AC5: the preview, staff and owner reports and both PDFs show the same two terms and one deduction", async () => {
  const { OwnerReportView } = ui();
  const draw = (child: React.ReactNode) => renderToStaticMarkup(<AppRouterContext.Provider value={{ refresh() {} } as never}>{child}</AppRouterContext.Provider>);
  const owner = "00000000-0000-4000-8000-000000000011";
  const rule = { name: "Synthetic fee", kind: "hybrid", hybrid_mode: "fixed_plus_percent", percent_bp: 750, fixed_amount_minor: "150000", minimum_minor: null };
  for (const locale of ["zh-TW", "en"] as const) for (const [rent, assessed, applied, value] of [
    [1250000, 243800, 243800, "−NT$2,438"], [60000, 154500, 60000, "−NT$600"], [0, 150000, 0, "NT$0"],
  ] as const) {
    const t = i18n.makeT(locale), label = locale === "en" ? "7.5% of confirmed rent plus NT$1,500 a month" : "已確認租金的 7.5%，加每月固定 NT$1,500";
    const note = assessed > applied ? ownerFee.ownerFeeCopy(locale).limited : null;
    const calc = { ...calculated, currency: "TWD", calculationPolicy: "calc-s3-v1" as const, rule, fee: big(applied), expenses: [],
      propertyAmounts: [{ ...calculated.propertyAmounts[1], rent: big(rent) }], feeOffset: { assessed: big(assessed), applied: big(applied), open: big(assessed - applied) } };
    const terms = statementGroupsModule.calculatedTerms(calc), stored = statementGroupsModule.statementLines(calc);
    const statement = { ...row, ...terms, currency: "TWD", opening: "0", rent: String(rent), directRent: "0", other: "0", fee: String(applied),
      expenses: "0", payouts: "0", closing: String(rent - applied), prepayDraws: "0", deposit: "0" };
    const session: Session = { ...actor, kind: "staff", role: "admin", locale };
    const preview = renderToStaticMarkup(await compile<StatementPage>(source("src/app/m/statements/preview/page.tsx"), {
      ...listMocks, "@/i18n/billing-preview": billingPreview, ...previewRows, "next/navigation": { redirect: () => assert.fail() },
      "@/server/brand-v3": { brandV3EnabledForOrg: async () => true }, "@/server/session": { getSession: async () => session },
      "@/server/perms": { can: () => true }, "@/components/dialogs": { PreviewGenerateForm: () => null },
      "@/server/queries": { statementRoster: async () => [{ ...row, id: null, owner_id: owner, generated: false }] },
      "@/server/statement-preview": { statementPreview: async () => ({ ...statement, ...calc, rent: big(rent), left: null, start: row.period_start,
        end: row.period_end, expenseTotal: big(0), netInput: { prepayDraws: "0" }, payments: [] }) },
    }).default({ searchParams: Promise.resolve({ owner, month: "2026-10" }) }));
    const data = await model({ statementDetail: async () => ({ statement, lines: stored }) }).loadOwnerReport({ ...actor, locale }, "2026-10");
    const report = data.reports[0];
    assert.ok(report && !("unavailable" in report));
    const staff = draw(<StaffReportV4 id={row.id} session={session} row={report.row} lines={stored} properties="A" left={null} ledger={null} replies={null} />);
    for (const html of [preview, staff, draw(<OwnerReportView data={data} locale={locale} />), draw(<OwnerReportViewV4 data={data} locale={locale} />)]) {
      assert.equal(html.split(label).length, 2);
      assert.ok(html.includes(value));
      assert.equal(html.includes(ownerFee.ownerFeeCopy(locale).limited), !!note);
      assert.doesNotMatch(html, /NT\$(?:1,545|945)\b/);
    }
    for (const audience of ["staff", "owner"] as const) {
      const pdf = buildStatementPdf({ ...statement, orgId: "org", ownerName: "Owner", headings: true, audience, periodStart: row.period_start,
        periodEnd: row.period_end, addresses: [], lines: stored.map(({ line_type, ...item }) => ({ lineType: line_type, ...item })) }, locale, "gregorian", t);
      assert.deepEqual(pdf.blocks.flatMap(block => block.kind === "rows" && block.heading === t("i_fee") ? block.rows : []),
        [{ label, value, ...(note ? { note } : {}) }]);
      assert.doesNotMatch(JSON.stringify(pdf.blocks), /NT\$(?:1,545|945)\b/);
    }
  }
});

test("MGT-243: in both reports a long name wraps and its amount stays whole", () => {
  const css = source("public/brand/v3/theme.css"), rule = (tail: string) => css.includes(`html[data-brand="v2"][data-brand-v3] [data-testid="statement-document"] ${tail}`);
  assert.ok(rule("table.t { width: 100%; }") && rule("td:first-child { overflow-wrap: anywhere; }") && rule("td.num { white-space: nowrap; }"));
  assert.match(source("public/brand/v4/shell.css"), /\.b4-owner-lines dt \{ flex:0 1 auto; min-width:0; overflow-wrap:anywhere; \}/, "and in 4.0");
});

test("MGT-213-AC1: incomplete terms and other hybrid modes keep the stored name", () => {
  const line = { line_type: "management_fee", description: "Synthetic name", amount: "10000" };
  const terms = { feeKind: "hybrid", feePercentBp: "750", currency: "USD" };
  for (const mode of [undefined, "percent_with_minimum", "greater_of", "fixed_plus_percent"]) {
    const partial = { ...terms, feeHybridMode: mode, feeFixedMinor: mode && mode !== "fixed_plus_percent" ? "150000" : undefined };
    assert.equal(statementGroupsModule.statementGroups([line], partial, "en")[0].rows[0].label, line.description);
  }
  const full = { ...terms, feeHybridMode: "fixed_plus_percent", feeFixedMinor: "150000" };
  assert.equal(statementGroupsModule.statementGroups([line], full, "en")[0].rows[0].label, "7.5% of confirmed rent plus $1,500.00 a month");
});

test("MGT-243 / MGT-236-AC15: when part of a fee of two parts comes back, one row says both", () => {
  const line = { line_type: "management_fee", description: "Synthetic name", amount: "76300" };
  const terms = { feeKind: "hybrid", feeHybridMode: "fixed_plus_percent", feePercentBp: "500", feeFixedMinor: "50000", feeReturned: "30000", currency: "TWD" };
  const row = (locale: "zh-TW" | "en") => statementGroupsModule.statementGroups([line], terms, locale)[0].rows[0];
  assert.deepEqual([row("zh-TW").label, row("zh-TW").under], ["已確認租金的 5%，加每月固定 NT$500，減去退租結算更正後退回的 NT$300", undefined]);
  assert.deepEqual([row("en").label, row("en").under], ["5% of confirmed rent plus NT$500 a month, less NT$300 returned after the move-out settlement was corrected", undefined]);
});
