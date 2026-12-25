import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { MonthCloseV4 } from "../components/v4/month-close";
import { MonthCloseChecklist } from "../components/v3/m/month-close";
import type { CloseChecks } from "./b3-month-close";
import type { ReportProblem } from "./owner-report-problem";

const clear: CloseChecks = { bank: 0, statements: 0, changed: 0, expenses: 0, reports: 0, totals: [], closedAt: null, reportProblems: [] };
const run = { id: "run", property: "測試公寓", unit: "2 樓", currency: "TWD", start: "2026-11-01", end: "2026-11-30", status: "approved", bill: "240000", tenant: "190000", owner: "30000", inputs: null,
  reconciliation: { bill: 240000, tenant: 190000, owner: 30000, publicAmount: 20000, gap: 0, remainder: 0, difference: 0 } };
const problem = (kind: ReportProblem["kind"], by: ReportProblem["by"], owner: string, month: string, more: Partial<ReportProblem> = {}): ReportProblem => ({ kind, by, ownerId: `id-${owner}`, owner, month, statementId: "s1", ...more });
type Props = React.ComponentProps<typeof MonthCloseV4>;
const base: Props = { locale: "zh-TW", month: "2026-11", today: "2026-12", checks: clear, left: [], utility: [run], justClosed: false, backToMore: false, action: async () => {} };
const close = (checks: Partial<CloseChecks> = {}, props: Partial<Props> = {}) => renderToStaticMarkup(<MonthCloseV4 {...base} {...props} checks={{ ...clear, ...checks }} />);
const order = (html: string, ...parts: string[]) => { let at = -1; for (const part of parts) { const next = html.indexOf(part, at + 1); assert.ok(next > at, `${part} comes next`); at = next; } };
const button = (html: string) => html.match(/<button type="button"[^>]*data-testid="close-month-submit"[^>]*>/)![0];

test("月結 in 4.0: what is left stands first, the reports last of it, then what is done; the button that can't be used ends the page", () => {
  const html = close({ reports: 2, bank: 1, statements: 3 });
  order(html, "11 月月結：還有 3 件事尚未處理完。", "全部處理完才能月結。", ">待你處理<", 'data-check="reports"', 'data-check="bank"', 'data-check="statements"', ">已完成<", 'data-check="expenses"', 'data-check="totals"', "電費核對", "close-month-submit");
  assert.match(button(html), /disabled=""/);
  assert.match(html, /href="\/m\/bank\?month=2026-11">去對帳/);
  assert.match(html, /href="\/m\/statements\?month=2026-11">去做/);
});

test("月結 in 4.0: when it can be closed the button stands under the title and nothing is left to do", () => {
  const html = close();
  order(html, "11 月月結：所有項目皆已處理完。", "close-month-submit", ">已完成<", 'data-check="reports"');
  assert.doesNotMatch(html, /待你處理|全部處理完才能月結/);
  assert.doesNotMatch(button(html), /disabled/);
  assert.match(html, /<form class="b4-close-end"[^>]*><input type="hidden"[^>]*name="month" value="2026-11"\/>/, "the month goes with it");
  assert.match(html, /^<div class="b4">/, "one element around everything: the panel has the 4.0 styles only inside it");
  order(html, "<dialog", "完成 2026 年 11 月月結？", "月結後無法重新開啟。", "11 月和更早月份的金額都會固定，要修改只能更正並重新交付。", 'name="note"', 'data-testid="close-month-confirm"', "完成 11 月月結", "取消", "</form>");
  assert.doesNotMatch(html, /這個月|完成月結/, "the month is named: it is closed in the month after");
  order(close({}, { locale: "en" }), "<dialog", "A closed month can&#x27;t be opened again.", "Amounts for 2026-11 and all earlier months are fixed; changes need a correction and a new report.", 'data-testid="close-month-confirm"', "Close 2026-11");
});

test("月結 in 4.0: the reason a month can't be closed is the title, and the way on is one press away", () => {
  const early = close({ notEnded: true, bank: 12 }, { month: "2026-12" });
  assert.match(early, /<h1[^>]*>12 月尚未結束，月底後才能月結。<\/h1><p[^>]*>12 月月結：還有 1 件事尚未處理完。<\/p>/);
  assert.doesNotMatch(early, /month=2027-01/, "a month that hasn't begun is not offered");
  const earlier = close({ notEnded: true, earlier: "2026-11" }, { month: "2026-12" });
  assert.match(earlier, /<h1[^>]*>請先完成 11 月月結。<\/h1><\/header>/);
  assert.match(earlier, /<a class="b4-btn pri wide b4-close-go"[^>]*href="\/m\/close\?month=2026-11"[^>]*>前往 11 月月結<\/a>/);
  assert.match(button(earlier), /disabled=""/);
  assert.doesNotMatch(button(earlier), / pri/, "one main button");
});

test("月結 in 4.0: every owner's report line keeps its sentence and its own way on", () => {
  const html = close({ statements: 2, reportProblems: [problem("earlier", "me", "甲屋主", "2026-10"), problem("payment", "me", "乙屋主", "2026-11"), problem("transfer", "colleague", "丙屋主", "2026-11")] });
  assert.match(html, /<b>甲屋主 · 10 月<\/b><p>10 月報表尚未製作，請先產生 10 月的報表。<\/p><\/div><a class="b4-btn" href="\/m\/statements\/preview\?owner=id-甲屋主&amp;month=2026-10">前往 10 月<\/a>/);
  assert.match(html, /繳款或支出已變動，請更正報表。<\/p><\/div><a class="b4-btn" href="\/m\/statements\/s1#correct">去更正<\/a>/);
  assert.match(html, /請由管理員，或可以製作屋主報表的同事處理。<\/p><\/div><\/li>/, "nobody is sent where they may not act");
});

test("MGT-182, MGT-218-AC4 in 4.0: what only warns stands above the button, with its box and never counted as left", () => {
  const html = close({ unbooked: { count: 1, repairId: "r1" }, reportProblems: [problem("unreadable", "nobody", "甲屋主", "2026-11")] });
  order(html, "可以月結，但還有 2 項請先查看", "目前無法讀取甲屋主的 11 月報表", "再試一次", "有 1 筆修繕費用尚未記帳。", "/m/tickets/r1", 'name="unreadReports"', "close-month-submit", ">已完成<");
  assert.doesNotMatch(html, /待你處理|checked/);
  assert.match(html, /value="id-甲屋主:2026-11"/);
  assert.match(html, /<li data-check="statements" data-state="look"[^>]*><div><b>屋主報表<\/b><p class="b4-st warn">目前無法讀取甲屋主的 11 月報表[^<]*<\/p><\/div><a class="b4-btn"[^>]*>再試一次<\/a><\/li>/, "one warning is one row");
  assert.doesNotMatch(html, /b4-close-sub/);
  const two = close({ reportProblems: ["甲屋主", "乙屋主"].map(owner => problem("unreadable", "nobody", owner, "2026-11")) });
  assert.equal(two.match(/class="b4-close-sub"/g)?.length, 2, "two stand under the heading");
});

test("月結 in 4.0: a row that can't be read says so and can be read again; a feature that is off is no work", () => {
  const html = close({ bank: "retry", statements: "off", expenses: null });
  assert.match(html, /data-check="bank" data-state="unread">.*?role="alert">暫時無法讀取，請稍後再試一次。<\/p><\/div><a class="b4-btn" href="\/m\/close\?month=2026-11">再試一次<\/a>/);
  assert.match(html, /data-check="expenses" data-state="unread">.*?role="alert">[^<]+<\/p><\/div><a class="b4-btn" href="\/m\/close\?month=2026-11">再試一次<\/a><\/li>/, "its sentence asks to try again too");
  order(html, ">已完成<", 'data-check="statements" data-state="off"', "未啟用");
});

test("月結 in 4.0: 電費核對 is folded, and open when something doesn't fit or can't be checked", () => {
  const power = (difference: number | null) => close({}, { utility: [{ ...run, reconciliation: difference === null ? null : { ...run.reconciliation, difference } }] }).match(/<details[^>]*>/)![0];
  assert.doesNotMatch(power(0), /open/);
  assert.match(power(100), /open/);
  assert.match(power(null), /open/);
  assert.doesNotMatch(close({}, { utility: null }), /電費核對/, "not for a reader without the right");
  assert.doesNotMatch(close(), /approved/, "never the stored status word");
});

test("月結 in 4.0: a closed month has no button; right after closing it leads to the next one", () => {
  const after = close({ closedAt: "2026-12-01 10:00" }, { justClosed: true });
  order(after, "11 月已月結。", "電費核對", "12 月尚未結束，月底後才能月結。", "前往 12 月月結");
  assert.doesNotMatch(after, /<form|待你處理/);
  const old = close({ closedAt: "2026-12-01 10:00" }, { month: "2025-10", left: [{ ownerId: "o", owner: "甲屋主", currency: "TWD", left: "120000" }] as never });
  order(old, "2025 年 10 月已月結。", "未扣", "/m/statements?month=2025-10");
  assert.doesNotMatch(old, /close-next/);
  const raced = close({ closedAt: "2026-12-01 10:00" }, { justClosed: true, notice: { text: "同事已先完成", raced: true } });
  assert.match(raced, /class="b4-note" role="status" data-testid="error-banner"/);
  assert.match(close({}, { notice: { text: "請再試一次", raced: false } }), /class="b4-note danger" role="alert" data-testid="error-banner"/);
});

test("月結: 4.0 says and links what 3.0 does, for every state of the checks", () => {
  const fields = (html: string) => [...html.matchAll(/<input[^>]*>/g)].map(([tag]) => `${tag.match(/name="([^"]*)"/)?.[1]}=${tag.match(/value="([^"]*)"/)?.[1] ?? ""}`).sort();
  const text = (html: string) => html.replace(/<dialog[^]*?<\/dialog>/g, "").replace(/<script[^]*?<\/script>/g, "");
  const states: Partial<CloseChecks>[] = [{ bank: 2 }, { reports: 1, reportsMonth: "2026-10" }, { expenses: 4 }, { statements: 1, changed: 1 }, { undelivered: 2 }, { reportProblems: [problem("fee", "me", "甲屋主", "2026-11")] },
    { reportProblems: [problem("mixed", "nobody", "甲屋主", "2026-11"), problem("unreadable", "nobody", "乙屋主", "2026-10", { missing: "2026-11" })] }, {}, { reportProblems: [problem("opening", "nobody", "甲屋主", "2026-11", { why: "amounts" })] },
    { totals: [{ currency: "TWD", billed: "100000", confirmed: "50050", open: "50000", issues: [] }] }, { totals: [{ currency: "TWD", billed: "100000", confirmed: "50000", open: "50000", issues: [] }] }];
  for (const checks of states) {
    const was = renderToStaticMarkup(<MonthCloseChecklist locale="zh-TW" month="2026-11" today="2026-12" checks={{ ...clear, ...checks }} action={async () => {}} />), now = close(checks), old = text(was), html = text(now);
    assert.equal(button(now).includes("disabled"), button(was).includes("disabled"), "it can be closed in both or in neither");
    if (!button(was).includes("disabled")) assert.deepEqual(fields(now), fields(was), "the same is sent");
    const links = [...old.matchAll(/href="([^"]+)"/g)].map(match => match[1]), sentences = [...old.matchAll(/(?:<(?:p|strong)>|<\/strong>)([^<]+)</g)].map(match => match[1].trim()).filter(Boolean);
    assert.ok(sentences.length > 4, "3.0 says something to compare");
    for (const part of [...links.map(link => `href="${link}"`), ...sentences]) assert.ok(html.includes(part), `${JSON.stringify(checks)}: ${part}`);
  }
});

const CLOSE = async () => {};
const requireHere = createRequire(import.meta.url);
/** /m/close with the reads stood in for; the rest is the real module. */
async function page(v4: boolean, params: Record<string, string>, money = true) {
  const code = ts.transpileModule(readFileSync("src/app/m/close/page.tsx", "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
  const actor = { orgId: "org", userId: "user", locale: "zh-TW", kind: "staff" }, seen: Props[] = [], exports: { default?: (props: unknown) => Promise<React.ReactElement> } = {};
  const mocks: Record<string, unknown> = {
    "@/server/b017-custom-role-governance": { guardEffectiveSession: async (_: unknown, right: string) => { assert.equal(right, "month.close"); return actor; } }, "@/server/consent-gate": { requireCurrentConsent: async () => {} },
    "@/server/session": { getSession: async () => actor }, "@/server/b3-month-close": { monthCloseReadiness: async () => clear, monthToClose: async () => "2026-10" }, "@/server/report-left-over": { readMonthLeft: async () => [] },
    "@/server/perms": { can: () => true }, "@/server/auth-actions": { actionCloseMonth: CLOSE }, "@/server/money": { taipeiToday: () => "2026-12-22" }, "@/server/db": {}, "@/server/org-guard": {},
    "@/server/brand-v4": { pageBrandV4: async (org: string) => { assert.equal(org, "org"); return v4; } }, "@/server/nav-v3": { tabsFor: () => money ? [{ id: "money" }] : [] },
    "@/server/utility-reconciliation": { utilityReconciliation: async () => [run] }, "@/components/v4/month-close": { MonthCloseV4: (props: Props) => { seen.push(props); return <i data-v4 />; } },
  };
  new Function("require", "exports", code)((name: string) => name in mocks ? mocks[name] : requireHere(name.startsWith("@/") ? resolve("src", name.slice(2)) : name), exports);
  return { html: renderToStaticMarkup(await exports.default!({ searchParams: Promise.resolve(params) })), seen };
}
test("/m/close: 4.0 only where the company has it, on the same month and reads; otherwise the 3.0 page as it is", async () => {
  const off = await page(false, { month: "2026-11" });
  assert.match(off.html, /class="v3-close"/);
  assert.equal(off.seen.length, 0);
  const on = await page(true, {}, false);
  assert.equal(on.html, "<i data-v4=\"true\"></i>");
  assert.deepEqual([on.seen[0].month, on.seen[0].today, on.seen[0].backToMore, on.seen[0].justClosed, on.seen[0].notice], ["2026-10", "2026-12", true, false, undefined]);
  assert.equal(on.seen[0].action, CLOSE);
  assert.deepEqual([on.seen[0].checks, on.seen[0].left, on.seen[0].utility], [clear, [], [run]]);
  const raced = (await page(true, { month: "2026-11", error: "errors.monthClosedFirst" })).seen[0];
  assert.deepEqual([raced.notice, raced.justClosed, raced.backToMore], [{ text: "同事已先完成 11 月月結，你這次的操作未儲存。請重新整理。", raced: true }, true, false]);
  assert.equal((await page(true, { month: "2026-11", error: "errors.monthClosePending" })).seen[0].notice?.raced, false);
  assert.equal((await page(true, { month: "2026-11", saved: "1" })).seen[0].justClosed, true);
});
