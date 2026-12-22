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

// Spec-Change: docs/design/r1-close.md (MGT-182a review, AC6–9).
const checks: CloseChecks = {
  canGenerate: true, bank: 0, statements: "off", changed: 0, expenses: 0, totals: [], closedAt: null,
  reportIssues: [
    { blocking: true, owner: "owner", name: "Synthetic", currency: "TWD", month: "2024-12", kind: "gap", action: "generate", id: null },
    { blocking: true, owner: "owner", name: "Synthetic", currency: "TWD", month: "2025-02", kind: "changed", action: "correct", id: "report" },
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
  assert.match(page, /報表金額資料已變動，請更正報表。/);
  assert.match(page, /href="\/m\/statements\/report#correct"[^>]*>去更正/);
  assert.doesNotMatch(page, /未啟用|屋主報表都已完成/);
  assert.match(page, /data-testid="close-month-submit"[^>]*disabled/);
});

test("MGT-182-AC7/8 no dead end can lock the close", () => {
  const warnings: CloseChecks = { ...checks, statements: 0,
    reportIssues: checks.reportIssues!.map(row => ({ ...row, blocking: false, action: null, reason: "currency" })) };
  assert.equal(closeStatus(warnings).enabled, true);
  const page = render(warnings);
  assert.match(page, /物件幣別不同，目前無法產生報表。/);
  assert.doesNotMatch(page, /去更正|前往|href="\/m\/statements/);
  assert.equal(closeStatus({ ...warnings, statements: "retry" }).enabled, false);
});

const row: Parameters<typeof reportIssues>[0]["rows"][number] = {
  owner: "owner", name: "Synthetic", currency: "TWD", id: "report", month: "2025-02",
  current: true, outside: false, unsupported: false, gap: false, active: true, mixed: false, eligible: true, partial: false, issued: true, readable: true,
  corrected: false, priorReadable: true, changed: true, opening: false, delivered: false,
};
const result = { reportingStart: "2024-01", blocking: true, admitted: true, complete: true, writer: true, delivery: true, ledger: true, rows: [row] };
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
  for (const value of [null, "true", 1, {}]) {
    assert.equal(reportIssues({ ...result, ledger: value }).issues[0].action,null);
    assert.equal(reportIssues({ ...result, delivery: value }).delivery,false);
  }
  assert.throws(() => reportIssues({ ...result, complete: false }), { key: "errors.monthCloseRetry" });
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
  assert.match(page(false), /報表金額資料已變動。/);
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
    transfers: [], rule: null, properties: [property, { ...property, property_id: "later", effective_from: "2025-05-01" }],
    payments: [payment, { ...payment, id: "excluded", property_id: "later" }],
    expenses: [{ id: "advance", property_id: "held", incurred_on: "2025-04-22", amount_minor: "10",
      status: "posted", category: "repair", description: null, receipt_file_id: null, ticket_id: null,
      utility_run_id: null, version: "5", applied: zero, assessed: BigInt(10), open: BigInt(10),
      fromRent: zero, fromUtility: zero }],
  });
  assert.deepEqual(input, {
    payments: { receipt: ["held","2025-04-30",amount,false,"owner_direct"] },
    allocations: {}, transfers: [], fee: null, expenses: { advance: ["held","2025-04-22","10",false,null] },
  });
});

test("MGT-182-AC6/9 only strict opt-in blocks, warnings keep repair links", () => {
  for (const enabled of [undefined, false, "true", null, true]) {
    const flags = { ...result, delivery: false, blocking: enabled };
    const issues = reportIssues(flags).issues;
    assert.equal(issues[0].blocking, enabled === true);
    assert.equal(issues[0].action, "correct");
    assert.equal(closeStatus({ ...checks, reportIssues: issues }).enabled, enabled !== true);
  }
});

test("MGT-182-AC6/8 classify first, retain warnings and the earliest repairable gap and opening", () => {
  const missing = { ...row, current: false, issued: false, id: null, changed: false, gap: true };
  const opening = { ...row, current: false, changed: false, opening: true };
  const issues = reportIssues({ ...result, blocking: true, rows: [
    { ...missing, month: "2024-01", partial: true }, { ...missing, month: "2024-02" },
    { ...missing, month: "2024-03" }, { ...opening, month: "2024-04", unsupported: true },
    { ...opening, month: "2024-05" }, { ...opening, month: "2024-06" },
    { ...row, month: "2024-07", current: false, changed: false },
  ] }).issues;
  assert.deepEqual(issues.map(i => [i.month,i.blocking]), [
    ["2024-01",false], ["2024-02",true], ["2024-04",false], ["2024-05",true],
  ]);
});

test("MGT-182-AC8/9 viewers get facts only, opening without delivery never asks to redeliver", () => {
  const issues = reportIssues({ ...result, delivery: false, rows: [
    { ...row, changed: false, opening: true }, { ...row, month: "2025-01" },
    { ...row, month: "2024-12", gap: true, issued: false, id: null },
  ] }).issues;
  const page = (canGenerate: boolean, locale: "en" | "zh-TW") => renderToStaticMarkup(createElement(StatementIssues, {
    month: row.month, issues, canGenerate, locale,
  }));
  assert.match(page(true,"en"), /opening balance.*changed/i);
  assert.match(page(true,"en"), /report#correct/);
  assert.doesNotMatch(page(true,"en"), /deliver|[\u4e00-\u9fff]/i);
  assert.doesNotMatch(page(false,"zh-TW"), /請|前往|去更正|href=/);
  assert.doesNotMatch(page(false,"en"), /correct|generate|href=/i);
  assert.match(page(true,"zh-TW"), /期初.*已變動/);
});

test("MGT-182-AC9 descriptions, attachments, ticket and approved-to-posted changes do not change money", () => {
  const zero = BigInt(0);
  const source = { id: "cost", property_id: "held", incurred_on: "2025-04-12", amount_minor: "100",
    status: "approved", category: "repair", description: null, receipt_file_id: null, ticket_id: null,
    utility_run_id: null, version: "1", applied: zero, assessed: BigInt(100), open: BigInt(100), fromRent: zero, fromUtility: zero };
  const input = { start: "2025-04-01", end: "2025-04-30", properties: [{ property_id: "held", ownership_id: "term",
    effective_from: "2025-04-01", effective_to: null, name: "Synthetic", currency: "TWD", owner_version: "1", property_version: "1" }],
    payments: [], transfers: [], rule: null, expenses: [source] };
  const before = statementMoneyInputs(input);
  assert.deepEqual(statementMoneyInputs({ ...input, expenses: [{ ...source, status: "posted", description: "Synthetic",
    ticket_id: "work", receipt_file_id: "receipt", category: "cleaning" }] }), before);
  assert.notDeepEqual(statementMoneyInputs({ ...input, expenses: [{ ...source, category: "utility" }] }), before);
  assert.notDeepEqual(statementMoneyInputs({ ...input, transfers: [{ transaction_id: "transfer", property_id: null,
    amount: "3000000", source_id: null, reverses_transaction_id: null, kind: "owner_payout" }] }), before);
});

test("MGT-182-AC9 fee operands and allocation chronology, including the electricity-credit exception", () => {
  const zero = BigInt(0);
  const rule = { id:"fee",agreement_id:"agreement",agreement_version:"1",version:"1",kind:"percent",
    hybrid_mode:null,percent_bp:500,fixed_amount_minor:null,minimum_minor:null,name:"Synthetic" };
  const line = { id:"l",version:"1",charge_type:"credit",amount_minor:"-100",description:"Synthetic",service_period:null,
    quantity:"1",unit_amount_minor:"-100" };
  const allocation = { id:"a",version:"1",payment_id:"p",paid_on:"2025-02-01",confirmed_at:null,amount_minor:"4000",
    invoice_id:"i",invoice_version:"1",invoice_status:"paid",prior_minor:"2000",history_hash:null,lines:[line],
    attributed:{rent:zero,utility:zero,deposit:zero,other:zero},residual:zero };
  const payment = { id:"p",property_id:"held",property_name:"Synthetic",version:"1",status:"confirmed",paid_on:"2025-02-01",
    amount_minor:"4000",is_deposit:false,collector:"company" as const,allocations:[allocation],unallocated:zero };
  const data = { start:"2025-02-01",end:"2025-02-28",payments:[payment],expenses:[],transfers:[],rule,
    properties:[{property_id:"held",ownership_id:"term",effective_from:"2025-01-01",effective_to:null,currency:"TWD",
      name:"Synthetic",owner_version:"1",property_version:"1"}] };
  const original = statementMoneyInputs(data);
  assert.deepEqual(statementMoneyInputs({ ...data,rule:{ ...rule,name:"Renamed",fixed_amount_minor:"100" } }),original);
  assert.notDeepEqual(statementMoneyInputs({ ...data,rule:{ ...rule,percent_bp:600 } }),original);
  line.description = "Synthetic renamed";
  assert.deepEqual(statementMoneyInputs(data),original);
  line.description = "沖銷電費";
  assert.notDeepEqual(statementMoneyInputs(data),original);
  line.description = "Synthetic";
  allocation.prior_minor = "0";
  assert.notDeepEqual(statementMoneyInputs(data),original);
});

test("MGT-182-AC9 current delivery still applies independently of the optional historical gate", () => {
  for (const blocking of [true,false]) {
    const issued = { ...row, changed: false };
    assert.equal(reportIssues({ ...result, blocking, rows:[issued] }).issues[0].blocking,true);
    assert.deepEqual(reportIssues({ ...result, blocking, rows:[{ ...issued,current:false }] }).issues,[]);
    const opening = reportIssues({ ...result, delivery:false, blocking, rows:[{ ...issued,opening:true }] }).issues[0];
    assert.equal(opening.blocking,blocking);
    assert.equal(opening.redeliver,false);
    const warning = reportIssues({ ...result, blocking, rows:[{ ...row,delivered:true }] }).issues[0];
    assert.equal(warning.blocking,blocking);
  }
});

test("MGT-182-AC7/9 an issued mixed-currency row only warns, and OFF also makes a mandated opening advisory", () => {
  const opening = { ...row, opening: true, changed: false, delivered: true };
  for (const mandated of [false,true]) {
    const gate = { ...result, blocking:false, rows:[{ ...opening,mandated }] };
    assert.equal(reportIssues(gate).issues[0].blocking,false);
    assert.equal(reportIssues({ ...gate, delivery:false }).issues[0].blocking,false);
  }
  const mixed = assess({ mixed:true, changed:false });
  assert.equal(mixed.kind,"currency");
  assert.equal(mixed.blocking,false);
  assert.equal(mixed.action,null);
});

// Spec-Change: docs/design/r1-close.md (MGT-182a explicit reporting start).
test("MGT-182-AC6/9 trial history cannot claim an in-scope gap or opening", () => {
  const gap = { ...row, current:false, issued:false, id:null, changed:false, gap:true };
  const opening = { ...row, current:false, changed:false, opening:true };
  for (const blocking of [false,true]) {
    const input = { ...result, reportingStart:"2025-02", blocking, delivery:false, rows:[
      { ...row, current:false, month:"2010-01" }, { ...gap, month:"2010-02" },
      { ...opening, month:"2025-01" }, { ...gap, month:"2025-02" },
      { ...opening, month:"2025-03" }, { ...row, month:"2025-04" },
    ] };
    const issues = reportIssues(input).issues;
    assert.deepEqual(issues.map(i => [i.month,i.blocking]),[
      ["2010-01",false],["2010-02",false],["2025-01",false],
      ["2025-02",blocking],["2025-03",blocking],["2025-04",blocking],
    ]);
    assert.equal(closeStatus({ ...checks, reportIssues:issues.slice(0,3) }).enabled,true);
    assert.equal(closeStatus({ ...checks, reportIssues:issues }).enabled,!blocking);
  }
});

test("MGT-182-AC6/8/9 absent, malformed or future starts leave every statement check advisory", () => {
  for (const reportingStart of [undefined,null,{},["2025-01"],202501,"","0000-01","2025-1","2024-00","2024-13",
    "2024-01-01"," 2024-01","2024-01\n","2025-03","2099-12"]) {
    const input = { ...result, reportingStart, rows:[
      { ...row, owner:"A", changed:false, opening:true, mandated:true },
      { ...row, owner:"B", issued:false, id:null, changed:false },
      { ...row, owner:"C", delivered:true },
    ] };
    const issues = reportIssues(input).issues;
    assert.deepEqual(issues.map(i => [i.kind,i.blocking]),[
      ["opening",false],["deliver",false],["prepare",false],["changed",false],
    ],String(reportingStart));
    assert.ok(closeStatus({ ...checks, statements:0, reportIssues:issues }).enabled);
  }
});

test("MGT-182-AC6/9 earlier warnings describe facts and keep optional writer links in both locales", () => {
  const input = { ...result, reportingStart:"2025-03", delivery:false, rows:[
    { ...row, owner:"A", gap:true, issued:false, id:null },
    { ...row, owner:"B", changed:false, opening:true }, row,
  ] };
  const { issues } = reportIssues(input);
  for (const locale of ["zh-TW","en"] as const) {
    const html = renderToStaticMarkup(createElement(StatementIssues, { month:"2025-04", issues, canGenerate:true, locale }));
    assert.match(html,/preview\?owner=A/);
    assert.match(html,/#correct/);
    assert.match(html,locale === "en" ? /is missing/ : /尚未製作/);
    assert.doesNotMatch(html,/請|您|去更正|Generate it first|Correct the statement|redeliver/i);
  }
});

test("MGT-182-AC6/9 the same instant falls on different sides of the start in each org calendar", async () => {
  const { currentStatementMonth } = await import("./statement-reporting");
  const now = new Date("2025-02-01T02:00:00Z");
  for (const [timezone, expected] of [["Asia/Taipei","2025-02"],["America/Los_Angeles","2025-01"]]) {
    const session = { userId:"staff", orgId:"synthetic", environment:"sandbox" } as import("./types").Session;
    const transaction: typeof import("./db").tx = async (user, read, scope) => {
      assert.equal(user,session.userId);
      assert.deepEqual(scope,{ orgId:session.orgId, environment:session.environment });
      return read({ query: async (sql: string, args: unknown[]) => {
        assert.match(sql,/FROM public.organizations WHERE id=\$1/);
        assert.deepEqual(args,[session.orgId]);
        return { rows:[{ timezone }] };
      } } as unknown as import("pg").Client);
    };
    const month = await currentStatementMonth(session,now,transaction);
    assert.equal(month,expected);
    const issues = reportIssues({ ...result, reportingStart:"2025-02", rows:[{ ...row, month, delivered:true }] }).issues;
    assert.equal(issues[0].blocking,expected === "2025-02");
  }
});
