import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { TenantBillDetails, TenantHomeV3 } from "../components/v3/tenant/home";
import { TenantPayV3 } from "../components/v3/tenant/pay";
import { BillFacts } from "../components/v4/tenant-bill";
import { TenantHomeV4 } from "../components/v4/tenant-home";
import { TenantPayV4 } from "../components/v4/tenant-pay";
import type { TenantHomeView } from "./b090-tenant-home";
import { tenantBillDetail } from "./b090-tenant-bill-detail";
import { tenantHomeFacts, tenantHomeWaiting, type TenantHomeBill, type TenantHomeFacts } from "./b090-tenant-home-rules";
import type { TenantPayView } from "./b090-tenant-pay";
import { tenantPayState } from "./b090-tenant-pay-rules";
import { monthlyDuePeriods } from "./tenant-monthly-due-rules";
import type { TenantPaymentHistory } from "./tenant-payment-history";

(globalThis as { React?: typeof React }).React = React;
const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never;
const text = (node: React.ReactElement) => renderToStaticMarkup(<AppRouterContext.Provider value={router}>{node}</AppRouterContext.Provider>)
  .replaceAll("<!-- -->", "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

const RENT = 1_800_000, BILLS = [["2026-12", "2026-12-05"], ["2027-01", "2027-01-05"]] as const;
const SOON = "2026-12-01", ONE_LATE = "2026-12-23", BOTH_LATE = "2027-01-22";
type Case = { n?: 1 | 2; today: string; paid?: number; pending?: number; deposit?: number; credit?: number; total?: boolean };

/** December and January, NT$18,000 rent each (`deposit`: also on January's bill; `paid`: towards December; `credit`: a credit bill of its own for December): all four pages through the real rules. */
function pages({ n = 2, today, paid = 0, pending = 0, deposit = 0, credit = 0, total = false }: Case) {
  const bills = BILLS.slice(0, n).map(([ym, dueOn], i) => ({ ym, dueOn, total: RENT + (i ? deposit : 0), paid: i ? 0 : paid }));
  const balanceMinor = bills.reduce((sum, b) => sum + b.total - b.paid, -credit);
  const facts: TenantHomeFacts = { ...tenantHomeFacts([...bills.map(b => ({ status: b.paid ? "partially_paid" : "open", balance: b.total - b.paid, dueOn: b.dueOn, periodStart: `${b.ym}-01` })), ...(credit ? [{ status: "open", balance: -credit, dueOn: BILLS[0][1], periodStart: `${BILLS[0][0]}-01` }] : [])], today, pending),
    ...(total && { leaseTotalOnly: true as const }) };
  const bill: TenantHomeBill = { state: paid ? "partial" : "due", overdue: facts.overdue !== null, balanceMinor, paidMinor: paid, currency: "TWD" };
  const line = (b: (typeof bills)[number], lineNo: number, chargeType: string, amount: number) => ({ invoiceId: b.ym, invoiceNumber: b.ym, periodStart: `${b.ym}-01`, dueOn: b.dueOn, currency: "TWD",
    invoicePaidMinor: String(b.paid), lineNo, chargeType, amountMinor: String(amount), description: null });
  const monthlyDue = monthlyDuePeriods(bills.flatMap((b, i) => [line(b, 1, "rent", RENT), ...(i && deposit ? [line(b, 2, "deposit", deposit)] : []),
    ...(!i && credit ? [{ ...line(b, 1, "utility", -credit), invoiceId: "credit", invoiceNumber: "credit", invoicePaidMinor: "0" }] : [])]));
  const detail = tenantBillDetail(bill, facts, { state: "ready", lease: { id: "l" }, bill: { balanceMinor, currency: "TWD" }, monthlyDue } as unknown as TenantPaymentHistory, "l");
  const state = tenantPayState(bill, facts, true);
  const home = { state: "ready", headline: state.headline, detail, waiting: tenantHomeWaiting(state.headline, facts), redo: false, currency: "TWD", repairs: [] } as Extract<TenantHomeView, { state: "ready" }>;
  const pay = { state: "ready", currency: "TWD", pay: state, detail, today, lastLast5: null, redo: null, account: null, history: [], olderMonths: false, ownPending: [], editEnabled: false } as Extract<TenantPayView, { state: "ready" }>;
  return { detail, balanceMinor,
    home3: text(<TenantHomeV3 view={home} locale="zh-TW" name="" company="示範物業" />), home4: text(<TenantHomeV4 view={home} locale="zh-TW" company="示範物業" />),
    pay3: text(<TenantPayV3 view={pay} locale="zh-TW" place="" company="示範物業" brand="租多啦" />),
    pay4: text(<TenantPayV4 view={pay} locale="zh-TW" company="示範物業" brand="租多啦" owner={{ userId: "u", orgId: "o", leaseId: "l" }} mode={{ report: false, errorKey: undefined, renderId: "r" }} action={async () => {}} screenshots={false} />) };
}
const each = (c: Case) => { const p = pages(c); return [p.home3, p.pay3, p.home4, p.pay4]; };

test("several unpaid months: every page asks for all of it and names no single month for it", () => {
  for (const today of [SOON, ONE_LATE, BOTH_LATE]) {
    for (const page of each({ today })) { assert.match(page, /^應繳總額 NT\$36,000 /); assert.doesNotMatch(page, /月租金/); }
    for (const page of each({ today, deposit: 3_600_000 })) assert.match(page, /^應繳總額 NT\$72,000 /);
    for (const page of each({ today, paid: 600_000 })) assert.match(page, /^部分已繳・還差 NT\$30,000 /);
    for (const page of each({ today, pending: 600_000 })) assert.match(page, /^已回報 NT\$6,000，還差 NT\$30,000 /);
    for (const page of each({ today, paid: 600_000, pending: 1_000_000 })) assert.match(page, /^已回報 NT\$10,000，還差 NT\$20,000 /);
    for (const c of [{}, { paid: 600_000 }, { pending: 600_000 }, { paid: 600_000, pending: 1_000_000 }]) for (const page of each({ today, ...c })) assert.doesNotMatch(page, /12 月(還差|租金|帳單)/);
  }
});

test("several unpaid months in 3.0: when it is due or that it is late, then the charges of each month", () => {
  const late = pages({ today: BOTH_LATE }), soon = pages({ today: SOON });
  // The total holds a month that is not due yet, so the line says which month is late and for how long.
  for (const page of [pages({ today: ONE_LATE }).home3, pages({ today: ONE_LATE }).pay3]) assert.match(page, /^應繳總額 NT\$36,000 .*12 月已逾期 18 天 查看明細/);
  for (const page of [late.home3, late.pay3]) assert.match(page, /12 月已逾期 48 天 查看明細 2026 年 12 月 · 租金 NT\$18,000 .*2027 年 1 月 · 租金 NT\$18,000 .*合計 NT\$36,000/);
  for (const page of [soon.home3, soon.pay3]) assert.match(page, /12\/5 前繳。 查看明細/);
});

test("4.0: 「逾期未繳」 stands beside each month that is late, and only there", () => {
  const both = (today: string) => { const p = pages({ today }); return [p.home4, p.pay4]; };
  for (const page of both(BOTH_LATE)) assert.match(page, /12 月已逾期 48 天 .*12 月 逾期未繳 NT\$18,000 1 月 逾期未繳 NT\$18,000/);
  for (const page of both(ONE_LATE)) assert.match(page, /12 月已逾期 18 天 .*12 月 逾期未繳 NT\$18,000 1 月 NT\$18,000/);
  for (const page of both("2027-01-05")) assert.match(page, / 1 月 NT\$18,000/, "the due date itself is not late");
  for (const page of both(SOON)) assert.doesNotMatch(page, /逾期/);
});

test("the lines add up to the bill's total, and less what is paid and reported to the amount asked for", () => {
  const money = (minor: number) => `NT$${(minor / 100).toLocaleString("en-US")}`;
  for (const today of [SOON, ONE_LATE, BOTH_LATE]) for (const deposit of [0, 3_600_000]) for (const paid of [0, 600_000]) for (const pending of [0, 600_000, 1_000_000]) {
    const p = pages({ today, deposit, paid, pending });
    assert.ok(p.detail);
    const total = p.detail.rows.reduce((sum, row) => sum + row.amountMinor, 0), asked = money(total - paid - pending);
    assert.equal(total, p.detail.totalMinor); assert.equal(p.detail.balanceMinor, total - paid); assert.equal(p.balanceMinor, total - paid);
    for (const page of [p.home3, p.pay3, p.home4, p.pay4]) assert.ok([`應繳總額 ${asked} `, `還差 ${asked} `].some(words => page.slice(0, 60).includes(words)), `asks for ${asked}: ${page}`);
    for (const page of [p.home3, p.pay3, ...(paid || pending ? [p.home4, p.pay4] : [])]) {
      // Spec-Change: Design 2026-12-24 — once part of it is paid: 帳單金額, 已繳 and, while no report waits, 還差.
      const last = paid ? `帳單金額 ${money(total)} 已繳 −${money(paid)}${pending ? "" : ` 還差 ${money(total - paid)}`}` : `合計 ${money(total)}`;
      assert.ok(page.includes(last), page);
    }
  }
});

test("all of it reported: nothing is asked for again; only a late bill still says so", () => {
  for (const page of each({ today: SOON, pending: 3_600_000 })) { assert.match(page, /^已回報 NT\$36,000，等/); assert.doesNotMatch(page, /前繳|逾期|12 月|1 月/); }
  for (const page of each({ today: ONE_LATE, pending: 3_600_000 })) { assert.match(page, /^已回報 NT\$36,000，等/); assert.match(page, /逾期未繳|12 月已逾期 18 天/); }
});

test("a month whose credit cancels its bill owes nothing, so it isn't marked as late", () => {
  const even = pages({ today: BOTH_LATE, credit: RENT }), part = pages({ today: BOTH_LATE, credit: 600_000 });
  assert.deepEqual(even.detail?.lateMonths, ["2027-01"]); assert.deepEqual(part.detail?.lateMonths, ["2026-12", "2027-01"]);
  for (const page of [even.home4, even.pay4]) assert.match(page, /^應繳總額 NT\$18,000 .* 12 月 NT\$0 1 月 逾期未繳 NT\$18,000/);
  for (const page of [part.home4, part.pay4]) assert.match(page, /^應繳總額 NT\$30,000 .* 12 月 逾期未繳 NT\$12,000 1 月 逾期未繳 NT\$18,000/);
  for (const page of [even.home3, even.pay3]) assert.match(page, /^應繳總額 NT\$18,000 /);
  // The heading counts from January, the month that is late, not from the cancelled December.
  for (const page of [even.home3, even.pay3, even.home4, even.pay4]) { assert.match(page, /1 月已逾期 17 天/); assert.doesNotMatch(page, /12 月已逾期/); }
  // January isn't due yet and December owes nothing: nothing is late.
  for (const page of each({ today: ONE_LATE, credit: RENT })) { assert.match(page, /1\/5 前繳/); assert.doesNotMatch(page, /逾期/); }
});

test("4.0 says how much of the total is late: what is left of the late months, and only while that is a part of it", () => {
  const line = /其中 (NT\$[\d,]+) 逾期未繳/, both = (c: Case) => { const p = pages(c); assert.doesNotMatch(p.home3 + p.pay3, /其中/); return [p.home4, p.pay4].map(page => page.match(line)?.[1] ?? null); };
  assert.deepEqual(both({ today: ONE_LATE }), ["NT$18,000", "NT$18,000"]);
  assert.deepEqual(both({ today: ONE_LATE, deposit: 3_600_000 }), ["NT$18,000", "NT$18,000"]);
  // Part of the late month is paid: only what is left of it, also without the list of months.
  assert.deepEqual(both({ today: ONE_LATE, paid: 600_000 }), ["NT$12,000", "NT$12,000"]);
  // The heading above it then names the rest of all months, never of one.
  { const p = pages({ today: ONE_LATE, paid: 600_000 }); for (const page of [p.home4, p.pay4]) assert.match(page, /^部分已繳・還差 NT\$30,000 其中 NT\$12,000 逾期未繳 /); }
  for (const page of [pages({ today: ONE_LATE }).home4, pages({ today: ONE_LATE }).pay4]) assert.match(page, /^應繳總額 NT\$36,000 其中 NT\$18,000 逾期未繳 12 月已逾期 18 天 /);
  // Nothing late, everything late, one month, a report waits, a credit is open, or only the total may be seen.
  for (const c of [{ today: SOON }, { today: BOTH_LATE }, { today: BOTH_LATE, paid: 600_000 }, { today: ONE_LATE, n: 1 as const }, { today: ONE_LATE, pending: 600_000 }, { today: ONE_LATE, pending: 3_600_000 },
    { today: ONE_LATE, paid: 600_000, pending: 100_000 }, { today: ONE_LATE, credit: 500_000 }, { today: ONE_LATE, total: true }]) assert.deepEqual(both(c), [null, null], JSON.stringify(c));
});

test("somebody who sees only the lease's total reads no month, no charge and nothing on being late (F20)", () => {
  for (const today of [SOON, ONE_LATE, BOTH_LATE]) for (const c of [{}, { paid: 600_000 }, { pending: 600_000 }, { pending: 3_600_000 }, { deposit: 3_600_000 }]) {
    assert.equal(pages({ today, total: true, ...c }).detail, undefined);
    for (const page of each({ today, total: true, ...c })) { assert.match(page, /^(應繳總額|已回報) NT\$/); assert.doesNotMatch(page, /\d 月|租金|押金|逾期|前繳|明細/); }
  }
});

test("one unpaid month keeps its sentences", () => {
  for (const page of each({ n: 1, today: SOON })) assert.match(page, /^12 月租金 NT\$18,000[， ]+12\/5 前繳。/);
  const late = pages({ n: 1, today: ONE_LATE });
  for (const page of [late.home3, late.pay3]) assert.match(page, /^12 月租金尚未繳納，已逾期 18 天。/);
  for (const page of [late.home4, late.pay4]) assert.match(page, /^12 月帳單尚未繳納，已逾期 18 天。/);
  for (const page of each({ n: 1, today: SOON, paid: 600_000 })) assert.match(page, /^12 月還差 NT\$12,000。/);
  const { home3, pay3 } = pages({ n: 1, today: SOON, pending: 600_000 });
  for (const page of [home3, pay3]) assert.match(page, /^12 月還差 NT\$12,000。/);
});

test("MGT-208-AC4: electricity for the tenant's own days names them, beside the month's other electricity, in both languages", () => {
  const own = "電費（平均分攤，11/16 至 11/30，共 15 天）";
  const line = (lineNo: number, chargeType: string, amount: number, description: string) => ({ invoiceId: "i", invoiceNumber: "i", periodStart: "2026-12-01", dueOn: "2026-12-05", currency: "TWD", invoicePaidMinor: "0", lineNo, chargeType, amountMinor: String(amount), description });
  const facts = tenantHomeFacts([{ status: "open", balance: 2_050_000, dueOn: "2026-12-05", periodStart: "2026-12-01" }], SOON, 0);
  const bill: TenantHomeBill = { state: "due", overdue: false, balanceMinor: 2_050_000, paidMinor: 0, currency: "TWD" };
  const detail = tenantBillDetail(bill, facts, { state: "ready", lease: { id: "l" }, bill: { balanceMinor: 2_050_000, currency: "TWD" },
    monthlyDue: monthlyDuePeriods([line(1, "rent", RENT, "租金"), line(2, "utility", 150_000, own), line(3, "utility", 100_000, "電費")]) } as unknown as TenantPaymentHistory, "l");
  assert.ok(detail);
  const read = (locale: "zh-TW" | "en") => [text(<TenantBillDetails detail={detail} currency="TWD" locale={locale} />), text(<BillFacts detail={detail} currency="TWD" locale={locale} />)];
  for (const page of read("zh-TW")) { assert.ok(page.includes(`${own} NT$1,500`), page); assert.match(page, / 電費 NT\$1,000/); }
  for (const page of read("en")) { assert.ok(page.includes("Electricity (split evenly, 11/16 to 11/30, 15 days) NT$1,500"), page); assert.doesNotMatch(page, /[一-龥]/); }
});
