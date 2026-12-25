import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IncomeReportView, ReportSkeleton, reportHref } from "./report";
import { incomeReportCopy } from "../../../../i18n/lanes/brand-v3-report";
import type { IncomeReportReady } from "../../../../server/b3-income-report";
import { incomeReportCsv } from "../../../../server/b3-income-report-csv";
import type { Session } from "../../../../server/types";
Object.assign(globalThis, { React });
const s: Session = { orgId: "org", userId: "user", sessionId: "session", liveOrgId: "org", environment: "live", kind: "staff", role: "accountant",
  name: "Synthetic", email: "", locale: "zh-TW", calendar: "gregorian", leaseId: null };
const data: IncomeReportReady = { state: "ready", period: { mode: "month", month: "2030-05", start: "2030-05-01", end: "2030-05-31" }, timezone: "UTC", count: 1,
  totals: [{ currency: "TWD", incomeMinor: "10000", expenseMinor: "3000", netMinor: "7000", depositMinor: "500", earlyRentMinor: "0", prepaymentMinor: "0" },
    { currency: "USD", incomeMinor: "100", expenseMinor: "300", netMinor: "-200", depositMinor: "0", earlyRentMinor: "0", prepaymentMinor: "0" }],
  rows: [{ key: "row", date: "2030-05-01", kind: "income", item: "Synthetic rent", property: "Synthetic property", propertyId: "prop", owner: "Synthetic owner", ownerId: "owner",
    paidOn: "2030-05-01", serviceMonthStart: "2030-05-01", leaseId: "lease", currency: "TWD", amountMinor: "10000", sourceAmountMinor: "10500", sourceId: "payment-source", invoiceId: "invoice", allocationId: "allocation" }],
  nextCursor: "cursor", choices: { properties: [{ id: "prop", name: "Synthetic property" }], owners: [{ id: "owner", name: "Synthetic owner" }] } };

test("per-currency lead, sole solid CSV primary, separate prepayment sections and no annual flow, source disclosure", () => {
  const html = renderToStaticMarkup(<IncomeReportView session={s} input={{ property: "prop", owner: "owner" }} data={data} />);
  assert.ok(html.includes("2030-05 收入 NT$100，支出 NT$30，淨額 NT$70。"));
  assert.ok(html.includes("淨額 −USD 2.00")); assert.ok(html.includes(incomeReportCopy("zh-TW").tax));
  assert.equal((html.match(/class="btn"/g) ?? []).length, 1); assert.ok(html.includes("report-export"));
  assert.ok(html.includes("payment-source")); assert.ok(html.includes("NT$105")); assert.ok(html.includes("<summary>查來源</summary>"));
  assert.ok(!html.includes("年度收支匯出")); assert.ok(!html.includes("/m/payments"));
  assert.ok(html.includes("property=prop&amp;owner=owner"));
  // Spec-Change: copy audit Ruling 3, Z11
  assert.ok(html.includes("收入為本期已確認的繳款，不含押金與預繳後續期間的款項。支出為本期已確認的支出，含屋主與管理方負擔的部分。"));
  const aside = html.slice(html.indexOf("<aside"), html.indexOf("</aside>"));
  assert.ok(aside.includes("另外列")); assert.ok(aside.includes("押金 NT$5"));
  assert.ok(aside.includes("預付")); assert.ok(aside.includes("另外列：預收租金"));
});
test("view-only hides export and write destinations; empty drawing 14 and shipped sentence, no export", () => {
  const viewer: Session = { ...s, customRole: { orgId: s.orgId, userId: s.userId, sessionId: s.sessionId, nativeRole: s.role, keys: ["stmt.view"], photos: false, audit: false } };
  const html = renderToStaticMarkup(<IncomeReportView session={viewer} input={{}} data={data} />);
  assert.ok(!html.includes("report-export")); assert.ok(!html.includes("/m/expenses/"));
  const empty = renderToStaticMarkup(<IncomeReportView session={s} input={{}} data={{ ...data, count: 0, rows: [], totals: [], nextCursor: null }} />);
  assert.ok(empty.includes('data-v3-illustration="14"')); assert.ok(empty.includes("這個範圍沒有物件。"));
  assert.ok(!empty.includes("report-export")); assert.ok(!empty.includes("NT$0"));
});
test("failure preserves all filters/cursor and no fabricated zero; skeleton contains no amounts", () => {
  const input = { mode: "range", from: "2030-05-02", to: "2030-05-20", property: "prop", owner: "owner", cursor: "cursor" };
  const html = renderToStaticMarkup(<IncomeReportView session={s} input={input} data={{ state: "unavailable" }} />);
  for (const text of ["資料載入失敗", "再試一次", 'value="prop"', 'value="owner"', 'value="2030-05-02"', "cursor=cursor"]) assert.ok(html.includes(text), text);
  assert.ok(!html.includes("NT$0")); assert.ok(!html.includes("report-export"));
  assert.ok(!renderToStaticMarkup(<ReportSkeleton />).includes("NT$"));
  const url = reportHref(input, "next"); assert.ok(url.includes("cursor=next")); assert.ok(!reportHref(input, undefined, true).includes("cursor="));
});

test("early rent and unallocated payments appear only in separate sections with service/lease/source", () => {
  for (const locale of ["zh-TW", "en"] as const) {
    const c = incomeReportCopy(locale);
    const html = renderToStaticMarkup(<IncomeReportView session={{ ...s, locale }} input={{}} data={{ ...data, rows: [
      { ...data.rows[0], kind: "earlyRent", key: "early", serviceMonthStart: "2030-06-01", item: "EARLY-RENT" },
      { ...data.rows[0], kind: "prepayment", key: "unused", serviceMonthStart: null, item: "UNALLOCATED", amountMinor: "500" },
    ] }} />);
    const table = html.slice(html.indexOf("<table"), html.indexOf("</table>"));
    assert.ok(!table.includes("EARLY-RENT")); assert.ok(!table.includes("UNALLOCATED"));
    const aside = html.slice(html.indexOf("<aside"), html.indexOf("</aside>"));
    for (const text of ["EARLY-RENT", "UNALLOCATED", c.earlyRentHeading, c.prepayment, c.serviceMonthHint, "lease", "payment-source"])
      assert.ok(aside.includes(text), text);
    assert.ok(html.includes(c.hint));
  }
});

test("MGT-198-AC8m: a correction stands among the expenses with its sign and opens the expense; a sentence under the total says how much", () => {
  const row = { ...data.rows[0], key: "correction", kind: "expenseCorrection" as const, item: "Synthetic cost", amountMinor: "-5400000", sourceAmountMinor: "-5400000", sourceId: "expense-source", paidOn: null, leaseId: null, serviceMonthStart: null };
  const corrected: IncomeReportReady = { ...data, count: 2, totals: [{ ...data.totals[0], incomeMinor: "0", expenseMinor: "-5400000", netMinor: "5400000", correctionMinor: "-5400000" }], rows: [data.rows[0], row] };
  const html = renderToStaticMarkup(<IncomeReportView session={s} input={{}} data={corrected} />), main = html.slice(0, html.indexOf("<aside"));
  assert.ok(main.includes("<td>支出 · 更正：Synthetic cost</td>")); assert.ok(main.includes("−NT$54,000</td>"));
  assert.ok(main.includes('href="/m/expenses/expense-source"'));
  assert.ok(main.includes("支出 −NT$54,000，")); assert.ok(main.includes("支出包含先前支出的更正，合計 −NT$54,000。"));
  assert.ok(!renderToStaticMarkup(<IncomeReportView session={s} input={{}} data={data} />).includes("report-v3-corrections"));
  const more = { ...corrected, totals: [{ ...corrected.totals[0], correctionMinor: "540000" }], rows: [{ ...row, amountMinor: "540000" }] };
  const en = renderToStaticMarkup(<IncomeReportView session={{ ...s, locale: "en" }} input={{}} data={more} />);
  assert.ok(en.includes("Correction: Synthetic cost")); assert.ok(en.includes("+NT$5,400</td>"));
  assert.ok(en.includes("Expenses include corrections of earlier expenses, +NT$5,400 in total."));
  const csv = incomeReportCsv(corrected, "zh-TW").split("\r\n")[2];
  assert.ok(csv.startsWith('"支出","2030-05-01","更正：Synthetic cost"'), csv); assert.ok(csv.includes('"-54000.00","expense-source"'), csv);
});

test("MGT-128-AC8: rent, deposit and electricity have their names in the table, under 「另外列」, in 查來源 and in the CSV; amounts, order and sums stay", () => {
  const line = (key: string, kind: IncomeReportReady["rows"][number]["kind"], item: string, itemType: string | null, amountMinor: string) => ({ ...data.rows[0], key, kind, item, itemType, amountMinor });
  const named: IncomeReportReady = { ...data, count: 10, rows: [
    line("1", "income", "rent", "rent", "10000"), line("2", "income", "utility", "utility", "20000"), line("3", "income", "Synthetic parking", "add_on", "30000"),
    line("4", "income", "late_fee", "late_fee", "40000"), line("5", "expense", "cleaning", "cleaning", "50000"), line("6", "expense", "Synthetic pump", null, "60000"),
    line("7", "expenseCorrection", "repair", "repair", "-70000"), line("8", "deposit", "deposit", "deposit", "80000"), line("9", "earlyRent", "rent", "rent", "90000"), line("10", "prepayment", "", null, "95000")] };
  // What a line is called without its stored type: as before.
  const before: IncomeReportReady = { ...named, rows: named.rows.map(row => ({ ...row, itemType: undefined })) };
  const words = { "zh-TW": ["租金", "電費", "Synthetic parking", "逾期費用", "清潔", "Synthetic pump", "更正：維修", "押金", "租金", ""],
    en: ["Rent", "Electricity", "Synthetic parking", "Late fee", "Cleaning", "Synthetic pump", "Correction: Maintenance", "Security deposit", "Rent", ""] } as const;
  for (const locale of ["zh-TW", "en"] as const) {
    const cells = (report: IncomeReportReady) => incomeReportCsv(report, locale).split("\r\n").map(row => row.split(","));
    const now = cells(named), then = cells(before);
    assert.deepEqual(now.slice(1, 11).map(row => row[2]), words[locale].map(word => `"${word}"`));
    const others = (rows: string[][]) => rows.map(row => row.filter((_, index) => index !== 2));
    assert.deepEqual(others(now), others(then)); assert.deepEqual(now[0], then[0]); assert.deepEqual(now.slice(11), then.slice(11));
    const html = (report: IncomeReportReady) => renderToStaticMarkup(<IncomeReportView session={{ ...s, locale }} input={{}} data={report} />);
    const page = html(named), main = page.slice(0, page.indexOf("<aside")), aside = page.slice(page.indexOf("<aside"), page.indexOf("</aside>"));
    for (const [index, word] of words[locale].slice(0, 7).entries()) {
      const row = main.slice(main.indexOf("<tbody>")).split("<tr ")[index + 1];
      assert.equal(row.split(` · ${word}</`).length, 3, `${word}: in the line and in its source`);
    }
    assert.ok(aside.includes(`<p>${words[locale][7]} · `)); assert.ok(aside.includes(`<p>${words[locale][8]} · `));
    const amounts = (text: string) => text.match(/−?NT\$[\d,.]+/g);
    assert.deepEqual(amounts(page), amounts(html(before)));
    if (locale === "zh-TW") for (const text of [page.replace(/<[^>]*>/g, "|"), incomeReportCsv(named, locale)]) assert.doesNotMatch(text, /\b(rent|deposit|utility)\b/i);
  }
});
