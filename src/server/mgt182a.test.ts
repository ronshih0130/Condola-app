import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MonthCloseChecklist } from "../components/v3/m/month-close";
import { closeStatus, type CloseChecks } from "./b3-month-close";
import { reportIssues } from "./statement-money";
import { statementMoneyInputs } from "./statement-version-detail";
import { statementIssueCopy } from "../i18n/lanes/brand-v3-close";
import { StatementIssues } from "../components/v3/m/statement-issues";

const checks: CloseChecks = {
  bank: 0, statements: "off", changed: 0, expenses: 0, totals: [], closedAt: null,
  reportIssues: [
    { owner: "owner", name: "Synthetic", currency: "TWD", month: "2024-12", kind: "gap", action: "generate", id: null },
    { owner: "owner", name: "Synthetic", currency: "TWD", month: "2025-02", kind: "changed", action: "correct", id: "report" },
  ],
};
function render(input: CloseChecks) {
  return renderToStaticMarkup(createElement(MonthCloseChecklist,
    { checks: input, month: "2025-02", locale: "zh-TW", action: async () => {} }));
}

test("MGT-182-AC6/9 delivery off still blocks skipped money and stale reports, with direct actions", () => {
  for (const issue of checks.reportIssues!) {
    assert.equal(closeStatus({ ...checks, reportIssues: [issue] }).enabled, false);
  }
  const page = render(checks);
  assert.match(page, /Synthetic/);
  assert.match(page, /2024 年 12 月報表尚未製作，請先產生 2024 年 12 月的報表。/);
  assert.match(page, /前往 2024 年 12 月/);
  assert.ok(page.includes("/m/statements/preview?owner=owner&amp;month=2024-12"));
  assert.match(page, /2025-02/);
  assert.match(page, /繳款或支出已變動，請更正報表。/);
  assert.match(page, /href="\/m\/statements\/report#correct"[^>]*>去更正/);
  assert.doesNotMatch(page, /未啟用|屋主報表都已完成/);
  assert.match(page, /data-testid="close-month-submit"[^>]*disabled/);
});

test("MGT-182-AC7/8 no dead end can lock the close", () => {
  const warnings: CloseChecks = { ...checks, statements: 0,
    reportIssues: checks.reportIssues!.map(row => ({ ...row, action: null, reason: "currency" })) };
  assert.equal(closeStatus(warnings).enabled, true);
  const page = render(warnings);
  assert.match(page, /物件幣別不同，目前無法產生報表。/);
  assert.doesNotMatch(page, /去更正|前往|href="\/m\/statements/);
  assert.equal(closeStatus({ ...warnings, statements: "retry" }).enabled, false);
});

const row: Parameters<typeof reportIssues>[0]["rows"][number] = {
  owner: "owner", name: "Synthetic", currency: "TWD", id: "report", month: "2025-02",
  unsupported: false, gap: false, active: true, mixed: false, eligible: true, partial: false, issued: true, readable: true,
  corrected: false, priorReadable: true, changed: true, opening: false, delivered: false,
};
const result = { admitted: true, complete: true, writer: true, delivery: true, ledger: true, rows: [row] };
const assess = (changes: Partial<typeof row>) => reportIssues({ ...result, rows: [{ ...row, ...changes }] }).issues[0];

test("MGT-182-AC6/9 both flags and all four combinations, no fabricated off on read failure", () => {
  for (const ledger of [true,false]) for (const delivery of [true,false]) {
    const flags = { ...result, ledger, delivery };
    const gap = { ...row, id: null, gap: true, issued: false, changed: false };
    const changed = reportIssues(flags).issues[0];
    assert.equal(changed.kind,"changed");
    assert.equal(changed.action,ledger ? "correct" : null);
    assert.equal(reportIssues({ ...flags, rows: [gap] }).issues[0]?.action,"generate");
    assert.equal(reportIssues({ ...flags, rows: [{ ...row, changed: false }] }).issues[0]?.action,
      ledger && delivery ? "deliver" : undefined);
  }
  for (const problem of [{ ledger: null }, { delivery: null }, { complete: false }]) {
    assert.throws(() => reportIssues({ ...result, ...problem }), { key: "errors.monthCloseRetry" });
  }
  assert.throws(() => reportIssues({ ...result, admitted: false }), { key: "errors.forbidden" });
});

test("MGT-182-AC7/8 working recovery only, including an archived owner's issued report", () => {
  for (const changes of [{ unsupported: true }, { mixed: true }, { eligible: false }, { partial: true }, { priorReadable: false },
    { readable: false }, { gap: true, issued: false, id: null, active: false }, { gap: true, issued: false }]) {
    assert.equal(assess(changes).action,null);
  }
  assert.equal(reportIssues({ ...result, writer: false }).issues[0]?.action, null);
  assert.equal(assess({ active: false }).action,"correct");
  assert.equal(assess({ readable: false, corrected: true }).action,"correct");
  assert.equal(assess({ changed: false, opening: true }).kind,"opening");
  assert.equal(assess({ changed: false, delivered: true }),undefined);
});

test("MGT-182-AC6/8/9 list uses the approved copy and hides writer actions for viewers", () => {
  const copy = statementIssueCopy("2025-01","2025-02");
  assert.equal(copy.gap,"1 月報表尚未製作，請先產生 1 月的報表。");
  assert.equal(copy.go,"前往 1 月");
  assert.equal(copy.unavailable,"目前無法載入，請再試一次。");
  const page = (canGenerate: boolean) => renderToStaticMarkup(createElement(StatementIssues, {
    month: row.month, issues: [assess({}), assess({ readable: false })], canGenerate,
  }));
  assert.match(page(true), /#correct/);
  assert.match(page(false), /繳款或支出已變動，請更正報表。/);
  assert.doesNotMatch(page(false), /href=|去更正/);
});

test("MGT-182-AC9 private facts preserve unallocated, unapplied and direct money without row timestamps", () => {
  const amount = "9007199254740993";
  const property = { property_id: "held", ownership_id: "term", effective_from: "2025-04-15",
    effective_to: null, name: "Synthetic", currency: "TWD", owner_version: "1", property_version: "1" };
  const payment = { id: "receipt", property_id: "held", property_name: property.name, version: "1", status: "confirmed",
    paid_on: "2025-04-30", amount_minor: amount, is_deposit: false, collector: "owner_direct" as const,
    allocations: [], unallocated: BigInt(amount) };
  const zero = BigInt(0);
  const input = statementMoneyInputs({
    start: "2025-04-01", end: "2025-04-30",
    properties: [property, { ...property, property_id: "later", effective_from: "2025-05-01" }],
    payments: [payment, { ...payment, id: "excluded", property_id: "later" }],
    expenses: [{ id: "advance", property_id: "held", incurred_on: "2025-04-22", amount_minor: "10",
      status: "posted", category: "repair", description: null, receipt_file_id: null, ticket_id: null,
      utility_run_id: null, version: "5", applied: zero, assessed: BigInt(10), open: BigInt(10),
      fromRent: zero, fromUtility: zero }],
  });
  assert.deepEqual(input, {
    payments: { receipt: ["held","2025-04-30",amount,false,"owner_direct"] },
    expenses: { advance: ["held","2025-04-22","10","posted","repair",null,null,null,null] },
  });
});
