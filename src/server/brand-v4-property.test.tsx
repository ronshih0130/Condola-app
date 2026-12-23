import assert from "node:assert/strict";
import test from "node:test";
import React, { type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PropertyLoadingV4, PropertyV4, propertyFitsV4 } from "../components/v4/property";
import { floorLabel, floorPlan, readFloor, roomCells } from "../components/v4/property-rules";
import type { LegacyPropertyControls } from "../components/v3/m/properties/legacy-controls";
import type { Mgt172Rooms } from "../components/v3/m/properties/room-rows";
import { propertyRoomState, propertyTotals, type PropertyRoomFacts } from "./b3-property-rules";

(globalThis as { React?: typeof React }).React = React;
type Props = ComponentProps<typeof PropertyV4>;
type Word = NonNullable<Mgt172Rooms["rows"][number]["rent"]>["status"];
const now = new Date("2026-12-22T04:00:00Z");
const room = (id: string, extra: Partial<PropertyRoomFacts> = {}) => propertyRoomState({ id, unitId: `u${extra.floor ?? "3"}`, kind: "room", label: id, unitLabel: "3F", floor: "3", roomType: "suite",
  addressReady: true, ownerReady: true, moneyReady: true, tenantReady: true, leaseStatus: "active", endDate: "2027-10-01", ...extra });
type Room = ReturnType<typeof room>;
const projection = (rows: Room[], words: Record<string, Word> = {}, extra: Partial<Mgt172Rooms> = {}): Mgt172Rooms => ({ manage: true, money: true, month: "12", rows: rows.map(row => ({
  id: row.id, label: row.label, place: row.label, leaseId: row.leaseStatus ? `lease-${row.id}` : null, leaseStatus: row.leaseStatus, endDate: row.endDate ?? undefined,
  personName: row.leaseStatus ? `租客${row.id}` : undefined, rent: { amount: "1200000", currency: "TWD", status: words[row.id] ?? null } })), ...extra });
const session: LegacyPropertyControls["session"] = { userId: "user", sessionId: "session", email: "", name: "", kind: "staff", role: "admin", orgId: "org", liveOrgId: "org", environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
const detail: LegacyPropertyControls["detail"] = {
  property: { id: "p", name: "示範公寓", address_display: "示範路 1 號", currency: "TWD", rental_mode: "by_room", archiveState: "active" },
  owner: { id: "association", contact_id: "owner", name: "示範屋主", phone_visible: true }, rooms: [], wholes: [], byRoomUnits: [], meterSerial: "M001",
  repairs: [{ id: "ticket", number: "12", title: "Repair", status: "completed", place: "A", vendor_name: null, scheduled_on: null, completed_on: null, final_cost: null, currency: null }] };
const props = (rows: Room[], roomRows = projection(rows), extra: Partial<Props> = {}, role: LegacyPropertyControls["session"]["role"] = "admin"): Props => ({
  locale: "zh-TW", id: "p", now, roomRows, data: { state: "ready", id: "p", name: "示範公寓", archived: false, canInvite: true, rows, ...propertyTotals(rows), ownerContactId: "owner", ownerName: "示範屋主" },
  legacy: { session: { ...session, role }, detail, actionSetMeter: async () => {}, actionPhoneVisibility: async () => {}, archiveEntry: <button>封存</button> },
  settingsLinks: [{ href: "/m/properties/p/financial", label: "金流設定" }], auditHistory: <div data-testid="audit-history" />, ...extra });
const html = (value: Props) => renderToStaticMarkup(<PropertyV4 {...value} />).replaceAll("<!-- -->", "");
const count = (out: string, id: string) => out.split(`data-testid="${id}"`).length - 1;

test("a floor is read only when it is plainly a floor", () => {
  for (const [text, n] of [["3F", 3], ["3", 3], [" 12 樓 ", 12], ["３Ｆ", 3], ["b1", -1], ["地下2樓", -2], ["03", 3]] as const) assert.equal(readFloor(text), n, text);
  for (const text of [null, undefined, "", "0", "頂樓", "3F-1", "3-4F", "A3"]) assert.equal(readFloor(text), null, String(text));
  assert.deepEqual([floorLabel(3), floorLabel(-1)], ["3F", "B1"]);
});

test("MGT-198-AC2: the electricity section handed to the page shows, once", () => {
  const rows = [room("301")];
  assert.equal(count(html(props(rows, projection(rows), { electricity: <section data-testid="property-electricity" /> })), "property-electricity"), 1);
  assert.equal(count(html(props(rows)), "property-electricity"), 0);
});

test("the building has the top floor first; one unknown floor means the list", () => {
  const rows = [room("B1", { floor: "B1" }), room("201", { floor: "2" }), room("202", { floor: "2F" }), room("301")];
  const cells = roomCells(rows, projection(rows), { locale: "zh-TW", today: "2026-12-22" });
  assert.deepEqual(floorPlan(cells)?.map(floor => [floor.label, floor.ids]), [["3F", ["301"]], ["2F", ["201", "202"]], ["B1", ["B1"]]]);
  const out = html(props(rows));
  assert.equal(count(out, "b4-room"), 4);
  assert.match(out, /aria-pressed="true">樓層<\/button><button[^>]*aria-pressed="false">列表</);
  const list = html(props([...rows, room("X", { floor: "頂樓" })]));
  assert.equal(count(list, "b4-room"), 0);
  assert.equal(count(list, "b4-room-row"), 5);
  assert.doesNotMatch(list, /b4-seg/);
});

test("each room says what 3.0 says, with its colour", () => {
  const rows = [room("A"), room("B"), room("C"), room("D"), room("E", { leaseStatus: null, endDate: undefined })];
  const out = html(props(rows, projection(rows, { A: "overdue", B: "reported", C: "paid", D: "future" })));
  assert.match(out, /class="b4-c late"[^>]*>.*?租客A.*?b4-st danger">逾期未繳/);
  assert.match(out, /class="b4-c wait"[^>]*>.*?租客B.*?b4-st warn">/);
  assert.match(out, /b4-c vacant/);
  assert.match(out, /待出租/);
  assert.match(out, /出租 4／5 間。/);
  assert.match(out, /href="\/m\/units\/room\/A"/);
});

test("more than 12 rooms: filters with counts, none for zero; more than 4 on a floor: small cells", () => {
  const rows = Array.from({ length: 13 }, (_, i) => room(String(301 + i), i === 0 ? { endDate: "2027-01-20" } : i === 1 ? { leaseStatus: null, endDate: undefined } : {}));
  const out = html(props(rows, projection(rows, { 303: "overdue" })));
  assert.match(out, /b4-many/);
  assert.match(out, /全部 <span class="num">13</);
  assert.match(out, /逾期未繳 <span class="num">1</);
  assert.match(out, /即將到期 <span class="num">1</);
  assert.match(out, /待出租 <span class="num">1</);
  assert.equal(out.split("aria-pressed").length - 1, 2 + 4, "no 待確認 filter at zero");
  assert.doesNotMatch(html(props(rows.slice(0, 12))), /b4-flt/);
});

test("two units with the same room name stay apart", () => {
  const rows = [room("a", { label: "A", unitId: "u1", unitLabel: "1號" }), room("b", { label: "A", unitId: "u2", unitLabel: "2號" })];
  const cells = roomCells(rows, projection(rows), { locale: "zh-TW", today: "2026-12-22" });
  assert.deepEqual(cells.map(cell => cell.no), ["1號 A", "2號 A"]);
});

test("the menu holds only what this person could already do", () => {
  const admin = html(props([room("A")]));
  for (const text of ["管理物件", "/m/properties/p/edit", "金流設定", "/m/tickets?property=p", "#property-history", "封存", "audit-history"]) assert.ok(admin.includes(text), text);
  const manager = html(props([room("A")], undefined, {}, "manager"));
  assert.doesNotMatch(manager, /audit-history|#property-history/);
  const accountant = html(props([room("A")], undefined, {}, "accountant"));
  assert.doesNotMatch(accountant, /\/edit"|封存|audit-history|href="\/m\/units|href="\/m\/owners/);
  assert.match(accountant, /租客A/);
  assert.doesNotMatch(admin, /b4-btn pri/, "no solid button on this page");
});

test("no money for a role without it", () => {
  const rows = [room("A")], hidden = projection(rows, {}, { money: false });
  hidden.rows.forEach(row => { delete row.rent; });
  assert.doesNotMatch(html(props(rows, hidden)), /12,000|月租金/);
});

test("missing data, no rooms, created notice", () => {
  const gaps = html(props([room("A", { roomType: null })], undefined, { payeeMissing: true }));
  assert.match(gaps, /待補資料 <span class="num">2</);
  assert.match(gaps, /href="\/m\/properties\/p\/financial"/);
  const none = html(props([]));
  assert.equal(count(none, "empty-UNIT"), 1);
  assert.equal(count(none, "b4-room"), 0);
  assert.equal(count(html(props([room("A")], undefined, { query: { created: "1" } })), "property-created"), 1);
});

test("no permission, read failure, loading; archived and plain companies keep the 3.0 page", () => {
  const ready = props([room("A")]);
  assert.doesNotMatch(html({ ...ready, data: { state: "forbidden" } }), /<a|<button/);
  assert.match(html({ ...ready, data: { state: "unavailable" } }), /role="alert".*href="\/m\/properties\/p"/);
  assert.match(renderToStaticMarkup(<PropertyLoadingV4 locale="zh-TW" />), /aria-busy="true"/);
  assert.equal(propertyFitsV4(ready), true);
  assert.equal(propertyFitsV4({ ...ready, data: { ...ready.data, archived: true } as Props["data"] }), false);
  assert.equal(propertyFitsV4({ ...ready, roomRows: undefined }), false);
  const leasesOnly = { ...ready, legacy: { ...ready.legacy!, session: { ...session, role: "manager" as const, customRole: { id: "r", name: "r", keys: ["props.view", "leases.edit"] } } } } as unknown as Props;
  assert.equal(propertyFitsV4(leasesOnly), false, "may edit leases but not open the room page: keeps the 3.0 links");
  assert.equal(propertyFitsV4({ ...ready, data: { state: "forbidden" } }), true);
});
