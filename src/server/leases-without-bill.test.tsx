// MGT-233-AC1, AC5: below the large number of 今天, how many leases still have no bill this month, in both looks. Synthetic data only.
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { TodayPage } from "../components/v3/m/today/today";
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
const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never;
const LOOKS = { "3.0": TodayPage, "4.0": TodayV4 } as unknown as Record<string, React.ComponentType<Record<string, unknown>>>;
const html = (look: string, monthly: TodayMonthly, session = staff("admin")) => { const Page = LOOKS[look];
  return renderToStaticMarkup(<AppRouterContext.Provider value={router}><Page session={session} turns={turns} monthly={monthly} query={{}} now={NOW} /></AppRouterContext.Provider>).replaceAll("<!-- -->", ""); };
const text = (page: string) => page.replace(/<[^>]+>/g, "").trim();
const line = (page: string) => page.match(/<p class="v3-today-missing"[\s\S]*?<\/p>/)?.[0] ?? "";

for (const look of Object.keys(LOOKS)) test(`${look}: the sentence stands below the large number, with 「預覽帳單」 only for who may generate`, () => {
  const page = html(look, billed({ noBills: { preview: true, leases: 3 } })), said = line(page);
  assert.equal(text(said).replace(/\s+/g, ""), "12月尚有3份租約沒有帳單。預覽帳單");
  assert.ok(said.includes(`href="${BILLS_PATH}"`));
  assert.ok(page.indexOf("NT$3,000") < page.indexOf("today-missing-bills") && page.indexOf("NT$3,000") > 0, "below the large number");
  assert.equal(page.split("today-missing-bills").length, 2, "said once");
  const reader = line(html(look, billed({ noBills: { preview: false, leases: 3 } }), staff("manager")));
  assert.equal(text(reader), "12 月尚有 3 份租約沒有帳單。"); assert.doesNotMatch(reader, /<a /);
  const en = (leases: number) => text(line(html(look, billed({ noBills: { preview: false, leases } }), staff("manager", "en"))));
  assert.deepEqual([en(1), en(2)], ["Month 12: 1 lease has no bill yet.", "Month 12: 2 leases have no bill yet."]);
});
for (const look of Object.keys(LOOKS)) test(`${look}: two currencies say it once; without the notice the page is what it was; no bill at all keeps its own sentence`, () => {
  const two = html(look, billed({ rows: [{ currency: "TWD", due: "1200000", received: "0" }, { currency: "USD", due: "5000", received: "0" }], noBills: { preview: true, leases: 2 } }));
  assert.equal(two.split("today-missing-bills").length, 2);
  assert.equal(html(look, billed({ missing: 3 })), html(look, billed()), "billing_previews OFF: the number alone shows nothing");
  assert.doesNotMatch(html(look, billed()), /today-missing|沒有帳單/);
  const empty = html(look, none({ missing: 4, noBills: { preview: true } }));
  assert.match(empty, /12 月帳單尚未產生/); assert.doesNotMatch(empty, /today-missing-bills/);
});
test("the notice: counts only once the month has a bill, is gone at 0 and when unread, and needs the switch", async () => {
  const on = async () => true, off = async () => false;
  assert.deepEqual(await todayBillsNotice(staff("admin"), billed({ missing: 3 }), on), { preview: true, leases: 3 });
  assert.deepEqual(await todayBillsNotice(staff("accountant"), billed({ missing: 1 }), on), { preview: true, leases: 1 });
  assert.deepEqual(await todayBillsNotice(staff("manager"), billed({ missing: 3 }), on), { preview: false, leases: 3 });
  for (const missing of [0, undefined]) assert.equal(await todayBillsNotice(staff("admin"), billed({ missing }), on), undefined);
  assert.equal(await todayBillsNotice(staff("admin"), billed({ missing: 3 }), off), undefined);
  assert.deepEqual(await todayBillsNotice(staff("admin"), none({ missing: 3 }), on), { preview: true }, "no bill yet: the older sentence, without a number");
});
test("the reader of a company with custom roles: the number goes along; a failure only drops it, never says 0", async () => {
  const context = (async () => ({ period: "2026-12", currency: "TWD" })) as never, rows = (async () => billed().rows) as never;
  const read = (missing: () => Promise<number>) => readTodayMonthly(staff("admin"), { context, rows, missing });
  assert.equal((await read(async () => 3))?.missing, 3);
  assert.equal((await read(async () => { throw new Error("slow"); }))?.missing, undefined);
  assert.deepEqual((await read(async () => { throw new Error("slow"); }))?.rows, billed().rows, "the large number stays");
});
