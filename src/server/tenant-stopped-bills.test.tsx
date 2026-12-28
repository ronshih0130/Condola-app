import assert from "node:assert/strict";
import test from "node:test";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TenantPayState, type TenantPayMode } from "../components/v3/tenant/pay";
import { TenantPayV4 } from "../components/v4/tenant-pay";
import { tenantPayView, type TenantPayView } from "./b090-tenant-pay";
import { tenantHomeFacts, type TenantHomeBill } from "./b090-tenant-home-rules";
import { billMonths, stoppedBills } from "./b090-tenant-pay-rules";
import { summarizeBill } from "./tenant-payment-history-rules";
import type { Session } from "./types";

// TEN-59-AC2 (R11-TEN-STOPPED): a voided or written-off bill is not among the bills to pay; 之前的繳款 keeps one line, struck
// through, without the reason.
(globalThis as { React?: typeof React }).React = React;
type Ready = Extract<TenantPayView, { state: "ready" }>;
type Bill = { status: string; total: number; paid: number; settled?: number; dueOn: string; periodStart: string | null };
const LEASE = "00000000-0000-4000-8000-0000000000a1", TODAY = "2026-12-23", COMPANY = "示範物業";
const session = { kind: "tenant", locale: "zh-TW", userId: "u", orgId: "o" } as Session;
const bill = (month: string, status: string, total: number, paid = 0): Bill => ({ status, total, paid, dueOn: `${month}-05`, periodStart: `${month}-01` });

async function view(bills: Bill[], months: string[] = [], over: { older?: boolean } = {}): Promise<Ready> {
  const all = bills.map(b => ({ ...b, balance: b.total - b.paid - (b.settled ?? 0) })), summary = summarizeBill("ended", all, "Asia/Taipei", new Date(`${TODAY}T04:00:00Z`));
  const facts = tenantHomeFacts(all, TODAY, 0), home: TenantHomeBill = { ...summary, currency: "TWD" };
  const paid = months.map((month, i) => ({ month, status: "confirmed", amount: "1850000", currency: "TWD", id: `00000000-0000-4000-8000-00000000000${i}` }));
  const result = await tenantPayView(session, LEASE, {
    read: async () => ({ state: "ready", bill: home, facts, redo: false, pay: { today: TODAY, lastLast5: null, olderMonths: over.older === true, redoReason: null, billMonths: billMonths(all, TODAY),
      stopped: stoppedBills(all), ownPending: [], months: paid.map(p => ({ month: p.month, count: 1, countedMinor: 1_850_000, anySubmitted: false, anyConfirmed: true, newestStatus: "confirmed", newestAmountMinor: 1_850_000,
        currency: "TWD", newestRejectedReason: null, newestLiveStatus: "confirmed", newestLiveAmountMinor: 1_850_000,
        reports: [{ id: p.id, amountMinor: 1_850_000, currency: "TWD", paidOn: `${p.month}-05`, status: "confirmed", rejectionReason: null }] })) } }) as never,
    history: async () => ({ state: "ready", lease: { id: LEASE, status: "ended", currency: "TWD", canReport: false, legacyPayeeVisible: false }, bill: { ...home, pending: false, lines: [] }, monthlyDue: [], reports: [], nextCursor: null,
      turn: { waiting: null, reReport: false } }) as never,
    payee: async () => { assert.ok(home.balanceMinor > 0, "the account isn't read once nothing is owed"); return { enabled: true, last5: null, account: null }; },
    switches: async () => ({ edit: true, ownerConfirms: false }),
  } as never, true);
  assert.equal(result.state, "ready");
  return result as Ready;
}
const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never;
const html = (node: React.ReactNode) => renderToStaticMarkup(<AppRouterContext.Provider value={router}>{node}</AppRouterContext.Provider>);
const owner = { userId: "u", orgId: "o", leaseId: LEASE }, mode: TenantPayMode = { report: false, errorKey: undefined, renderId: "r1" };
const looks = (v: Ready, locale: "zh-TW" | "en" = "zh-TW") => ({
  "3.0": html(<TenantPayState view={v} locale={locale} place="示範路 1 號" company={COMPANY} brand="租多啦" owner={owner} mode={mode} action={async () => {}} legacy={null} />),
  "4.0": html(<TenantPayV4 view={v} locale={locale} company={COMPANY} brand="租多啦" owner={owner} mode={mode} action={async () => {}} screenshots={false} />),
});
/** The sample is a lease that has ended: in 4.0 that page's heading is the place, above this part, so the sentence stands as text. */
const nothingDue = { "3.0": /<h1[^>]*>目前沒有要繳的。<\/h1>/, "4.0": /<p data-testid="past-bill">目前沒有要繳的。<\/p>/ } as Record<string, RegExp>;
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
const line = (markup: string, kind: string) => markup.match(new RegExp(`data-testid="tenant-pay-stopped"[^>]*data-status="${kind}".*?</(?:p|li)>`, "s"))?.[0] ?? "";

test("TEN-59-AC2 the lines: what is no longer asked for, by month, newest first", () => {
  const rows = [bill("2026-10", "void", 124_000), bill("2026-11", "written_off", 500_000, 200_000), bill("2026-09", "paid", 1, 1), bill("2026-12", "open", 1), bill("2026-08", "draft", 1),
    { ...bill("2026-07", "void", 90_000), periodStart: null }, bill("2026-06", "void", 0)].map(b => ({ ...b, balance: b.total - b.paid }));
  assert.deepEqual(stoppedBills(rows), [{ month: "2026-11", kind: "written_off", amountMinor: 300_000 }, { month: "2026-10", kind: "void", amountMinor: 124_000 }, { month: "2026-07", kind: "void", amountMinor: 90_000 }]);
  // A written-off bill doesn't make its month 「已繳清」, just as a voided one doesn't.
  assert.deepEqual(billMonths(rows, TODAY).map(m => m.month), ["2026-12", "2026-09"]);
  // However old: none is left out.
  const many = Array.from({ length: 14 }, (_, i) => ({ ...bill(`20${25 + Math.floor(i / 12)}-${String(i % 12 + 1).padStart(2, "0")}`, "void", 100), balance: 100 }));
  assert.equal(stoppedBills(many).length, 14); assert.equal(stoppedBills(many).at(-1)!.month, "2025-01");
});

test("TEN-59-AC2 nothing is due any more: the page says so, with each stopped bill struck through under its month", async () => {
  const v = await view([bill("2026-11", "written_off", 300_000), bill("2026-10", "void", 124_000), bill("2026-10", "paid", 1_850_000, 1_850_000)], ["2026-10"]);
  for (const [look, markup] of Object.entries(looks(v))) {
    assert.match(markup, nothingDue[look], look);
    assert.match(line(markup, "written_off"), /<s[^>]*>NT\$3,000<\/s>/, look); assert.match(text(line(markup, "written_off")), /示範物業已停止向你收取此筆款項/, look);
    assert.match(line(markup, "void"), /<s[^>]*>NT\$1,240<\/s>/, look); assert.match(text(line(markup, "void")), /已作廢/, look);
    assert.ok(markup.indexOf('data-status="written_off"') < markup.indexOf('data-status="void"'), `${look}: newest month first`);
    assert.match(text(markup), /NT\$18,500/, `${look}: the payment stays`);
    assert.doesNotMatch(text(markup), /已繳清|繳款金額|回報已繳|呆帳|原因/, `${look}: not said to be paid, nothing to report, no reason`);
    assert.doesNotMatch(markup, /非數值|NaN/, look);
  }
  // A running lease keeps the sentence as its heading in 4.0 as well.
  assert.match(looks({ ...v, home: undefined })["4.0"], /<h1[^>]*>目前沒有要繳的。<\/h1>/);
});

test("TEN-59-AC2 another bill is still open: it is asked for as before, and the stopped one isn't counted", async () => {
  const open = bill("2026-12", "open", 1_850_000), plain = looks(await view([open])), both = looks(await view([open, bill("2026-11", "written_off", 300_000)]));
  for (const look of ["3.0", "4.0"] as const) {
    assert.ok(line(both[look], "written_off"), look);
    // Everything above the records is the same with and without the stopped bill.
    const top = (markup: string) => text(markup.split(/<(?:div|section)[^>]*data-testid="tenant-pay-history"/)[0]);
    assert.equal(top(both[look]), top(plain[look]), look);
    assert.match(top(both[look]), /NT\$18,500/, look); assert.ok(!top(both[look]).includes("3,000"), look);
    assert.ok(!plain[look].includes("tenant-pay-stopped") && !plain[look].includes("tenant-pay-history"), `${look}: nothing new without a stopped bill`);
  }
});

test("MGT-157-AC9 a bill that the deposit settled: its own words under its month, and never said to be paid", async () => {
  const v = await view([{ ...bill("2026-11", "paid", 300_000), settled: 300_000 }, bill("2026-10", "paid", 1_850_000, 1_850_000)], ["2026-10"]);
  for (const [look, markup] of Object.entries(looks(v))) {
    assert.match(line(markup, "settled"), /<s[^>]*>NT\$3,000<\/s>/, look); assert.match(text(line(markup, "settled")), /已用押金扣抵/, look);
    // The settlement may still ask for something, so the page doesn't say that nothing is due either.
    assert.doesNotMatch(text(markup), /已繳清|目前沒有要繳的|回報已繳/, look); assert.match(text(markup), /NT\$18,500/, `${look}: the payment stays`);
  }
});

test("TEN-59-AC2 a bill with neither kind of stop changes nothing; one older than the listed payments still has its line", async () => {
  const paid = await view([bill("2026-10", "paid", 1_850_000, 1_850_000)], ["2026-10"]);
  assert.equal("stopped" in paid, false);
  for (const [look, markup] of Object.entries(looks(paid))) assert.match(text(markup), look === "3.0" ? /10 月.*已繳/ : /10 月 NT\$18,500 .*已確認/, look);
  assert.match(text(looks({ ...paid, home: undefined })["4.0"]), /10 月.*已繳/);
  const long = await view([bill("2026-10", "void", 100), bill("2025-01", "void", 100)], ["2026-10"], { older: true });
  assert.deepEqual(long.stopped?.map(b => b.month), ["2026-10", "2025-01"]);
  const old = await view([bill("2026-10", "paid", 1_850_000, 1_850_000), bill("2025-01", "written_off", 300_000)], ["2026-10"], { older: true });
  for (const [look, markup] of Object.entries(looks(old))) { assert.match(markup, nothingDue[look], look); assert.match(line(markup, "written_off"), /NT\$3,000/, look); assert.doesNotMatch(text(markup), /已繳清/, look); }
});

test("TEN-59-AC2 the English lines name the company too", async () => {
  const v = await view([bill("2026-11", "written_off", 300_000), bill("2026-10", "void", 124_000)]);
  for (const [look, markup] of Object.entries(looks(v, "en"))) {
    assert.match(text(markup), /示範物業 no longer asks you to pay this/, look); assert.match(text(markup), /Voided/, look); assert.doesNotMatch(text(markup), /\{company\}/, look);
  }
});
