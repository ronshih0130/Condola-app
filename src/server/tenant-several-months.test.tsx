import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TenantHomeV3 } from "../components/v3/tenant/home";
import { TenantHomeV4 } from "../components/v4/tenant-home";
import type { TenantHomeView } from "./b090-tenant-home";
import { tenantBillDetail } from "./b090-tenant-bill-detail";
import { tenantHomeFacts, tenantHomeHeadline, type TenantHomeBill } from "./b090-tenant-home-rules";
import { monthlyDuePeriods } from "./tenant-monthly-due-rules";
import type { TenantPaymentHistory } from "./tenant-payment-history";

(globalThis as { React?: typeof React }).React = React;
const BILLS = [["2026-12-01", "2026-12-05"], ["2027-01-01", "2027-01-05"]] as const;

/** A tenant with NT$18,000 rent open for December, and for January too unless `n` is 1; through the real rules. */
function pages(today: string, { n = 2, pending = 0 }: { n?: 1 | 2; pending?: number } = {}) {
  const open = BILLS.slice(0, n), balanceMinor = 1_800_000 * n;
  const facts = tenantHomeFacts(open.map(([periodStart, dueOn]) => ({ status: "open", balance: 1_800_000, dueOn, periodStart })), today, pending);
  const bill: TenantHomeBill = { state: "due", overdue: facts.overdue !== null, balanceMinor, paidMinor: 0, currency: "TWD" };
  const monthlyDue = monthlyDuePeriods(open.map(([periodStart, dueOn], i) => ({ invoiceId: `i${i}`, invoiceNumber: `N${i}`, periodStart, dueOn, currency: "TWD", invoicePaidMinor: "0", lineNo: 1, chargeType: "rent", amountMinor: "1800000", description: null })));
  const detail = tenantBillDetail(bill, facts, { state: "ready", lease: { id: "l" }, bill: { balanceMinor, currency: "TWD" }, monthlyDue } as unknown as TenantPaymentHistory, "l");
  const view = { state: "ready", headline: tenantHomeHeadline(bill, facts), detail, waiting: false, redo: false, currency: "TWD", repairs: [] } as Extract<TenantHomeView, { state: "ready" }>;
  const text = (node: React.ReactElement) => renderToStaticMarkup(node).replaceAll("<!-- -->", "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return { v3: text(<TenantHomeV3 view={view} locale="zh-TW" name="王小美" company="示範物業" />), v4: text(<TenantHomeV4 view={view} locale="zh-TW" company="示範物業" />) };
}

test("two unpaid months of rent only: both looks give the total, never one month's name for both", () => {
  for (const today of ["2026-12-01", "2026-12-23", "2027-01-22"]) for (const page of Object.values(pages(today))) {
    assert.match(page, /^應繳總額 NT\$36,000 /); assert.doesNotMatch(page, /月租金/);
  }
  assert.match(pages("2027-01-22").v3, /^應繳總額 NT\$36,000 逾期未繳 · 12\/5 .*2026 年 12 月 · 租金 NT\$18,000 .*2027 年 1 月 · 租金 NT\$18,000 /);
});

test("4.0: 「逾期未繳」 stands beside each month that is late, and only there", () => {
  assert.match(pages("2027-01-22").v4, /12 月已逾期 48 天 去繳款 12 月 逾期未繳 NT\$18,000 1 月 逾期未繳 NT\$18,000$/);
  assert.match(pages("2026-12-23").v4, /12 月已逾期 18 天 去繳款 12 月 逾期未繳 NT\$18,000 1 月 NT\$18,000$/);
  assert.match(pages("2027-01-05").v4, /1 月 NT\$18,000$/, "the due date itself is not late");
  assert.doesNotMatch(pages("2026-12-01").v4, /逾期/);
});

test("one month of rent, or all of it reported in time, keeps its sentence", () => {
  assert.equal(pages("2026-12-01", { n: 1 }).v3, "王小美你好，12 月租金 NT$18,000，12/5 前繳。");
  assert.equal(pages("2026-12-23", { n: 1 }).v3, "12 月租金尚未繳納，已逾期 18 天。");
  for (const page of Object.values(pages("2026-12-01", { pending: 3_600_000 }))) { assert.match(page, /^已回報 NT\$36,000，/); assert.doesNotMatch(page, /前繳|NT\$18,000/); }
});
