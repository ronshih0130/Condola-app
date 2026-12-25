import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { renderToStaticMarkup as markup } from "react-dom/server";
import { roomCells, roomPanels, todoRows } from "../components/v4/property-rules";
import { Mgt175List, status, summary } from "../components/v3/m/lists/list";
import { propertyStatusLabels } from "../components/v3/m/properties/list";
import { mgt172RoomPerson, mgt172RoomStatus } from "../components/v3/m/properties/room-row-rules";
import type { Mgt172Room, Mgt172Rooms } from "../components/v3/m/properties/room-rows";
import { Mgt178RoomView } from "../components/v3/m/properties/room-page";
import type { Locale } from "../i18n";
import { propertyRoomState, tenantHasLeft, type PropertyRoomFacts } from "./b3-property-rules";
import type { ListData } from "./mgt175-lists";

// MGT-231: from the day after the recorded move-out a room without another lease reads 「待出租」. The day itself and which
// lease a room shows are decided in SQL (property-occupancy.ts); b3-property.integration.test.ts has those cases.
(globalThis as { React?: typeof React }).React = React;
const router = { back() {}, forward() {}, refresh() {}, push() {}, replace() {}, prefetch() {} } as unknown as React.ContextType<typeof AppRouterContext>;
const renderToStaticMarkup = (node: React.ReactNode) => markup(<AppRouterContext.Provider value={router}>{node}</AppRouterContext.Provider>).replaceAll("<!-- -->", "");
const facts = (extra: Partial<PropertyRoomFacts> = {}): PropertyRoomFacts => ({ id: "A", unitId: "u", kind: "room", label: "A", unitLabel: "3F", floor: "3", roomType: "suite",
  addressReady: true, ownerReady: true, moneyReady: true, tenantReady: true, leaseId: "lease-A", leaseStatus: "active", endDate: "2027-10-01", rentedToday: true, ...extra });
const left = facts({ rentedToday: false });
const row = (from: PropertyRoomFacts, extra: Partial<Mgt172Room> = {}): Mgt172Room => ({ id: from.id, label: from.label, place: `示範公寓 3F ${from.label}`, leaseId: from.leaseId ?? null,
  leaseStatus: from.leaseStatus, ...(tenantHasLeft(from) ? { tenantLeft: true as const } : {}), endDate: from.endDate ?? undefined, personName: from.leaseStatus ? "示範租客" : undefined, ...extra });
const words = { "zh-TW": ["待出租", "出租中", "此房間待出租。", "此單位待出租。"], en: ["Available", "Occupied", "This room is available.", "This unit is available."] } as const;
const locales = Object.keys(words) as Locale[];

test("only an active lease whose tenant has left, with no other lease, makes the room free", () => {
  assert.deepEqual([left, facts(), facts({ rentedToday: undefined })].map(tenantHasLeft), [true, false, false]);
  // The next lease is the one the room shows. A draft lets nobody live there yet, so rentedToday is false and the word is still the draft's.
  for (const leaseStatus of ["draft", "pending_signature", "active"] as const) {
    const next = facts({ leaseStatus, rentedToday: leaseStatus !== "draft" });
    assert.deepEqual([tenantHasLeft(next), propertyRoomState(next).status], [false, leaseStatus]);
  }
  const state = propertyRoomState(left);
  assert.deepEqual([state.status, state.occupied, state.leaseId], ["vacant", false, "lease-A"], "the former tenant's lease stays linked");
});

test("the room's row says so in both languages, without the former tenant's name and end date", () => {
  for (const locale of locales) {
    const [free, let_] = words[locale];
    assert.deepEqual(mgt172RoomStatus(row(left), locale), { status: free, canonical: "待出租" });
    assert.equal(mgt172RoomStatus(row(facts()), locale).status, let_);
    assert.equal(mgt172RoomStatus(row(facts({ leaseId: null, leaseStatus: null })), locale).status, free, "the same word as a room never let");
    assert.equal(mgt172RoomPerson(row(left), locale), "—");
    assert.match(String(mgt172RoomPerson(row(facts()), locale)), /示範租客/);
  }
  assert.deepEqual((["draft", "pending_signature"] as const).map(leaseStatus => mgt172RoomStatus(row(facts({ leaseStatus, rentedToday: false })), "zh-TW").status), ["租約草稿", "待簽署"]);
});

test("物件: 「待出租」 when nothing is let there", () => {
  for (const locale of locales) {
    const [free, let_] = words[locale];
    assert.deepEqual(propertyStatusLabels({ occupied: 0, endingSoon: false }, locale), [free]);
    assert.deepEqual(propertyStatusLabels({ occupied: 1, endingSoon: false }, locale), [let_]);
    assert.equal(status({ id: "p", name: "示範公寓", turn: "mine", status: "vacant" }, locale).status, free);
  }
});

test("單位與房間: the word and the sentence above it count the same rooms", () => {
  const list = [left, facts({ id: "B", label: "B" }), facts({ id: "C", label: "C", leaseId: null, leaseStatus: null })];
  const data = { state: "ready", rows: list.map(from => ({ id: from.id, name: from.label, place: "示範公寓", turn: "rest", status: "room", roomKind: "room", room: row(from) })),
    manage: true, money: false, phone: false, accountant: false, clickable: true, canConfirm: false } as unknown as Extract<ListData, { state: "ready" }>;
  assert.match(summary("units", data, "zh-TW"), /3.*1.*2/);
  const html = renderToStaticMarkup(<Mgt175List kind="units" data={data} locale="zh-TW" params={{}} />);
  const said = (word: string) => html.split(`>${word}</`).length - 1;
  assert.ok(said("出租中") > 0);
  assert.equal(said("待出租"), said("出租中") * 2);
  assert.match(html, /href="\/m\/leases\/lease-A"/);
});

const roomPage = (from: PropertyRoomFacts, locale: Locale, kind: "room" | "whole_unit" = "room", invites = true) => renderToStaticMarkup(<Mgt178RoomView locale={locale} canAudit={false} model={{
  space: { kind, id: "A", propertyId: "p", propertyName: "示範公寓", currency: "TWD", unitId: "u", unitLabel: "3F", label: "A", floor: "3", roomType: "suite", area: null, rentMinor: null,
    electricity: null, notes: null, rate: null, rateReason: null, country: "TW" },
  rows: invites ? { manage: true, money: false, rows: [row(from)] } : undefined, ...(tenantHasLeft(from) ? { tenantLeft: true } : {}), lease: { status: "active", startDate: "2026-01-01", endDate: "2027-10-01", tenant: "示範租客" },
  today: "2026-12-24", money: false, editable: false } as unknown as React.ComponentProps<typeof Mgt178RoomView>["model"]} />);
test("the room's page: 「此房間待出租。」 and 「此單位待出租。」, and until then who lives there", () => {
  for (const locale of locales) {
    assert.ok(roomPage(left, locale).includes(words[locale][2]), locale);
    assert.ok(roomPage(left, locale, "whole_unit").includes(words[locale][3]), locale);
    // Room invitations off: the page has no row, and still knows.
    const bare = roomPage(left, locale, "room", false);
    assert.ok(bare.includes(words[locale][2]) && !bare.includes("示範租客"), locale);
    assert.ok(roomPage(facts(), locale, "room", false).includes("示範租客"), locale);
    assert.ok(!roomPage(facts(), locale).includes(words[locale][2]), locale);
    assert.ok(roomPage(facts(), locale).includes("示範租客"), locale);
  }
});

test("4.0: the cell, the filter and the panel say it; what is still owed stays, with the name of who owes it", () => {
  const states = [left, facts({ id: "B", label: "B" })].map(propertyRoomState);
  const rooms: Mgt172Rooms = { manage: true, money: true, month: "12", rows: states.map(state => row(state, { rent: { amount: "1200000", currency: "TWD", status: "overdue" } })) };
  for (const locale of locales) {
    const cells = roomCells(states, rooms, { locale, today: "2026-12-24" });
    assert.deepEqual(cells.map(cell => [cell.word === words[locale][0], cell.kind, cell.name]), [[true, "vacant", ""], [false, "overdue", "示範租客"]]);
  }
  const cells = roomCells(states, rooms, { locale: "zh-TW", today: "2026-12-24", hrefs: { A: "/m/units/room/A" } });
  const go = { tenant: "租客", rent: "月租", due: "到期", empty: "—", create: "建立租約", lease: "租約", room: "看房間", confirm: "去確認", record: "記錄" };
  const todos = todoRows([{ kind: "overdue", roomId: "A", href: "/m/leases/lease-A" }], cells, rooms, go, "zh-TW");
  assert.match(todos[0].detail, /^示範租客，NT\$12,000/);
  const panels = JSON.stringify(roomPanels("示範公寓", states, cells, rooms, todos, go, "zh-TW").A);
  assert.deepEqual(cells.map(cell => cell.owed), ["overdue", undefined], "the filter 「逾期未繳」 finds as many rooms as the summary counts");
  assert.ok(panels.includes("此房間待出租。") && panels.includes("逾期未繳"), panels);
  assert.ok(panels.includes("/m/leases/lease-A"), "the way to the former tenant's lease stays");
});
