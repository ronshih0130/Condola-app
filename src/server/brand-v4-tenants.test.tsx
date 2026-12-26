import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { LocaleProvider } from "../components/locale";
import { TenantV4 } from "../components/v4/tenant";
import { TenantsListV4 } from "../components/v4/tenants-list";
import { Mgt175List } from "../components/v3/m/lists/list";
import { TenantOverviewView } from "../components/v3/m/tenants/tenant-overview";
import { accountantFixture, id, lease, name, overviewFixture } from "../components/v3/m/tenants/tenant-overview.fixtures";
import type { TenantOverview } from "./b3-tenant-one";
import type { ListData, ListRow } from "./mgt175-lists";

(globalThis as { React?: typeof React }).React = React;
const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} } as never;
const html = (node: React.ReactNode) => renderToStaticMarkup(<AppRouterContext.Provider value={router}><LocaleProvider locale="zh-TW">{node}</LocaleProvider></AppRouterContext.Provider>).replaceAll("<!-- -->", "");
const hrefs = (page: string) => [...new Set([...page.matchAll(/<a [^>]*href="([^"]+)"/g)].map(found => found[1]))].sort();
type Ready = Extract<ListData, { state: "ready" }>;
const row = (id: string, turn: ListRow["turn"], extra: Partial<ListRow> = {}): ListRow => ({ id, name: `租客${id}`, place: `永和中正路公寓 ${id}`, phone: `+88690000000${id}`, turn, status: "joined", joined: true, leaseStatus: "active", ...extra });
const rows = [row("1", "rest"), row("2", "waiting", { status: "notJoined", joined: false }), row("3", "mine", { phone: null }), row("4", "rest", { leaseStatus: "ended" })];
const data = (extra: Partial<Ready> = {}): Ready => ({ state: "ready", rows, accountant: false, phone: true, money: false, manage: true, clickable: true, month: "2026-12", canConfirm: false, ...extra });
const list = (d: ListData, params = {}, canInvite = false) => html(<TenantsListV4 data={d} locale="zh-TW" params={params} canInvite={canInvite} />);
const cards = (page: string) => page.slice(page.indexOf("<ul"));

test("the list: whoever waits for you first, then whoever waits for others; every tenant and number as in 3.0", () => {
  const page = list(data()), order = [...cards(page).matchAll(/data-turn="(\w+)"/g)].map(found => found[1]);
  assert.deepEqual(order, ["mine", "waiting", "rest", "rest"]);
  assert.deepEqual(hrefs(page), hrefs(html(<Mgt175List kind="tenants" data={data()} locale="zh-TW" params={{}} />)));
  for (const text of ["有 4 位租客，1 位尚未加入。", "手機尚未填寫", "未加入", "0900-000-001", "已結束"]) assert.ok(page.includes(text), text);
});
test("會計 gets no phone number, no word on who joined and no tabs; without the right to open a tenant there is no link", () => {
  const own = data({ accountant: true, phone: false, rows: rows.map(({ phone: _phone, joined: _joined, ...rest }) => ({ ...rest, turn: "rest" as const, status: "notJoined" })) });
  const page = list(own, { tab: "mine" });
  assert.doesNotMatch(page, /0900|手機|加入|待你處理/); assert.match(page, /搜尋物件、單位/); assert.match(page, /租客1/);
  assert.deepEqual(hrefs(list(data({ clickable: false }))).filter(href => /\/m\/tenants\/\d/.test(href)), []);
});
test("51 tenants: somebody who waits for you is on page 1 even when the name comes last; page 2 has the rest", () => {
  const many = data({ rows: [...Array.from({ length: 50 }, (_, n) => row(String(100 + n), "rest")), row("9", "mine")] });
  assert.match(cards(list(many)), /租客9/); assert.doesNotMatch(cards(list(many, { page: "2" })), /租客9</); assert.match(list(many, { page: "2" }), /租客149/);
});
test("nothing yet, nothing found, no permission and a failed read each say so", () => {
  assert.match(list(data({ rows: [] }), {}, true), /尚無租客加入[\s\S]*href="\/m\/units"/); assert.doesNotMatch(list(data({ rows: [] })), /href="\/m\/units"/);
  assert.match(list(data(), { q: "沒有這個人" }), /找不到符合的結果/);
  assert.match(list({ state: "forbidden" }), /你目前的角色無法查看此頁。/); assert.match(list({ state: "unavailable" }), /資料載入失敗[\s\S]*再試一次/);
});

const one = (d: TenantOverview, extra = {}) => html(<TenantV4 data={d} id={id} {...extra} />), old = (d: TenantOverview) => html(<TenantOverviewView data={d} id={id} />);
const parts = (page: string) => [...page.matchAll(/data-overview-section="([^"]+)"/g)].map(found => found[1]);
test("one tenant: payments and repairs first, contact last; the same facts and links as 3.0", () => {
  const page = one(overviewFixture);
  assert.deepEqual(parts(page), ["payments", "repairs", "lease", "messages", "contact"]);
  for (const text of ["測試租客住測試單位，租約到 2027/4/30。", "+19995550123", "tenant@example.test", "NT$18,500 / 月", "部分已繳", "還差 NT$3,500", "已繳", "測試報修", "處理中", "測試訊息", "今天 09:12"]) assert.ok(page.includes(text), text);
  // New: the way back to the list and the repair itself, which this role may already open from 維修.
  assert.deepEqual(hrefs(page), [...hrefs(old(overviewFixture)), "/m/tenants", "/m/tickets/repair-id"].sort());
});
test("MGT-157-AC15: a month written off after a part had been received shows that part and 「已轉呆帳」, as 3.0 does; without received money it stays 「NT$0」 and 「—」", () => {
  const month = { leaseId: "lease-id", status: "stopped" as const, currency: "TWD", dueDate: "2026-10-01", remainingMinor: "0" };
  const page = one({ state: "ready", id, name, lease, payments: { state: "ready", currentMonth: "2026-11", months: [
    { ...month, month: "2026-10", totalMinor: "400000", confirmedMinor: "400000", stopKind: "written_off" }, { ...month, month: "2026-09", totalMinor: "0", confirmedMinor: "0" }] } });
  const rows = page.split('<li data-status="stopped">').slice(1).map(part => part.slice(0, part.indexOf("</li>")));
  assert.equal(rows.length, 2);
  assert.match(rows[0], /，已繳 NT\$4,000<[\s\S]*>已轉呆帳</); assert.doesNotMatch(rows[0], /—|還差/);
  assert.match(rows[1], /，NT\$0<[\s\S]*>—</); assert.doesNotMatch(rows[1], /已繳|已轉呆帳|已作廢/);
});
test("only the parts the read gave: 會計 sees money and lease, never contact, repairs or messages", () => {
  assert.deepEqual(parts(one(accountantFixture)), ["payments", "lease"]);
  assert.doesNotMatch(one(accountantFixture), /聯絡資料|手機|Email|加入|報修|訊息|tenant@example.test|\/m\/messages|\/m\/tickets/);
  assert.deepEqual(parts(one({ state: "ready", id, name, lease })), ["lease"]);
});
test("a part that failed leaves the others; a page that is refused or failed says so", () => {
  const page = one({ ...overviewFixture, repairs: { state: "unavailable" } });
  assert.match(page, /目前無法載入，請再試一次。[\s\S]*href="\/m\/tenants\/contact-id">再試一次/); assert.match(page, /部分已繳/); assert.doesNotMatch(page, /測試報修/);
  assert.match(one({ state: "forbidden" }), /你目前的角色無法查看此頁。/); assert.match(one({ state: "unavailable" }), /資料載入失敗/);
});
test("a tenant without a lease gets 「建立租約」 exactly where 3.0 gives it", () => {
  const none: TenantOverview = { ...overviewFixture, lease: { state: "ready", leases: [] } };
  for (const d of [none, { ...none, canCreateLease: true as const }]) assert.equal(/href="\/m\/leases\/new/.test(one(d)), /href="\/m\/leases\/new/.test(old(d)));
  assert.match(one({ ...none, canCreateLease: true }), /href="\/m\/leases\/new\?tenantId=contact-id"/);
});
test("off, both pages are today's, and the company's switch decides", () => {
  for (const path of ["page.tsx", "tenant-one-page.tsx"]) assert.match(readFileSync(`src/components/v3/m/tenants/${path}`, "utf8"), /const v4 = await pageBrandV4\(session\.orgId\);/);
  assert.doesNotMatch(old(overviewFixture) + html(<Mgt175List kind="tenants" data={data()} locale="zh-TW" params={{}} />), /b4-/);
});
