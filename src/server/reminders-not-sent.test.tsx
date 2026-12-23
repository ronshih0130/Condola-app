import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { RemindersNotSentList } from "../components/v3/m/reminders-not-sent";
import { TodayPage } from "../components/v3/m/today/today";
import { TodayV4 } from "../components/v4/today";
import { todayTurnCounts, type TodayTurns } from "../lib/b3-today";
import { remindersNamed, type ReminderNotSentRow } from "./reminders-not-sent";
import type { Session } from "./types";

// MGT-229-AC1 and AC3 as they are drawn. Who is in it is tested on a database (reminders-not-sent.integration.test.ts).
(globalThis as { React?: typeof React }).React = React;
const NOW = new Date("2026-12-24T03:00:00Z"), ORG = "10000000-0000-4000-8000-000000000001";
const staff = (locale: "zh-TW" | "en") => ({ kind: "staff", role: "admin", orgId: ORG, liveOrgId: ORG, userId: "user", sessionId: "session", name: "王怡君", email: "a@example.invalid", locale, environment: "live", calendar: "gregorian" }) as unknown as Session;
const off = { state: "off" } as const;
const turns = (reminders: TodayTurns["reminders"], extra: Partial<TodayTurns> = {}) => ({ payments: off, rentals: off, overdue: off, roomUnits: {}, reminders, ...extra }) as TodayTurns;
const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never;
const draw = (node: React.ReactNode) => renderToStaticMarkup(<AppRouterContext.Provider value={router}>{node}</AppRouterContext.Provider>).replaceAll("<!-- -->", "").replaceAll("&#x27;", "'");
const pages = { "3.0": TodayPage, "4.0": TodayV4 } as const;
const page = (version: keyof typeof pages, read: TodayTurns, locale: "zh-TW" | "en" = "zh-TW") => {
  const Page = pages[version] as typeof TodayPage;
  return draw(<Page session={staff(locale)} turns={read} query={{}} now={NOW} />);
};
const ready = (people: number, brokenOn: string | null = null) => ({ state: "ready" as const, people, brokenOn });

test("one row: the number of a complete run, or only the day of one that wasn't; both open the list", () => {
  for (const version of ["3.0", "4.0"] as const) {
    for (const [read, zh, en] of [
      [ready(2), "2 位租客可能未收到繳款提醒，請直接聯絡。", "2 tenants may not have received a payment reminder. Please contact them directly."],
      [ready(1), "1 位租客可能未收到繳款提醒，請直接聯絡。", "1 tenant may not have received a payment reminder. Please contact them directly."],
      [ready(0, "2026-12-24"), "的繳款提醒未完整寄出，請查看名單並直接聯絡租客。", "weren't all sent. Please check the list and contact the tenants directly."],
      [ready(3, "2026-12-23"), "的繳款提醒未完整寄出，請查看名單並直接聯絡租客。", "weren't all sent. Please check the list and contact the tenants directly."],
    ] as const) {
      const chinese = page(version, turns(read)), english = page(version, turns(read), "en");
      assert.ok(chinese.includes(zh), `${version} ${zh}\n${chinese}`); assert.ok(english.includes(en), `${version} ${en}\n${english}`);
      if (read.brokenOn) {
        assert.doesNotMatch(chinese, /位租客可能/); assert.doesNotMatch(english, /tenants? may not/);
        assert.match(chinese, new RegExp(`12\\D{1,3}${Number(read.brokenOn.slice(8))}\\D{0,3}的繳款提醒未完整寄出`));
      }
      assert.match(chinese, version === "3.0" ? /<a class="v3-today-row" href="\/m\/payments\/reminders"/ : /<a class="b4-today-row" href="\/m\/payments\/reminders"/);
      assert.match(chinese, /今天有 1 件/);
      if (version === "4.0") { assert.match(chinese, />看名單</); assert.match(english, />View list</); }
      const line = chinese.split("<li").find(part => part.includes("繳款提醒"))!;
      assert.doesNotMatch(line, /danger|warn|overdue|稍後/, "no warning colour, and nothing to put off");
    }
  }
});

test("nothing to say: no row, and the page stays as it is without the read", () => {
  const some = { bank: { state: "ready", count: 4, oldestMonth: "2026-11", since: "2026-11-28" } } as never;
  for (const version of ["3.0", "4.0"] as const) for (const read of [ready(0), off]) assert.equal(page(version, turns(read, some)), page(version, turns(undefined, some)), version);
  assert.deepEqual(todayTurnCounts(turns(ready(0), some)), todayTurnCounts(turns(undefined, some)));
});

test("it stands with the money, after the reports to confirm, and counts as one", () => {
  const payment = { id: "00000000-0000-4000-8000-000000000001", rule: "P1", holder: "manager", step: "confirm_payment", since: "2026-12-20T00:00:00Z", sinceExact: true, timezone: "Asia/Taipei",
    amountMinor: 980000, currency: "TWD", paidOn: "2026-12-20", leaseId: "00000000-0000-4000-8000-000000000002", place: "永和中正路公寓 3C", tenantName: "張志明" };
  const read = turns(ready(120), {
    payments: { state: "ready", counts: [{ holder: "manager", step: "confirm_payment", count: 1 }], yourTurn: 1, mine: [payment], others: [] } as never,
    bank: { state: "ready", count: 4, oldestMonth: "2026-11", since: "2026-11-28" } as never, reply: { state: "ready", threads: 3, oldest: "2026-12-20T01:00:00Z" } as never });
  for (const version of ["3.0", "4.0"] as const) {
    const html = page(version, read);
    const at = (text: string) => { const found = html.indexOf(text); assert.ok(found > 0, `${version} ${text}`); return found; };
    assert.ok(at("永和中正路公寓 3C") < at("120 位租客"), version); assert.ok(at("120 位租客") < at("銀行對帳"), version);
    assert.match(html, /今天有 4 件/, version);
  }
});

test("a read that failed says so with its name and is never an empty day", () => {
  for (const version of ["3.0", "4.0"] as const) {
    const html = page(version, turns({ state: "unavailable" }, { bank: { state: "ready", count: 0, oldestMonth: null, since: null } as never }));
    assert.match(html, /繳款提醒目前無法載入，請再試一次。/, version); assert.doesNotMatch(html, /\d+ 件|皆已處理完成|沒有待你處理/, version);
  }
});

test("the list: one row for each tenant and bill that opens the lease at the bill, with no way to send it again", () => {
  const row = (extra: Partial<ReminderNotSentRow> = {}): ReminderNotSentRow => ({ leaseId: "11111111-1111-4111-8111-111111111111", month: "2026-12", tenant: "陳小明", place: "晴光路 3A", dueDate: "2026-12-23", daysLate: 1, balance: "1850000", currency: "TWD", ...extra });
  const list = (rows: ReminderNotSentRow[] | null, locale: "zh-TW" | "en" = "zh-TW") => draw(<RemindersNotSentList rows={rows} locale={locale} calendar="gregorian" />);
  const html = list([row(), row({ tenant: "王小華", month: "2027-01", dueDate: "2026-12-27", daysLate: 0, balance: "920000" })]);
  assert.match(html, /以下提醒 Email 未確認寄出，也不會補寄。請直接聯絡租客。/);
  const [first, second] = html.split("<li").slice(1);
  assert.match(first, /href="\/m\/leases\/11111111-1111-4111-8111-111111111111#bill-2026-12"/);
  assert.match(first, /陳小明.*晴光路 3A.*12\D+23\D* 到期・逾期 1 天.*18,500/); assert.match(second, /#bill-2027-01.*王小華.*9,200/); assert.doesNotMatch(second, /逾期/);
  assert.doesNotMatch(html, /<button|重寄|補寄<|寄出</);
  assert.match(list([]), /目前沒有需要聯絡的租客。/); assert.match(list([], "en"), /There are no tenants to contact right now\./);
  const failed = list(null);
  assert.match(failed, /目前無法載入，請再試一次。/); assert.match(failed, /<button[^>]*>再試一次<\/button>/); assert.doesNotMatch(failed, /沒有需要聯絡/);
});

test("only a setting that names the company is asked further", () => {
  assert.equal(remindersNamed({ enabled: true, allowed_org_ids: [ORG] }, ORG), true);
  for (const value of [null, undefined, "on", {}, { enabled: "true", allowed_org_ids: [ORG] }, { enabled: false, allowed_org_ids: [ORG] }, { enabled: true }, { enabled: true, allowed_org_ids: ORG }, { enabled: true, allowed_org_ids: [] }]) {
    assert.equal(remindersNamed(value, ORG), false, JSON.stringify(value));
  }
});
