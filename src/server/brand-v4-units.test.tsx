import assert from "node:assert/strict";
import test from "node:test";
import React, { type ContextType, type ReactElement } from "react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { UnitsListV4 } from "../components/v4/units-list";
import { Mgt175List, type ListParams } from "../components/v3/m/lists/list";
import { roomListTurn } from "../components/v3/m/lists/rules";
import type { Mgt172Room } from "../components/v3/m/properties/room-rows";
import { EMPTY_ACTIONS, resolveEmptyCta } from "../lib/empty-cta";
import type { ListData, ListRow } from "./mgt175-lists";

(globalThis as typeof globalThis & { React?: typeof React }).React = React;
const html = (node: ReactElement) => renderToStaticMarkup(<AppRouterContext.Provider value={{ refresh() {} } as NonNullable<ContextType<typeof AppRouterContext>>}>{node}</AppRouterContext.Provider>);
/** What a person reads, a bar between two pieces. */
const text = (page: string) => page.replace(/<dialog[\s\S]*?<\/dialog>/g, "").replace(/<[^>]+>/g, "|").replace(/&amp;/g, "&").replace(/\|[\s|]*/g, "|");
const row = (id: string, room: Partial<Mgt172Room> = {}, more: Partial<ListRow> = {}): ListRow => {
  const full: Mgt172Room = { id, label: id, place: `示範大樓 ${id}`, leaseId: null, leaseStatus: null, ...room };
  return { id, name: id, place: "示範大樓", status: "room", roomKind: "room", room: full, turn: roomListTurn(full), ...more };
};
type Ready = Extract<ListData, { state: "ready" }>;
const list = (rows: ListRow[], more: Partial<Ready> = {}): Ready => ({ state: "ready", rows, accountant: false, phone: false, money: true, manage: true, clickable: true, canConfirm: true, month: "2026-12", ...more });
const draw = (data: ListData, params: ListParams = {}, locale: "zh-TW" | "en" = "zh-TW") => html(<UnitsListV4 data={data} locale={locale} params={params} />);
const rent = (amount: string, status: NonNullable<Mgt172Room["rent"]>["status"]) => ({ amount, currency: "TWD", status });
const invite = (state: "joined" | "pending", name: string) => ({ state, name, contactId: `c-${name}` }) as Mgt172Room["invite"];

const LATE = row("3A", { leaseId: "l1", leaseStatus: "active", personName: "林家豪", tenantHref: "/m/tenants/t1", endDate: "2027-03-14", rent: rent("950000", "overdue") });
const PAID = row("4A", { leaseId: "l2", leaseStatus: "active", personName: "李佳蓉", tenantHref: "/m/tenants/t2", endDate: "2027-05-31", rent: rent("950000", "paid") });
const SIGN = row("207", { leaseId: "l3", leaseStatus: "pending_signature", personName: "簡志豪", tenantHref: "/m/tenants/t3", startsOn: "2027-01-01", rent: rent("900000", null) });
const FREE = row("4B", { inviteAvailable: true, rent: rent("900000", null) });
const ASKED = row("701", { invite: invite("pending", "周雅婷") });
const JOINED = row("706", { invite: invite("joined", "高志明"), tenantHref: "/m/tenants/t6" });
const LEFT = row("2A", { inviteAvailable: true, tenantLeft: true, personName: "舊租客", owed: { leaseId: "l9", amount: "300000", currency: "TWD" } });
const ROWS = [LATE, PAID, SIGN, FREE, ASKED, JOINED, LEFT];
/** One room's part of the page. */
const part = (page: string, id: string) => page.split('class="b4-unit-row" role="row"').find(one => one.includes(`<b>${id}</b>`)) ?? assert.fail(`no ${id}`);

test("MGT-175: the same rooms, sentence and counts as 3.0 and in 3.0's order, on every tab and in a search", () => {
  for (const params of [{}, { tab: "mine" }, { tab: "waiting" }, { q: "70" }, { q: "70", tab: "mine" }, { q: "沒有" }] as ListParams[]) {
    const now = draw(list(ROWS), params), then = html(<Mgt175List kind="units" data={list(ROWS)} locale="zh-TW" params={params} />);
    const ids = (page: string) => [...new Set([...page.matchAll(/href="\/m\/units\/room\/([^"]+)"/g)].map(match => match[1]))];
    assert.deepEqual(ids(now), ids(then), JSON.stringify(params));
    // Nothing found: 4.0 leaves the tabs out, each would say 0.
    for (const pattern of [/data-testid="mgt175-summary">([^<]+)</, ...(params.q === "沒有" ? [] : [/(\d+)<\/span><\/a><\/nav>/])]) assert.equal(pattern.exec(now)?.[1], pattern.exec(then)?.[1], `${JSON.stringify(params)} ${pattern}`);
  }
  assert.deepEqual([...draw(list(ROWS)).matchAll(/data-turn="(\w+)"/g)].map(match => match[1]), ROWS.map(one => one.turn), "a room stands beside its neighbours, whoever's turn it is");
});

test("a let room: who, until when, the rent and this month; the lease and the tenant are links", () => {
  const page = draw(list(ROWS)), late = part(page, "3A");
  assert.match(text(late), /\|3A\|示範大樓\|林家豪，\|到期 2027\/3\/14\|12 月逾期未繳\|月租 \|NT\$9,500\|租約\|租客\|/); assert.match(late, /b4-st danger/);
  assert.match(late, /href="\/m\/leases\/l1"/); assert.match(late, /href="\/m\/tenants\/t1"/); assert.doesNotMatch(late, /建立租約|邀請租客/);
  assert.match(text(part(page, "4A")), /12 月已繳/);
  assert.match(text(part(page, "207")), /簡志豪，\|2027\/1\/1 起租\|待簽署\|月租 \|NT\$9,000/);
});

test("MGT-172-AC1: a free room offers the lease and the invitation in the two fixed places, and its invitation stands on the page once", () => {
  const page = draw(list(ROWS)), free = part(page, "4B");
  assert.match(text(free), /\|待出租\|月租 \|NT\$9,000\|建立租約\|邀請租客\|/); assert.match(free, /href="\/m\/leases\/new\?roomId=4B"/);
  assert.equal(page.match(/data-testid="mgt172-room-invite-open"/g)?.length, 2, "4B and 2A"); assert.equal(free.match(/<dialog/g)?.length, 1);
  // Somebody is invited: nothing to do for staff. Somebody has joined: the lease is next, with that person in it.
  assert.match(text(part(page, "701")), /周雅婷\|已邀請・尚未加入/); assert.doesNotMatch(part(page, "701"), /建立租約|邀請租客/); assert.match(part(page, "701"), /<div class="ways"><div role="cell"><\/div><div role="cell"><\/div><\/div>/, "nothing to do: the two places stay empty");
  assert.match(part(page, "706"), /href="\/m\/leases\/new\?roomId=706&amp;tenantId=c-高志明|roomId=706&amp;tenantId=c-%E9%AB%98/); assert.match(part(page, "706"), /href="\/m\/tenants\/t6"/);
});

test("MGT-202-AC5c, MGT-231: the tenant who has left has no name here, only what is still owed, with its link", () => {
  const page = part(draw(list(ROWS)), "2A");
  assert.doesNotMatch(page, /舊租客/); assert.match(text(page), /待出租\|已退租・待收 NT\$3,000\|/);
  const then = html(<Mgt175List kind="units" data={list([LEFT])} locale="zh-TW" params={{}} />);
  assert.equal(/data-testid="room-owed" href="([^"]+)"|href="([^"]+)" data-testid="room-owed"/.exec(page)?.slice(1).find(Boolean), /href="([^"]+)" data-testid="room-owed"|data-testid="room-owed" href="([^"]+)"/.exec(then)?.slice(1).find(Boolean));
});

test("who may not see money or manage leases sees neither amounts nor the two places; without 物件 the room is no link", () => {
  const page = draw(list(ROWS, { money: false, manage: false, clickable: false }));
  assert.doesNotMatch(page, /NT\$|已退租|逾期未繳|已繳|月租/); assert.doesNotMatch(page, /href="\/m\/(leases|tenants|units\/room)/); assert.doesNotMatch(page, /<dialog/);
  assert.match(text(part(page, "3A")), /林家豪，\|到期 2027\/3\/14\|出租中/);
});

test("a whole unit opens its own page; 50 rooms a page", () => {
  assert.match(draw(list([row("整戶", {}, { roomKind: "whole_unit" })])), /href="\/m\/units\/whole\/整戶"/);
  const many = list(Array.from({ length: 60 }, (_, n) => row(`R${n}`, n < 55 ? { leaseId: `l${n}`, leaseStatus: "active", personName: "示範" } : {})));
  const first = draw(many), second = draw(many, { page: "2" });
  assert.equal(first.match(/data-testid="mgt175-row"/g)?.length, 50); assert.equal(second.match(/data-testid="mgt175-row"/g)?.length, 10);
  assert.match(second, /<b>R59<\/b>/); assert.match(draw(many, { tab: "mine" }), /<b>R59<\/b>/); assert.match(first, /page=2/); assert.doesNotMatch(second, /page=3/);
});

test("no permission, a failed read, no rooms, nothing found, an empty tab", () => {
  assert.match(text(draw({ state: "forbidden" })), /單位與房間/); assert.doesNotMatch(draw({ state: "forbidden" }), /type="search"|role="table"/);
  const failed = draw({ state: "unavailable" }, { q: "4B", tab: "mine", page: "2" });
  assert.match(failed, /role="alert"/); assert.match(failed, /href="\/m\/units\?q=4B&amp;tab=mine&amp;page=2"/);
  assert.match(text(draw(list(ROWS), { q: "沒有" })), /找不到符合的結果/); assert.match(text(draw(list([PAID]), { tab: "mine" })), /此分頁目前沒有項目。/);
  const setup = { step: 4, checklistOn: false, hasUnits: false, inviteMode: "m4", inviteHref: "/m/units", unmappedEntryOk: true, customAuthority: false, v3: true } as const;
  const empty = resolveEmptyCta({ page: "UNIT", setup, can: () => true, pageAction: { ...EMPTY_ACTIONS.unit, href: "/m/properties" } });
  const none = html(<UnitsListV4 data={list([])} locale="zh-TW" params={{}} empty={empty} />);
  assert.match(text(none), /尚無單位\|建好單位就有專屬邀請，可以馬上邀請租客。\|建立單位/); assert.match(none, /href="\/m\/properties"/); assert.doesNotMatch(none, /\/m\/units\/new|type="search"/);
});

test("English has the same facts", () => {
  const page = text(draw(list(ROWS), {}, "en"));
  assert.match(page, /Rent for month 12: Overdue/); assert.doesNotMatch(page.replace(/示範大樓|[林李簡周高][\u4e00-\u9fff]{2}/g, ""), /[\u4e00-\u9fff]/);
});
