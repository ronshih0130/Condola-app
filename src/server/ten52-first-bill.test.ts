import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TenantHomeV3 } from "../components/v3/tenant/home";
import { TenantPayV3 } from "../components/v3/tenant/pay";
import { tenantHomeView } from "./b090-tenant-home";
import { tenantHomeFacts, type TenantHomeBill } from "./b090-tenant-home-rules";
import { tenantPayView } from "./b090-tenant-pay";
import { monthlyDuePeriods } from "./tenant-monthly-due-rules";
import { tenantBillLines } from "./money";
import type { TenantPaymentHistory } from "./tenant-payment-history";
import type { Session } from "./types";

async function pages({ paid = 0, pending = 0, late = false, rentOnly = false, hidden = false, nextMonth = false, depositOnly = false, prorated = false, credit = false } = {}, locale: "zh-TW" | "en" = "zh-TW") {
  const session = { kind: "tenant", locale } as Session;
  const periodStart = "2026-11-01", dueOn = "2026-11-05", today = late ? "2026-11-08" : dueOn;
  const lines = [{ charge_type: "rent", amount_minor: 1_280_000, description: "private text", period_start: periodStart }];
  if (prorated) lines.unshift({ ...lines[0], amount_minor: 640_000 });
  if (!rentOnly) lines.push({ ...lines[0], charge_type: "deposit", amount_minor: 4_800_000 });
  if (depositOnly) lines.splice(0, lines.length, { ...lines[0], charge_type: "deposit", amount_minor: 4_800_000 });
  if (credit) lines.push(
    { ...lines[0], charge_type: "utility", amount_minor: 0 },
    { ...lines[0], charge_type: "discount", amount_minor: -10_000 });
  if (nextMonth) lines.push(
    { ...lines[0], charge_type: "utility", amount_minor: 90_000, period_start: "2026-12-01" },
    { ...lines[0], charge_type: "late_fee", amount_minor: 10_000, period_start: "2026-12-01" });
  const balance = lines.reduce((sum, line) => sum + line.amount_minor, 0) - paid;
  const bill: TenantHomeBill = { state: paid ? "partial" : "due", currency: "TWD", paidMinor: paid, balanceMinor: balance, overdue: late };
  const facts = tenantHomeFacts([{ status: paid ? "partially_paid" : "open", balance, dueOn, periodStart }], today, pending);
  if (hidden) facts.leaseTotalOnly = true;
  const history = async (): Promise<TenantPaymentHistory> => ({
    state: "ready", lease: { id: "lease", status: "active", currency: "TWD", canReport: true, legacyPayeeVisible: false },
    bill: { ...bill, pending: !!pending, lines: tenantBillLines(lines, paid) },
    monthlyDue: monthlyDuePeriods(lines.map((l, i) => ({
      invoiceId: l.period_start, invoiceNumber: "private invoice", periodStart: l.period_start, dueOn, currency: "TWD", invoicePaidMinor: String(paid),
      lineNo: i + 1, chargeType: l.charge_type, amountMinor: String(l.amount_minor), description: l.description,
    }))),
    reports: [], nextCursor: null, turn: { waiting: null, reReport: false },
  });
  const read = async () => ({ state: "ready" as const, bill, facts, redo: false,
    pay: { today, lastLast5: null, months: [], olderMonths: false, ownPending: [], billMonths: [] } });
  const deps = { read, history, repairs: async () => [], switches: async () => ({ edit: false, ownerConfirms: false }) };
  const home = await tenantHomeView(session, "lease", deps);
  const pay = await tenantPayView(session, "lease", deps);
  assert.equal(home.state, "ready");
  assert.equal(pay.state, "ready");
  assert.equal(pay.pay.restMinor, balance - pending);
  const common = { locale, company: "A" };
  return [
    renderToStaticMarkup(createElement(TenantHomeV3, { ...common, view: home, name: "T" })),
    renderToStaticMarkup(createElement(TenantPayV3, { ...common, view: pay, place: "B", brand: "C" })),
  ];
}

function detailRows(html: string) {
  const details = html.match(/查看明細<\/summary>(.*?)<\/details>/)?.[1] ?? "";
  return Array.from(details.matchAll(/<dt>(.*?)<\/dt><dd[^>]*>(.*?)<\/dd>/g), ([, label, amount]) => `${label} ${amount}`);
}

test("TEN-52-AC6 / TEN-54-AC6: home and pay disclose the same first bill", async () => {
  for (const html of await pages()) {
    assert.match(html, /11 月帳單應繳 NT\$60,800/, "rent plus deposit must be labelled 11 月帳單應繳 NT$60,800");
    assert.match(html, /11\/5 前繳/);
    assert.doesNotMatch(html, /月租金|private/);
    const details = html.match(/<details\b[^>]*><summary[^>]*>查看明細<\/summary>([\s\S]*?)<\/details>/);
    assert.ok(details, "查看明細 expands the bill");
    assert.match(details[1].replace(/<[^>]+>/g, ""), /租金NT\$12,800.*押金NT\$48,000.*合計NT\$60,800/);
    // Spec-Change: Design 2026-12-24 — a charge of NT$0 isn't listed.
    assert.deepEqual(detailRows(html), ["租金 NT$12,800", "押金 NT$48,000", "合計 NT$60,800"]);
    assert.ok(html.includes("11/5 前繳。"));
  }
});

test("TEN-52-AC6: unpaid overdue leads keep both the days overdue and the full bill amount", async () => {
  for (const [locale, expected] of [
    ["zh-TW", "11 月帳單已逾期 3 天，應繳 NT$60,800"], // CoS 12/21: no closing 。, like the frame's on-time lead
    ["en", "November bill: 3 days overdue, NT$60,800 due"],
  ] as const) {
    for (const html of await pages({ late: true }, locale)) {
      assert.equal(html.match(/<h1[^>]*>(.*?)<\/h1>/)?.[1], expected);
    }
  }
  for (const html of await pages({ late: true, rentOnly: true })) {
    assert.equal(html.match(/<h1[^>]*>(.*?)<\/h1>/)?.[1], "11 月租金尚未繳納，已逾期 3 天。");
  }
});

test("TEN-52-AC6: no charge of NT$0 is listed, and an actual credit stands after the other rows", async () => {
  for (const html of await pages({ credit: true })) {
    assert.deepEqual(detailRows(html), ["租金 NT$12,800", "押金 NT$48,000", "抵扣 −NT$100", "合計 NT$60,700"]);
  }
});

test("TEN-54-AC6: overdue partial keeps the original total separate from the balance", async () => {
  for (const html of await pages({ paid: 1_280_000, late: true })) {
    assert.match(html, /11 月帳單尚差 NT\$48,000，已逾期 3 天。/);
    // Spec-Change: Design 2026-12-24 — once part of it is paid: 帳單金額, 已繳 and 還差 instead of 合計.
    assert.deepEqual(detailRows(html), ["租金 NT$12,800", "押金 NT$48,000", "帳單金額 NT$60,800", "已繳 −NT$12,800", "還差 NT$48,000"]);
  }
  for (const html of await pages({ paid: 1_280_000 }, "en")) assert.match(html.replace(/<[^>]+>/g, ""), /Bill totalNT\$60,800Paid−NT\$12,800Still dueNT\$48,000/);
  // A report waits: the sentence above says what is still due after it, so no second amount is called 還差.
  for (const html of await pages({ paid: 1_280_000, pending: 800_000 })) {
    assert.match(html, /11 月還差 NT\$40,000。/);
    assert.deepEqual(detailRows(html).slice(-2), ["帳單金額 NT$60,800", "已繳 −NT$12,800"]);
    assert.equal(html.match(/class="t-bill-part"/g)?.length, 2, "the last row isn't the result, so it isn't drawn as one");
  }
  for (const shown of [{ hidden: true }, { rentOnly: true, hidden: true }]) for (const html of await pages({ paid: 280_000, ...shown })) {
    assert.doesNotMatch(html, /帳單金額|<dt>已繳</, "somebody who doesn't see the lines sees none of the three");
  }
});

test("TEN-52-AC6: pending preserves the cap, original charges and overdue date", async () => {
  for (const html of await pages({ pending: 800_000, late: true })) {
    const text = html.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
    assert.match(text, /\|11 月還差 NT\$52,800。\|/);
    // Spec-Change: CoS 12/21 TEN-52-AC6 copy
    assert.match(text, /\|11 月帳單應繳 NT\$60,800 · 逾期未繳 · 11\/5\|查看明細\|租金\|NT\$12,800\|押金\|NT\$48,000\|合計\|NT\$60,800\|/);
  }
});

test("TEN-52-AC6: rent alone and a lease-only total keep their existing presentation", async () => {
  for (const html of await pages({ rentOnly: true })) {
    assert.match(html, /11 月租金 NT\$12,800/);
    assert.doesNotMatch(html, /查看明細/);
  }
  for (const html of await pages({ hidden: true })) {
    assert.match(html, /應繳總額 NT\$60,800/);
    assert.doesNotMatch(html, /查看明細|押金|租金/);
  }
});

test("TEN-52-AC6: a rent-only bill that is part paid or reported still says when it is due, or that it is late", async () => {
  const text = (html: string) => html.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
  for (const html of await pages({ rentOnly: true, paid: 280_000 })) assert.match(text(html), /\|11 月還差 NT\$10,000。\|(?:.*\|)?11\/5 前繳。\|查看明細\|租金\|NT\$12,800\|帳單金額\|NT\$12,800\|已繳\|−NT\$2,800\|還差\|NT\$10,000\|/);
  for (const html of await pages({ rentOnly: true, paid: 280_000, late: true })) assert.match(text(html), /\|11 月帳單尚差 NT\$10,000，已逾期 3 天。\|(?:.*\|)?逾期未繳 · 11\/5\|/);
  for (const html of await pages({ rentOnly: true, pending: 1_280_000 })) assert.doesNotMatch(html, /應繳|前繳|查看明細/, "all of it is reported in time: nothing asks for it again");
  for (const shown of [{ paid: 280_000 }, { pending: 280_000 }, { pending: 1_280_000 }]) {
    for (const html of await pages({ rentOnly: true, hidden: true, late: true, ...shown })) assert.doesNotMatch(html, /查看明細|11\/5/, "somebody who sees only the lease's total");
  }
  for (const html of await pages({ rentOnly: true, pending: 280_000 })) assert.match(text(html), /\|11 月帳單應繳 NT\$12,800 · 11\/5 前繳。\|查看明細\|/);
  for (const pending of [280_000, 1_280_000]) {
    for (const html of await pages({ rentOnly: true, pending, late: true })) assert.match(text(html), /\|11 月帳單應繳 NT\$12,800 · 逾期未繳 · 11\/5\|查看明細\|/);
  }
});

test("a bill that is reported in full and in time asks for nothing; a late one still says so, and a withdrawn report brings it back", async () => {
  const all = 6_080_000, text = (html: string) => html.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
  for (const html of await pages({ pending: all })) {
    assert.match(text(html), /已回報 NT\$60,800，等/); assert.match(html, /查看明細/);
    assert.doesNotMatch(html, /應繳|前繳|待繳|tenant-pay-report/);
  }
  for (const html of await pages({ pending: all }, "en")) assert.doesNotMatch(html, /due by|bill of|tenant-pay-report/i);
  for (const html of await pages({ pending: all, late: true })) assert.match(text(html), /\|11 月帳單應繳 NT\$60,800 · 逾期未繳 · 11\/5\|/);
  for (const html of await pages({ pending: all - 100 })) assert.match(text(html), /\|11 月帳單應繳 NT\$60,800 · 11\/5 前繳。\|/, "NT$1 is still to be reported");
  for (const html of await pages()) assert.match(text(html), /11 月帳單應繳 NT\$60,800.*11\/5 前繳。/, "refused or withdrawn: nothing waits");
  // Somebody who sees only the lease's total: how much waits, never whose.
  for (const late of [false, true]) for (const html of await pages({ hidden: true, pending: all, late })) {
    assert.match(text(html), /已回報 NT\$60,800，等/); assert.doesNotMatch(html, /應繳|待繳|查看明細|tenant-pay-report/);
  }
  for (const html of await pages({ hidden: true, pending: 800_000 })) assert.match(html, /應繳總額 NT\$60,800/);
});

test("TEN-52-AC6: a balance spanning months does not put later charges under the first month", async () => {
  for (const html of await pages({ nextMonth: true })) {
    assert.match(html, /應繳總額 NT\$61,800/);
    assert.doesNotMatch(html, /月租金|11 月帳單應繳/);
    assert.match(html.replace(/<[^>]+>/g, ""), /11 月 · 押金NT\$48,000.*12 月 · 電費NT\$900.*12 月 · 其他NT\$100.*合計NT\$61,800/);
    assert.deepEqual(detailRows(html), [
      "2026 年 11 月 · 租金 NT$12,800", "2026 年 11 月 · 押金 NT$48,000",
      "2026 年 12 月 · 電費 NT$900", "2026 年 12 月 · 其他 NT$100",
      "合計 NT$61,800",
    ]);
  }
});

test("TEN-52-AC6 review: a bill with no rent (deposit alone) is a 帳單, never 租金", async () => {
  for (const html of await pages({ depositOnly: true })) {
    assert.match(html, /11 月帳單應繳 NT\$48,000/, "a deposit-only bill must not be labelled 租金");
    assert.doesNotMatch(html, /月租金/);
    assert.match(html.replace(/<[^>]+>/g, ""), /押金NT\$48,000.*合計NT\$48,000/);
  }
});

test("TEN-52-AC6 review: one row per kind, so prorated plus full rent reads as one 租金", async () => {
  for (const html of await pages({ prorated: true })) {
    const text = (html.match(/<details\b[^>]*>([\s\S]*?)<\/details>/)?.[1] ?? "").replace(/<[^>]+>/g, "");
    assert.equal(text.split("租金").length, 2, "exactly one 租金 row");
    assert.match(text, /租金NT\$19,200.*押金NT\$48,000.*合計NT\$67,200/);
  }
});
