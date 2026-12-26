import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { MoneyPage } from "../components/v3/m/money/money";
import { StaffMoneyV4 } from "../components/v4/staff-money";
import { recordMoneyBackHref } from "./b074-record-money";
import { moneyWays } from "./money-ways";
import type { PermKey } from "./perms";
import type { Session } from "./types";

(globalThis as { React?: typeof React }).React = React;
// Made-up data only.
const session = (role: string, extra: Partial<Session> = {}) => ({ kind: "staff", role, orgId: "org", liveOrgId: "org", userId: "user", sessionId: "session", name: "陳安禾", email: "fixture@example.invalid",
  locale: "zh-TW", environment: "live", calendar: "gregorian", leaseId: null, ...extra }) as Session;
const custom = (keys: PermKey[]) => session("admin", { customRole: { orgId: "org", userId: "user", sessionId: "session", nativeRole: "admin", assigned: true, keys, photos: false, audit: false } } as Partial<Session>);
const BACK = "/m/payments?month=2026-12&tab=overdue";
const answer = (value: boolean) => async () => value;
const labels = async (who: Session, bills = true, record = true) => (await moneyWays(who, "2026-12", BACK, { bills: answer(bills), record: answer(record) })).map(way => way.label);

test("MGT-232-AC2: each role gets the links it can use, with each switch on and off", async () => {
  const [preview, electricity, received] = ["帳單預覽", "電費登記", "記錄收到的錢"];
  const roles = { admin: [preview, electricity, received], manager: [electricity, received], accountant: [preview, received], maintenance: [] };
  for (const [role, all] of Object.entries(roles)) for (const bills of [true, false]) for (const record of [true, false])
    assert.deepEqual(await labels(session(role), bills, record), all.filter(label => (bills || label !== preview) && (record || label !== received)), `${role}, bills ${bills}, record ${record}`);
  assert.deepEqual(await labels(session("admin", { kind: "tenant", role: null } as Partial<Session>)), []);
  assert.deepEqual(await labels(session("admin", { needsSandbox: true } as Partial<Session>)), []);
  // The page of 記錄收到的錢 has no English words.
  assert.deepEqual(await labels(session("admin", { locale: "en" })), ["Bill preview", "Register electricity"]);
});

test("MGT-232-AC2: a role of one's own needs the right of the address and the right of the page", async () => {
  assert.deepEqual(await labels(custom(["props.view", "pay.record", "stmt.view", "stmt.generate", "leases.edit"])), ["帳單預覽", "電費登記", "記錄收到的錢"]);
  assert.deepEqual(await labels(custom(["props.view", "stmt.view", "stmt.generate", "leases.edit"])), ["電費登記"]);
  assert.deepEqual(await labels(custom(["props.view", "pay.record", "stmt.generate", "leases.edit"])), ["記錄收到的錢"], "without stmt.view the preview can't read its bills");
  assert.deepEqual(await labels(custom(["pay.record", "stmt.view", "stmt.generate", "leases.edit"])), ["電費登記", "記錄收到的錢"], "nor without props.view");
  assert.deepEqual(await labels(custom(["stmt.view"])), []);
  // Take one right away, and exactly its own link goes.
  assert.deepEqual(await labels(custom(["props.view", "pay.record", "stmt.view", "leases.edit"])), ["電費登記", "記錄收到的錢"], "without stmt.generate");
  assert.deepEqual(await labels(custom(["props.view", "pay.record", "stmt.view", "stmt.generate"])), ["帳單預覽", "記錄收到的錢"], "without leases.edit");
});

test("MGT-232-AC2: a switch that can't be read is no link, and is asked only for people who may open the page", async () => {
  // Outside the app the real readers can't reach a database: both answer no.
  const before = process.env.DATABASE_URL; delete process.env.DATABASE_URL;
  try { assert.deepEqual((await moneyWays(session("admin"), "2026-12", BACK)).map(way => way.label), ["電費登記"]); }
  finally { if (before !== undefined) process.env.DATABASE_URL = before; }
  const asked: string[] = [], switches = { bills: async () => { asked.push("bills"); return true; }, record: async () => { asked.push("record"); return true; } };
  await moneyWays(session("manager"), "2026-12", BACK, switches); assert.deepEqual(asked, ["record"]);
  await moneyWays(custom(["stmt.view"]), "2026-12", BACK, switches); assert.deepEqual(asked, ["record"]);
});

test("MGT-232-AC3/AC4: the preview takes the current month or the next along, no other; the electricity none; and 「返回」 leads back to 收款", async () => {
  const of = async (month: string) => Object.fromEntries((await moneyWays(session("admin"), month, BACK, { bills: answer(true), record: answer(true) }, "2026-12")).map(way => [way.key, way.href]));
  const december = await of("2026-12");
  assert.deepEqual([december.bills, december.utilities], ["/m/payments/bills?month=2026-12", "/m/rent/utilities"]);
  assert.equal(recordMoneyBackHref(new URL(december.record, "https://example.invalid").searchParams.get("from")), BACK);
  assert.equal((await of("2027-01")).bills, "/m/payments/bills?month=2027-01");
  for (const month of ["2026-11", "2025-12", "0001-01", "2027-02", "2027-12", "9999-12"]) assert.equal((await of(month)).bills, "/m/payments/bills", month);
  assert.equal((await of("2026-11")).utilities, "/m/rent/utilities");
});

test("MGT-232-AC1/AC5/AC6: both looks show the links at the top, in every state of the list, and nothing when there are none", async () => {
  const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never;
  const ways = await moneyWays(session("admin"), "2026-12", BACK, { bills: answer(true), record: answer(true) });
  const empty = { state: "ready", month: "2026-12", today: "2026-12-22", timezone: "Asia/Taipei", population: "rent_roll_active_unarchived", counts: { all: 0, paid: 0, reported: 0, overdue: 0, due_today: 0, future: 0 },
    filteredCount: 0, totals: [], overdue: [], outstanding: { leaseCount: 0, currencies: [] }, rows: [], nextCursor: null };
  for (const View of [MoneyPage, StaffMoneyV4]) for (const bills of [empty, { state: "unavailable" }, { state: "forbidden" }]) {
    const show = (given?: typeof ways) => renderToStaticMarkup(<AppRouterContext.Provider value={router}><View session={session("admin")} month="2026-12" tab="all" bills={bills as never}
      reports={{ state: "unavailable" } as never} payConfirm {...(given ? { ways: given } : {})} /></AppRouterContext.Provider>);
    const html = show(ways), found = [...html.matchAll(/<a[^>]*href="(\/m\/(?:payments\/(?:list|bills|record)|rent\/utilities)[^"]*)"[^>]*>([^<]*)<\/a>/g)].map(match => match[2]);
    assert.deepEqual(found, ["待確認繳款", "帳單預覽", "電費登記", "記錄收到的錢"], `${View.name} ${bills.state}`);
    assert.doesNotMatch(html, /money-to-(bills|utilities|record)"[^>]*(disabled|aria-disabled)/);
    assert.doesNotMatch(show(), /money-to-(bills|utilities|record)/);
    assert.equal(show().match(/待確認繳款/g)?.length, 1);
  }
});
