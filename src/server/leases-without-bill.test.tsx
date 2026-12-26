// MGT-233-AC1, AC5, AC6: on 今天 below the large number and on the money page below the headline, how many leases have their bill of this month and how many have none, in both looks. Synthetic data only.
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { MoneyPage } from "../components/v3/m/money/money";
import { MonthNote } from "../components/v3/m/money/month-note";
import { TodayPage } from "../components/v3/m/today/today";
import { StaffMoneyV4 } from "../components/v4/staff-money";
import { TodayV4 } from "../components/v4/today";
import type { TodayMonthly, TodayTurns } from "../lib/b3-today";
import { todayBillsNotice } from "./b169-bills";
import { BILLS_PATH } from "./b169-paths";
import { readTodayMonthly } from "./today-v3";
import type { Session } from "./types";

(globalThis as { React?: typeof React }).React = React;
const NOW = new Date("2026-12-22T02:00:00Z");
const staff = (role: Session["role"], locale: Session["locale"] = "zh-TW") => ({ kind: "staff", role, orgId: "org", liveOrgId: "org", userId: "user", sessionId: "session", name: "陳安禾", email: "a@example.invalid", locale, environment: "live", calendar: "gregorian" }) as unknown as Session;
const turns = { payments: { state: "off" }, rentals: { state: "off" }, overdue: { state: "ready", count: 0, others: [] }, roomUnits: {} } as unknown as TodayTurns;
const billed = (extra: Partial<TodayMonthly> = {}): TodayMonthly => ({ rows: [{ currency: "TWD", due: "1200000", received: "300000" }], month: 12, defaultCurrency: "TWD", ...extra });
const none = (extra: Partial<TodayMonthly> = {}): TodayMonthly => ({ ...billed(extra), rows: [{ currency: "TWD", due: "0", received: "0", lease_id: "l" } as never] });
const some = { billed: 1, missing: 3 };
const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never;
const LOOKS = { "3.0": TodayPage, "4.0": TodayV4 } as unknown as Record<string, React.ComponentType<Record<string, unknown>>>;
const html = (look: string, monthly: TodayMonthly, session = staff("admin")) => { const Page = LOOKS[look];
  return renderToStaticMarkup(<AppRouterContext.Provider value={router}><Page session={session} turns={turns} monthly={monthly} query={{}} now={NOW} /></AppRouterContext.Provider>).replaceAll("<!-- -->", ""); };
const text = (page: string) => page.replace(/<[^>]+>/g, "").trim();
const line = (page: string) => page.match(/<p class="v3-month-note"[\s\S]*?<\/p>/)?.[0] ?? "";

for (const look of Object.keys(LOOKS)) test(`${look}: the sentence stands below the large number, with 「預覽帳單」 only for who may generate`, () => {
  const page = html(look, billed({ noBills: { preview: true, counts: { billed: 1, missing: 3 } } })), said = line(page);
  assert.equal(text(said).replace(/\s+/g, ""), "12月帳單已產生1份，3份未產生。預覽帳單");
  assert.ok(said.includes(`href="${BILLS_PATH}"`));
  assert.ok(page.indexOf("NT$3,000") < page.indexOf("today-missing-bills") && page.indexOf("NT$3,000") > 0, "below the large number");
  assert.equal(page.split("today-missing-bills").length, 2, "said once");
  const reader = line(html(look, billed({ noBills: { preview: false, counts: { billed: 1, missing: 3 } } }), staff("manager")));
  assert.equal(text(reader), "12 月帳單已產生 1 份，3 份未產生。"); assert.doesNotMatch(reader, /<a /);
  assert.equal(text(line(html(look, billed({ noBills: { preview: false, counts: { billed: 1, missing: 3 } } }), staff("manager", "en")))), "Month 12: 1 bills generated, 3 not generated.");
});
for (const look of Object.keys(LOOKS)) test(`${look}: two currencies say it once; without the notice the page is what it was; no bill at all keeps its own sentence`, () => {
  const two = html(look, billed({ rows: [{ currency: "TWD", due: "1200000", received: "0" }, { currency: "USD", due: "5000", received: "0" }], noBills: { preview: true, counts: { billed: 1, missing: 2 } } }));
  assert.equal(two.split("today-missing-bills").length, 2);
  assert.equal(html(look, billed({ counts: some })), html(look, billed()), "billing_previews OFF: the number alone shows nothing");
  assert.doesNotMatch(html(look, billed()), /today-missing-bills|未產生/);
  const empty = html(look, none({ counts: some, noBills: { preview: true } }));
  assert.match(empty, /12 月帳單尚未產生/); assert.doesNotMatch(empty, /today-missing-bills/);
});
test("the notice: counts only once the month has a bill, is gone at 0 and when unread, and needs the switch", async () => {
  const on = async () => true, off = async () => false;
  for (const [role, preview] of [["admin", true], ["accountant", true], ["manager", false]] as const) assert.deepEqual(await todayBillsNotice(staff(role), billed({ counts: some }), on), { preview, counts: some }, role);
  for (const counts of [{ billed: 4, missing: 0 }, undefined]) for (const month of [billed({ counts }), none({ counts })]) assert.equal(await todayBillsNotice(staff("admin"), month, on), undefined);
  assert.equal(await todayBillsNotice(staff("admin"), billed({ counts: some }), off), undefined);
  assert.deepEqual(await todayBillsNotice(staff("admin"), none({ counts: some }), on), { preview: true }, "no bill yet: the older sentence, without numbers");
});
test("the reader of a company with custom roles: the number goes along; a failure only drops it, never says 0", async () => {
  const context = (async () => ({ period: "2026-12", currency: "TWD" })) as never, rows = (async () => billed().rows) as never;
  const read = (counts: () => Promise<typeof some>) => readTodayMonthly(staff("admin"), { context, rows, counts });
  assert.deepEqual((await read(async () => some))?.counts, some);
  assert.equal((await read(async () => { throw new Error("slow"); }))?.counts, undefined);
  assert.deepEqual((await read(async () => { throw new Error("slow"); }))?.rows, billed().rows, "the large number stays");
});

// ---- the money page -----------------------------------------------------------------------------------------------------
const month = (all: number) => ({ state: "ready", month: "2026-12", today: "2026-12-22", timezone: "Asia/Taipei", population: "rent_roll_active_unarchived", counts: { all, paid: 0, reported: 0, overdue: 0, due_today: 0, future: all },
  filteredCount: 0, totals: [], overdue: [], outstanding: { leaseCount: 0, currencies: [] }, rows: [], nextCursor: null }) as never;
/** The page with the sentence already streamed in: renderToStaticMarkup does not wait for an async component. */
async function money(View: typeof MoneyPage, all: number, counts: typeof some | Error, who = staff("admin"), tab: "all" | "needs_overdue" | "yours" = "all", other: unknown[] = []) {
  const note = async (instead: React.ReactNode) => MonthNote({ session: who, month: "2026-12", anyBill: all > 0, instead, read: async () => { if (counts instanceof Error) throw counts; return counts; } });
  const EMPTY = "12 月沒有應繳的帳單。", said = { none: await note(null), empty: await note(EMPTY) };
  const show = (extra: object) => renderToStaticMarkup(<AppRouterContext.Provider value={router}><View session={who} month="2026-12" tab={tab} bills={month(all)} reports={{ state: "ready", attached: [], other, yourTurn: other.length } as never}
    payConfirm emptyMonth={EMPTY} {...extra} /></AppRouterContext.Provider>).replaceAll("<!-- -->", "");
  return { on: show({ monthNote: (instead: React.ReactNode) => { assert.ok(instead === null || instead === EMPTY, String(instead)); return instead ? said.empty : said.none; } }), off: show({}) };
}
for (const [look, View] of [["3.0", MoneyPage], ["4.0", StaffMoneyV4 as typeof MoneyPage]] as const) test(`${look} money page: both counts below the headline; with no bill the older sentence in place of 「沒有應繳的帳單」`, async () => {
  const { on, off } = await money(View, 1, some);
  assert.equal(text(line(on)).replace(/\s+/g, ""), "12月帳單已產生1份，3份未產生。預覽帳單");
  assert.match(on.match(/<header[\s\S]*?<\/header>/)![0], /today-missing-bills/, "in the headline's block");
  assert.doesNotMatch(off, /today-missing-bills|未產生/);
  assert.equal(on.replace(line(on), ""), off, "nothing else changes");
  for (const tab of ["all", "needs_overdue"] as const) {
    const none = await money(View, 0, some, staff("admin"), tab);
    assert.equal(text(line(none.on)).replace(/\s+/g, ""), "12月帳單尚未產生預覽帳單", tab); assert.doesNotMatch(none.on, /沒有應繳的帳單/); assert.match(none.off, /12 月沒有應繳的帳單。/);
  }
  assert.doesNotMatch(line((await money(View, 1, some, staff("manager"))).on), /<a /, "the manager reads it without the link");
});
for (const [look, View] of [["3.0", MoneyPage], ["4.0", StaffMoneyV4 as typeof MoneyPage]] as const) test(`${look} money page: no bill yet but a reported payment: the row and the sentence both stand`, async () => {
  const report = { id: "r1", otherMonth: true, leaseId: "l9", place: "Example place", tenantName: "Synthetic tenant", amountMinor: "100", currency: "TWD", paidOn: "2026-12-01", submittedAt: "2026-12-01T00:00:00Z", bankLast5: null, note: null, method: "transfer", screenshot: null, month: "2026-12" };
  const { on } = await money(View, 0, some, staff("admin"), "yours", [report]);
  assert.match(on, /money-other|money-report-only/);
  assert.equal(text(line(on)).replace(/\s+/g, ""), "12月帳單尚未產生預覽帳單");
  assert.equal(on.split("12 月帳單尚未產生").length, 2, "said once");
});
for (const [look, View] of [["3.0", MoneyPage], ["4.0", StaffMoneyV4 as typeof MoneyPage]] as const) test(`${look} money page: nothing missing, or the count failed: the page reads as before`, async () => {
  const log = console.error; console.error = () => {};
  try { for (const counts of [{ billed: 4, missing: 0 }, new Error("slow")]) for (const all of [0, 4]) {
    const { on, off } = await money(View, all, counts); assert.equal(text(on), text(off), `${all} bills`);
  } } finally { console.error = log; }
});
