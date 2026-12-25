import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { makeT } from "../i18n";
import { errorText } from "../i18n/errors";
import { MonthCloseChecklist } from "../components/v3/m/month-close";
import { closeStatus, type CloseChecks } from "./b3-month-close";
import type { ReportProblem } from "./owner-report-problem";

// MGT-182-AC1/AC6/AC9 on 月結: Design's words, who can put it right, and what the button does.
const clear: CloseChecks = { bank: 0, statements: 0, changed: 0, undelivered: 0, reportProblems: [], expenses: 0, reports: 0, totals: [], closedAt: null };
const problem = (kind: ReportProblem["kind"], by: ReportProblem["by"], more: Partial<ReportProblem> = {}): ReportProblem =>
  ({ kind, by, ownerId: "o1", owner: "林屋主", month: "2030-11", statementId: "s1", ...more });
const render = (changes: Partial<CloseChecks>, locale: "zh-TW" | "en" = "zh-TW") =>
  renderToStaticMarkup(createElement(MonthCloseChecklist, { month: "2030-11", today: "2030-12", locale, checks: { ...clear, ...changes }, action: async () => {} }));
const line = (html: string) => html.match(/<li data-check="statements"[^]*?<\/li>/)?.[0] ?? "";
const off = (html: string) => /<button[^>]*data-testid="close-month-submit"[^>]*disabled/.test(html);

test("a report that isn't made is counted, also with report delivery off", () => {
  const html = render({ statements: 2 });
  assert.match(line(html), /<strong>2 份屋主報表尚未製作<\/strong>/);
  assert.match(line(html), /href="\/m\/statements\?month=2030-11"[^>]*>去做</);
  assert.ok(off(html));
  assert.match(line(render({})), /<strong>屋主報表都已完成<\/strong>/);
  assert.equal(off(render({})), false);
  const undelivered = render({ undelivered: 1 });
  assert.match(line(undelivered), /<p>1 份屋主報表尚未交付<\/p>/);
  assert.ok(off(undelivered));
});

test("each case that somebody can put right holds the month, with Design's sentence and one place to go", () => {
  const cases: [ReportProblem, string, string | null][] = [
    [problem("earlier", "me", { month: "2030-10" }), "10 月報表尚未製作，請先產生 10 月的報表。", 'href="/m/statements/preview?owner=o1&amp;month=2030-10">前往 10 月<'],
    [problem("earlier", "me", { month: "2029-12" }), "2029 年 12 月報表尚未製作，請先產生 2029 年 12 月的報表。", ">前往 2029 年 12 月<"],
    [problem("fee", "me"), "尚未設定林屋主的管理費，無法產生報表。", 'href="/m/owners/o1/billing?report=2030-11#management-fee">設定管理費<'],
    [problem("fee", "admin"), "尚未設定林屋主的管理費，無法產生報表。請由管理員設定管理費。", null],
    [problem("payment", "me"), "繳款或支出已變動，請更正報表。", 'href="/m/statements/s1#correct">去更正<'],
    [problem("transfer", "me"), "匯給屋主的款項紀錄已變動，請更正報表。", ">去更正<"],
    [problem("opening", "me"), "報表製作後，資料已有變動，請更正報表。", ">去更正<"],
    [problem("unreadable", "me"), "目前無法讀取林屋主的 11 月報表，請更正報表。", 'href="/m/statements/s1#correct">去更正<'],
    [problem("unreadable", "colleague"), "11 月報表尚未處理完成，請由管理員，或可以製作屋主報表的同事處理。", null],
    [problem("missing", "colleague"), "11 月報表尚未處理完成，請由管理員，或可以製作屋主報表的同事處理。", null],
    [problem("earlier", "colleague", { month: "2030-10" }), "10 月報表尚未處理完成，請由管理員，或可以製作屋主報表的同事處理。", null],
    [problem("payment", "colleague"), "11 月報表尚未處理完成，請由管理員，或可以製作屋主報表的同事處理。", null],
  ];
  for (const [item, sentence, link] of cases) {
    const html = render({ reportProblems: [item] }), row = line(html);
    assert.ok(row.includes(sentence), `${item.kind}/${item.by}: ${row}`);
    if (link) assert.ok(row.includes(link), `${item.kind}: ${row}`); else assert.doesNotMatch(row, /href=/, `${item.kind}/${item.by}`);
    assert.ok(off(html), item.kind);
    assert.match(html, /還有 1 件事尚未處理完。/);
    assert.doesNotMatch(html, /可以月結|所有項目皆已處理完|屋主報表都已完成/);
  }
  assert.doesNotMatch(line(render({ statements: 1, reportProblems: [problem("missing", "colleague")] })), /去做/, "no button for a person who may not make reports");
});

test("what nobody can put right only warns, and the page never says that everything is done", () => {
  const cases: [ReportProblem, string, string | null][] = [
    [problem("mixed", "nobody"), "物件幣別不同，目前無法產生報表。", null],
    [problem("payment", "nobody", { why: "off" }), "報表製作後，資料已有變動，但目前無法在租多啦更正。請聯絡租多啦。", 'href="mailto:service@condola.app">聯絡租多啦<'],
    [problem("opening", "nobody", { why: "amounts" }), "報表製作後，資料已有變動，但系統無法算出更正後的金額。請聯絡租多啦。", ">聯絡租多啦<"],
    [problem("unreadable", "nobody"), "目前無法讀取林屋主的 11 月報表，因此無法確認是否需要更正。請再試一次。", 'href="/m/close?month=2030-11">再試一次<'],
  ];
  for (const [item, sentence, link] of cases) {
    const html = render({ reportProblems: [item] });
    assert.ok(line(html).includes(sentence), item.kind);
    if (link) assert.ok(line(html).includes(link), item.kind);
    assert.equal(off(html), false, item.kind);
    assert.match(html, /<h1>可以月結，但還有 1 項請先查看<\/h1><p>月結後，/);
    assert.match(line(html), /data-passed="look"/);
    assert.doesNotMatch(html, /所有項目皆已處理完|屋主報表都已完成/);
  }
  const all = cases.map(([item]) => item);
  assert.match(render({ reportProblems: all }), /可以月結，但還有 4 項請先查看/);
  assert.match(render({ reportProblems: all }, "en"), /You can close this month, but please look at 4 more item\(s\) first/);
  // Not closable for another reason: the lead doesn't say it is.
  for (const html of [render({ reportProblems: all, notEnded: true }), render({ reportProblems: all, earlier: "2030-10" }), render({ reportProblems: all, bank: 2 })]) {
    assert.ok(off(html));
    assert.doesNotMatch(html, /可以月結|所有項目皆已處理完/);
  }
  assert.equal(closeStatus({ ...clear, reportProblems: [...all, problem("transfer", "colleague")] }).enabled, false, "one that somebody can put right still holds it");
});

test("MGT-218-AC4: costs of repairs that aren't booked yet are named with one place to go, and never hold the month", () => {
  const row = (html: string) => html.match(/<li data-check="unbooked"[^]*?<\/li>/)?.[0] ?? "";
  for (const [count, zh, en] of [[1, "有 1 筆修繕費用尚未記帳。", "1 maintenance cost isn&#x27;t booked yet."], [3, "有 3 筆修繕費用尚未記帳。", "3 maintenance costs aren&#x27;t booked yet."]] as const) {
    const unbooked = { count, repairId: "r1" }, html = render({ unbooked });
    assert.ok(row(html).includes(`<strong>${zh}</strong>`), row(html));
    assert.match(row(html), /href="\/m\/tickets\/r1"[^>]*>查看</);
    assert.match(row(html), /data-passed="look"/);
    assert.equal(off(html), false);
    assert.match(html, /<h1>可以月結，但還有 1 項請先查看<\/h1>/, "one line, however many costs");
    assert.doesNotMatch(html, /所有項目皆已處理完/);
    assert.ok(row(render({ unbooked }, "en")).includes(`<strong>${en}</strong>`));
    assert.match(row(render({ unbooked }, "en")), />View</);
  }
  assert.doesNotMatch(row(render({ unbooked: { count: 1, repairId: null } })), /href=/, "no button for a person who may not open repairs");
  assert.match(render({ unbooked: { count: 1, repairId: "r1" }, reportProblems: [problem("mixed", "nobody")] }), /可以月結，但還有 2 項請先查看/);
  assert.match(render({ unbooked: { count: 1, repairId: "r1" }, bank: 2 }), /還有 1 件事尚未處理完。/, "what holds the month is counted alone");
  for (const none of [{}, { unbooked: null }, { unbooked: { count: 0, repairId: null } }]) {
    assert.equal(row(render(none)), "");
    assert.match(render(none), /所有項目皆已處理完/);
  }
  assert.equal(row(render({ unbooked: { count: 1, repairId: "r1" }, closedAt: "2030-12-01 09:00" })), "", "nothing left to warn about");
  assert.equal(closeStatus({ ...clear, unbooked: { count: 9, repairId: "r1" } }).enabled, true);
});

test("an unreadable report needs the box, not ticked in advance, and the box names exactly those reports", () => {
  const box = (html: string) => html.match(/<label class="close-unread"[^]*?<\/label>/)?.[0] ?? "";
  const one = box(render({ reportProblems: [problem("unreadable", "nobody")] }));
  assert.match(one, /我知道林屋主的報表尚未確認，仍要月結。/);
  assert.match(one, /value="o1:2030-11"/);
  assert.doesNotMatch(one, /checked/);
  assert.match(box(render({ reportProblems: [problem("unreadable", "nobody"), problem("unreadable", "nobody", { month: "2030-10" })] })), /我知道林屋主的報表/, "two months of one owner are one owner");
  const two = box(render({ reportProblems: [problem("unreadable", "nobody"), problem("unreadable", "nobody", { ownerId: "o2", owner: "王屋主" })] }));
  assert.match(two, /我知道以上 2 位屋主的報表尚未確認，仍要月結。/);
  assert.match(two, /value="o1:2030-11,o2:2030-11"/);
  assert.equal(box(render({ reportProblems: [problem("unreadable", "me"), problem("unreadable", "colleague")] })), "", "one that can be corrected isn't confirmed away");
  assert.equal(box(render({ reportProblems: [problem("mixed", "nobody")] })), "", "nothing to confirm for the other warnings");
  assert.equal(errorText(makeT("zh-TW"), "errors.reportsUnread"), "請先勾選，再月結。");
});

test("a report nobody can make, because the one before can't be corrected: one row, and a tick of its own", () => {
  const stuck = (more: Partial<ReportProblem> = {}) => problem("unreadable", "nobody", { month: "2030-10", missing: "2030-11", ...more });
  const boxes = (html: string) => [...html.matchAll(/<label class="close-unread"[^]*?name="(\w+)" value="([^"]*)"[^]*?<span>([^<]*)<\/span>/g)].map(found => found.slice(1));
  const html = render({ reportProblems: [stuck()] });
  assert.match(line(html), /目前無法讀取林屋主的 10 月報表，因此無法確認是否需要更正。請再試一次。在更正之前，11 月報表也無法製作。/);
  assert.match(html, /<h1>可以月結，但還有 1 項請先查看<\/h1>/);
  assert.equal(off(html), false);
  assert.doesNotMatch(html, /checked/);
  assert.deepEqual(boxes(html), [["unreadReports", "o1:2030-10", "我知道林屋主的報表尚未確認，仍要月結。"], ["missingReports", "o1:2030-10:2030-11", "我知道林屋主的 11 月報表尚未製作，仍要月結。"]]);
  const two = render({ reportProblems: [stuck(), stuck({ ownerId: "o2", owner: "王屋主" }), problem("unreadable", "nobody", { ownerId: "o3", owner: "陳屋主" })] });
  assert.deepEqual(boxes(two), [["unreadReports", "o1:2030-10,o2:2030-10,o3:2030-11", "我知道以上 3 位屋主的報表尚未確認，仍要月結。"],
    ["missingReports", "o1:2030-10:2030-11,o2:2030-10:2030-11", "我知道以上 2 位屋主的 11 月報表尚未製作，仍要月結。"]]);
  assert.match(render({ reportProblems: [stuck()] }, "en"), /Until it is corrected, the 2030-11 report can&#x27;t be made either\./);
});

test("the English page says reports everywhere, never statements (Design 2026-12-23)", () => {
  const all = [problem("earlier", "me"), problem("payment", "me"), problem("unreadable", "nobody")];
  const pages = [{}, { statements: 2, undelivered: 1, changed: 1, bank: 1, expenses: 1, reports: 1 }, { reportProblems: all }, { statements: "retry" as const }, { closedAt: "2030-12-01 09:00" }].map(checks => render(checks, "en"));
  for (const html of pages) assert.doesNotMatch(html.replace(/<[^>]*>/g, " "), /statement/i);
  assert.match(pages[0], /All owner reports are done/);
  assert.match(pages[1], /Owner reports not made yet · 2/);
});
