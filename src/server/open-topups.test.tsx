import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { OpenTopupLine } from "../components/v3/m/money/open-topups";
import { MoneyPage } from "../components/v3/m/money/money";
import { RecordMoneyForm } from "../components/v3/m/record-money/form";
import { StaffMoneyV4 } from "../components/v4/staff-money";
import { openTopups, type OpenTopup, type OpenTopups } from "./open-topups";
import type { Session } from "./types";

(globalThis as { React?: typeof React }).React = React;
// MGT-151-AC7. Made-up data only.
const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never;
const show = (node: React.ReactNode) => renderToStaticMarkup(<AppRouterContext.Provider value={router}>{node}</AppRouterContext.Provider>);
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const row = (n: number, amountMinor: string): OpenTopup => ({ leaseId: id(n), amountMinor, currency: "TWD", minorUnit: 2, tenant: `租客${n}`, spaceLabel: `${n}F`, propertyName: "示範公寓" });
const session = (role: Session["role"] = "manager", kind: Session["kind"] = "staff") => ({ kind, role, orgId: id(90), liveOrgId: id(90), userId: id(91), sessionId: id(92), name: "Synthetic", email: "fixture@example.invalid",
  locale: "zh-TW", environment: "live", calendar: "gregorian", leaseId: null }) as Session;
const line = (open: OpenTopups, locale: "zh-TW" | "en" = "zh-TW") => show(<OpenTopupLine open={open} locale={locale} retryHref="/m/payments" />);

test("one lease: one line, straight to its 退租結算", () => {
  const html = line({ state: "ready", rows: [row(1, "300000")] });
  assert.equal(html, `<p class="num" data-testid="open-topups"><a href="/m/leases/${id(1)}?tab=settlement">另有退租結算應補 NT$3,000・1 份租約</a></p>`);
  assert.match(line({ state: "ready", rows: [row(1, "300000")] }, "en"), />Plus NT\$3,000 owed after move-out settlements · Leases: 1</);
});

test("several leases: the total is the sum of the list behind the line, in the reader's order", () => {
  const html = line({ state: "ready", rows: [row(2, "300000"), row(1, "125000")] });
  assert.match(html, /<summary[^>]*>另有退租結算應補 NT\$4,250・2 份租約<\/summary><h2>退租結算尚有應補<\/h2>/);
  const items = [...html.matchAll(/<li data-testid="open-topup">(.*?)<\/li>/g)].map(match => match[1]);
  assert.deepEqual(items.map(item => item.replace(/<[^>]+>/g, "")), ["租客2・示範公寓 2F 尚應補 NT$3,000 前往退租結算", "租客1・示範公寓 1F 尚應補 NT$1,250 前往退租結算"]);
  assert.ok(items[0].includes(`href="/m/leases/${id(2)}?tab=settlement"`));
});

test("nothing open, off or not allowed: no line, never NT$0; a failed read says so", () => {
  for (const open of [{ state: "ready", rows: [] }, { state: "off" }, { state: "forbidden" }] as OpenTopups[]) assert.equal(line(open), "");
  const failed = line({ state: "unavailable" }); assert.match(failed, /再試一次/); assert.doesNotMatch(failed, /NT\$/);
});

test("the line stands beside 未結餘額 on both looks of 收款, also in a month without bills", () => {
  const data = { month: "2026-12", tab: "all", reports: { state: "forbidden" }, bills: { state: "ready", month: "2026-12", today: "2026-12-22", timezone: "Asia/Taipei", population: "rent_roll_active_unarchived",
    counts: { all: 0, paid: 0, reported: 0, overdue: 0, due_today: 0, future: 0 }, filteredCount: 0, totals: [], filteredTotals: [], overdue: [], outstanding: { leaseCount: 0, currencies: [] }, rows: [], nextCursor: null } };
  const topups = <OpenTopupLine open={{ state: "ready", rows: [row(1, "300000")] }} locale="zh-TW" retryHref="/m/payments" />;
  for (const Page of [MoneyPage, StaffMoneyV4] as unknown as React.ComponentType<Record<string, unknown>>[])
    assert.match(/<header[\s\S]*?<\/header>/.exec(show(<Page session={session()} {...data} topups={topups} />))?.[0] ?? "", /另有退租結算應補 NT\$3,000・1 份租約/);
});

test("記錄收到的錢: without an open bill the sentence replaces the form; with one it stands above it", () => {
  const choice = { leaseId: id(1), tenant: "租客1", spaceLabel: "1F", propertyName: "示範公寓", currency: "TWD", balanceMinor: 100000, paidMinor: 0 };
  const form = (choices: object[], topups: OpenTopup[], lease: string) => show(<RecordMoneyForm choices={choices as never} topups={topups} today="2026-12-24" initialLeaseId={lease} cancelHref="/m/payments" endpoint="/api/flows/recordPayment" />);
  const only = form([choice], [row(2, "300000")], id(2));
  assert.match(only, /<optgroup label="退租結算尚有應補"><option value="[^"]+" selected="">租客2/);
  assert.match(only, /這位租客沒有待收的帳單，但退租結算尚應補 NT\$3,000。請到退租結算記錄此筆款項。/);
  assert.ok(only.includes(`href="/m/leases/${id(2)}?tab=settlement">前往退租結算</a>`));
  assert.doesNotMatch(only, /type="submit"|name="amount|inputmode="decimal"/i, "money for a settlement can be recorded on a bill");
  const both = form([choice], [row(1, "300000")], id(1));
  assert.match(both, /退租結算另有應補 NT\$3,000。如果收到的是此筆款項，請到退租結算記錄。/); assert.match(both, /type="submit"/); assert.doesNotMatch(both, /<optgroup/);
  assert.doesNotMatch(form([choice], [], id(1)), /退租結算/);
});

test("only the roles that record money read it; nobody else's request reaches the database", async () => {
  const never = async (): Promise<never> => { throw new Error("read"); };
  const deps = { v3: never, transaction: never, names: never } as unknown as Parameters<typeof openTopups>[1];
  assert.deepEqual(await openTopups(session("maintenance"), deps), { state: "forbidden" });
  for (const kind of ["tenant", "owner"] as const) assert.deepEqual(await openTopups(session(null, kind), deps), { state: "forbidden" }, kind);
  assert.deepEqual(await openTopups(session(), { ...deps, v3: async () => false } as typeof deps), { state: "off" });
});
