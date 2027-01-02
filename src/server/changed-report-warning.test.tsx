// MGT-182-AC11: a changed report warns above the heading without replacing the action.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import ts from "typescript";
import type { previewEarlierReport } from "./owner-report-check";

(globalThis as { React?: typeof React }).React = React;
const load = createRequire(import.meta.url);
const source = readFileSync("src/app/m/statements/preview/page.tsx", "utf8");
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const owner = "00000000-0000-4000-8000-000000000011", month = "2026-02";
const preview = {
  currency: "TWD", start: "2026-02-01", end: "2026-02-28", calculationPolicy: "calc-s3-v1",
  opening: "2200000", rent: BigInt(3500000), other: BigInt(0), directRent: BigInt(0), fee: BigInt(300000),
  payouts: BigInt(0), closing: "5400000", expenseTotal: BigInt(0), netInput: { prepayDraws: "0" },
  rule: { name: "固定", kind: "fixed", fixed_amount_minor: "300000" },
  feeOffset: { assessed: BigInt(300000), applied: BigInt(300000), open: BigInt(0) },
  propertyAmounts: [], expenses: [], payments: [], left: null,
};

async function show(v4: boolean, note: Awaited<ReturnType<typeof previewEarlierReport>> | Error, role = "accountant", locale = "zh-TW") {
  let reads = 0;
  const mocks: Record<string, unknown> = {
    "@/server/consent-gate": { requireCurrentConsent: async () => {} },
    "@/server/session": { getSession: async () => ({ kind: "staff", role, locale }) },
    "@/server/queries": { statementRoster: async () => [{ id: null, owner_id: owner, owner_name: "王屋主", period_start: preview.start, currency: "TWD", fee_rule: "固定" }] },
    "@/server/brand-v3": { brandV3EnabledForOrg: async () => true },
    "@/server/brand-v4": { pageBrandV4: async () => v4 },
    "@/server/money": { taipeiToday: () => "2026-03-01" },
    "@/server/owner-report-check": { previewEarlierReport: async () => { reads++; if (note instanceof Error) throw note; return note; } },
    "@/server/statement-preview": { statementPreview: async () => preview },
    "@/components/dialogs": { PreviewGenerateForm: ({ label }: { label: string }) => <button data-testid="issue">{label}</button> },
  };
  const page = {} as typeof import("../app/m/statements/preview/page");
  new Function("require", "exports", js)((name: string) => mocks[name] ?? load(name), page);
  const node = await page.default({ searchParams: Promise.resolve({ owner, month }) });
  assert.equal(reads, 1);
  return renderToStaticMarkup(<AppRouterContext.Provider value={{} as never}>{node}</AppRouterContext.Provider>);
}

const warning = { month: "2026-01", currency: "TWD", correctionId: "jan" };
const sentence = "1 月報表產生後，資料已有變動。請先更正 1 月的報表，再產生此份報表。";
const needs = "需要以下角色：管理員、會計";
const support = "1 月報表產生後，資料已有變動，但目前無法在租多啦更正。請聯絡租多啦。";
for (const v4 of [false, true]) {
  const design = v4 ? "4.0" : "3.0";
  test(`${design} names January before the total and still offers February's report`, async () => {
    const html = await show(v4, warning);
    assert.equal(html.split(sentence).length, 2);
    assert.match(html, /href="\/m\/statements\/jan#correct"[^>]*>去更正</);
    assert.ok(html.indexOf(sentence) < html.indexOf("NT$54,000"));
    assert.ok(html.indexOf("jan#correct") < html.indexOf("<h1"));
    if (v4) assert.match(html, /data-testid="report-amount">NT\$54,000</);
    assert.match(html, /statement-amount-preview.*data-testid="issue"/);
    assert.match(html, /data-testid="issue">產生報表<\/button>/);
    const en = await show(v4, warning, "accountant", "en");
    assert.match(en, /Something changed after the 2026-01 report was made\. Please correct the 2026-01 report before making this one\./);
    assert.match(en, /jan#correct"[^>]*>Correct</);
    assert.match(await show(v4, { ...warning, month: "2025-12" }), /2025 年 12 月報表產生後，資料已有變動。請先更正 2025 年 12 月的報表，再產生此份報表。/);
  });

  test(`${design} keeps the warning and amounts without a correction link`, async () => {
    for (const role of ["manager", "accountant"]) {
      const html = await show(v4, { ...warning, correctionId: null }, role);
      assert.ok(html.includes(sentence));
      assert.equal(html.split(needs).length, 2);
      assert.ok(html.indexOf(sentence) < html.indexOf(needs) && html.indexOf(needs) < html.indexOf("<h1"));
      assert.match(html, /NT\$54,000/);
      assert.doesNotMatch(html, /#correct|去更正/);
      assert.doesNotMatch(html, /mailto:/);
      assert.equal(html.includes('data-testid="issue"'), role === "accountant");
    }
  });

  test(`${design} sends staff to 月結's support link when nobody can correct it`, async () => {
    for (const why of ["off", "amounts"] as const) {
      const note = { ...warning, correctionId: null, why };
      const html = await show(v4, note);
      assert.equal(html.split(support).length, 2);
      assert.ok(html.indexOf(support) < html.indexOf("<h1"));
      assert.match(html, /href="mailto:service@condola\.app">聯絡租多啦</);
      assert.doesNotMatch(html, /#correct|去更正|需要以下角色|請先更正/);
      assert.match(html, /NT\$54,000.*data-testid="issue"/);
      const en = await show(v4, note, "manager", "en");
      assert.ok(en.includes("Something changed after the 2026-01 report was made, but it can&#x27;t be corrected in Condola right now. Please contact Condola support."));
      assert.match(en, /href="mailto:service@condola\.app">Contact Condola support</);
      assert.doesNotMatch(en, /#correct|data-testid="issue"/);
      // 4.0 still says who makes a report, below, where the button would be.
      assert.equal(en.split("Needs one of these roles").length, v4 ? 2 : 1);
      assert.ok(!v4 || en.indexOf("Needs one of these roles") > en.indexOf("<h1"));
    }
  });

  test(`${design} leaves a clear preview and both earlier notes alone`, async () => {
    const clear = await show(v4, null);
    assert.match(clear, /NT\$54,000.*data-testid="issue"/);
    assert.doesNotMatch(clear, /繳款或支出已變動|#correct/);
    assert.doesNotMatch(clear, /changed-report-warning|報表產生後|mailto:/);
    assert.equal(await show(v4, { ...warning, currency: "USD" }), clear);
    for (const unreadable of [null, { statementId: "dec", fixable: true }]) {
      const html = await show(v4, { month: "2025-12", unreadable });
      assert.ok(html.includes(unreadable ? "earlier-report-unreadable" : "earlier-report-missing"));
      assert.doesNotMatch(html, /繳款或支出已變動|jan#correct|data-testid="issue"/);
      assert.doesNotMatch(html, /changed-report-warning|報表產生後|mailto:/);
    }
  });
}

test("3.0: when the last look for a changed report fails, a viewer still reads the amounts, without the warning", async () => {
  const html = await show(false, new Error("synthetic: no connection"), "manager");
  assert.match(html, /NT\$54,000/);
  assert.doesNotMatch(html, /changed-report-warning/);
});
