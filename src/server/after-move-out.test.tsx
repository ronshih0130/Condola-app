import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { renderToStaticMarkup as markup } from "react-dom/server";
import { roomCells, roomPanels, todoRows } from "../components/v4/property-rules";
import { leaseDay, Mgt175List, status, summary } from "../components/v3/m/lists/list";
import { leaseListTurn, roomListTurn } from "../components/v3/m/lists/rules";
import { leaseStatusLabels } from "../components/v3/m/leases/leases";
import { mgt180LineTwo } from "../components/v3/m/leases/mgt180-rules";
import { roomsUnder } from "../components/v4/property-rooms";
import { propertySummary, propertyUrgency, rowUrgencies } from "../components/v3/m/properties/overview-rules";
import { propertyStatusLabels } from "../components/v3/m/properties/list";
import { mgt172RoomPerson, mgt172RoomStatus } from "../components/v3/m/properties/room-row-rules";
import { RoomPerson } from "../components/v3/m/properties/room-person";
import { Mgt172RoomRows, type Mgt172Room, type Mgt172Rooms } from "../components/v3/m/properties/room-rows";
import { RoomLeaseLines } from "../components/v3/m/properties/next-tenant";
import { Mgt178RoomView } from "../components/v3/m/properties/room-page";
import { RoomV4 } from "../components/v4/room";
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
/** As the two readers build it (mgt172-room-rows.ts, mgt175-lists.ts): after the move-out the room has no lease of its own; what is still owed comes beside it. */
const row = (from: PropertyRoomFacts, extra: Partial<Mgt172Room> = {}): Mgt172Room => ({ id: from.id, label: from.label, place: `示範公寓 3F ${from.label}`,
  ...(tenantHasLeft(from) ? { leaseId: null, leaseStatus: null, tenantLeft: true as const } : { leaseId: from.leaseId ?? null, leaseStatus: from.leaseStatus, endDate: from.endDate ?? undefined }),
  personName: from.leaseStatus ? "示範租客" : undefined, ...extra });
const owed = { leaseId: "lease-A", amount: "1200000", currency: "TWD", late: "2026-12-05" };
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
  assert.deepEqual([state.status, state.occupied, state.leaseId], ["vacant", false, "lease-A"], "the page still finds the former tenant's lease");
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
  const list = [left, facts({ id: "B", label: "B", leaseId: "lease-B" }), facts({ id: "C", label: "C", leaseId: null, leaseStatus: null })];
  const data = { state: "ready", rows: list.map(from => ({ id: from.id, name: from.label, place: "示範公寓", turn: roomListTurn(row(from)), status: "room", roomKind: "room", room: row(from, from === left ? { owed } : {}) })),
    manage: true, money: true, month: "2026-12", phone: false, accountant: false, clickable: true, canConfirm: false } as unknown as Extract<ListData, { state: "ready" }>;
  assert.match(summary("units", data, "zh-TW"), /3.*1.*2/);
  const html = renderToStaticMarkup(<Mgt175List kind="units" data={data} locale="zh-TW" params={{}} />);
  const said = (word: string) => html.split(`>${word}</`).length - 1;
  assert.ok(said("出租中") > 0);
  assert.equal(said("待出租"), said("出租中") * 2);
  // MGT-231-AC4: 「建立租約」 as in every free room, no link to the former tenant's lease, and one to its bills while money is owed.
  assert.doesNotMatch(html, /href="\/m\/leases\/lease-A"/);
  assert.match(html, /href="\/m\/leases\/lease-B">租約</);
  assert.match(html, /href="\/m\/leases\/new\?roomId=A"[^>]*>建立租約</);
  assert.match(html, /href="\/m\/leases\/lease-A\?tab=ledger"[^>]*>已退租・待收 NT\$12,000</);
  // On the phone a month's place without data-tone is hidden (property.css): the amount has to stay.
  assert.match(html, /class="mgt172-month-status" role="cell" data-tone="owed"><a/);
  assert.ok(!html.includes("逾期未繳"));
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
    assert.ok(!roomPage(left, locale).includes("示範租客"), `${locale}: the row doesn't name who has left`);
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
  const rooms: Mgt172Rooms = { manage: true, money: true, month: "12", rows: states.map(state => row(state, { rent: { amount: "1200000", currency: "TWD", status: tenantHasLeft(state) ? null : "overdue" }, ...(tenantHasLeft(state) ? { owed } : {}) })) };
  for (const locale of locales) {
    const cells = roomCells(states, rooms, { locale, today: "2026-12-24" });
    assert.deepEqual(cells.map(cell => [cell.word === words[locale][0], cell.kind, cell.name]), [[true, "vacant", ""], [false, "overdue", "示範租客"]]);
  }
  const cells = roomCells(states, rooms, { locale: "zh-TW", today: "2026-12-24", hrefs: { A: "/m/units/room/A" } });
  const go = { tenant: "租客", rent: "月租", due: "到期", empty: "—", create: "建立租約", lease: "租約", room: "看房間", confirm: "去確認", record: "記錄", leases: "租約" };
  const todos = todoRows(rowUrgencies(rooms).filter(item => item.roomId === "A"), cells, rooms, go, "zh-TW");
  assert.deepEqual([todos[0].text, todos[0].detail, todos[0].action?.href], ["A 已退租・待收 NT$12,000", "示範租客", "/m/leases/lease-A?tab=ledger"]);
  const panels = JSON.stringify(roomPanels("示範公寓", states, cells, rooms, todos, go, "zh-TW").A);
  assert.deepEqual(cells.map(cell => [cell.kind, cell.owed]), [["vacant", "overdue"], ["overdue", undefined]]);
  // MGT-231-AC4, MGT-173-AC1: one number for 3.0's and 4.0's sentence, 4.0's filter and the rows it finds.
  const under = (rows: Mgt172Room[]) => { const now = { ...rooms, rows }, found = roomsUnder(roomCells(states, now, { locale: "zh-TW", today: "2026-12-24" }), "overdue").map(cell => cell.id);
    assert.equal(propertySummary(states, now).counts.find(item => item.status === "overdue")?.count ?? 0, found.length); assert.deepEqual(rowUrgencies(now).filter(item => item.kind === "overdue").map(item => item.roomId), found); return found; };
  const [former, other] = rooms.rows, rent = former.rent!;
  assert.deepEqual(under(rooms.rows), ["A", "B"]);
  assert.deepEqual(under([{ ...former, owed: { ...owed, late: undefined } }, other]), ["B"], "nothing is overdue yet: the amount, but not under 「逾期未繳」");
  assert.deepEqual(under([{ ...former, rent: { ...rent, status: "paid" } }, other]), ["A", "B"], "this month is paid, an older bill is overdue");
  assert.deepEqual(under([{ ...former, owed: { ...owed, reported: true } }, other]), ["B"], "the row says 「已回報・待確認」 then");
  assert.deepEqual(propertySummary(states, { ...rooms, rows: [{ ...former, owed: { ...owed, late: undefined }, rent: { ...rent, status: "paid" } }, other] }).counts, [{ status: "overdue", count: 1 }], "a room counts under the word its row shows, not under 「已繳」");
  assert.ok(panels.includes("此房間待出租。") && !panels.includes("逾期未繳"), panels);
  assert.equal(panels.split("/m/leases/lease-A").length, 2, "one way to the former tenant's lease");
  assert.ok(panels.includes('"label":"已退租・待收 NT$12,000","href":"/m/leases/lease-A?tab=ledger"') && panels.includes("/m/leases/new?roomId=A"), panels);
});

// MGT-202-AC5b, AC5c and Design's words of 2026-12-24.
test("a lease that hasn't started reads 「{date} 起租」 and a recorded move-out day 「{date} 搬離」, in place of the end date, in 3.0 and 4.0", () => {
  const starts = facts({ leaseStatus: "pending_signature", rentedToday: true }), days = { startsOn: ["2026/12/28 起租", "Starts 2026/12/28"], leavesOn: ["2026/12/28 搬離", "Leaves 2026/12/28"] } as const;
  for (const [key, said] of Object.entries(days)) for (const [n, locale] of locales.entries()) {
    const from = key === "startsOn" ? starts : facts(), shown = row(from, { [key]: "2026-12-28" });
    assert.equal(mgt172RoomPerson(shown, locale), `示範租客${locale === "zh-TW" ? "・" : " · "}${said[n]}`);
    const states = [propertyRoomState(from)], rooms: Mgt172Rooms = { manage: true, money: false, rows: [shown] }, [cell] = roomCells(states, rooms, { locale, today: "2026-12-24", hrefs: { A: "/m/units/room/A" } });
    assert.deepEqual([cell.day, cell.end], [said[n], ""]);
    const panel = roomPanels("示範公寓", states, [cell], rooms, [], { tenant: "租客", rent: "月租", due: "到期", empty: "—", create: "建立租約", lease: "查看租約", room: "看房間", leases: "租約" }, locale).A;
    assert.deepEqual(panel.facts, [["租客", "示範租客"], ["租約", said[n]]]);
  }
});

test("the room's page: one 「月租」, the list price, while the former lease is still active and after the nightly job, also while money is owed", () => {
  const space = { kind: "room", id: "A", propertyId: "p", propertyName: "示範公寓", currency: "TWD", unitId: "u", unitLabel: "3F", label: "A", floor: "3", roomType: "suite", area: null, rentMinor: "1300000", electricity: null, notes: null, rate: null, rateReason: null, country: "TW" };
  const former = { status: "active", startDate: "2026-01-01", endDate: "2027-10-01", tenant: "示範租客" }, rent = { amount: "1300000", currency: "TWD", status: null };
  for (const lease of [former, null]) for (const extra of [{}, { owed }]) for (const View of [Mgt178RoomView, RoomV4]) {
    const model = { space, rows: { manage: true, money: true, month: "12", rows: [row(left, { rent, ...extra })] }, tenantLeft: true, lease, former: { leaseId: "lease-A", day: "2026-12-20", tenant: "示範租客", owed: "owed" in extra ? owed.amount : null }, units: 1, today: "2026-12-24", money: true, editable: false };
    const html = renderToStaticMarkup(<View locale="zh-TW" canAudit={false} model={model as unknown as React.ComponentProps<typeof RoomV4>["model"]} />), what = `${View.name}, ${lease ? "before" : "after"} the job, ${"owed" in extra ? "owes" : "paid"}`;
    assert.ok(html.includes("NT$13,000"), what); assert.equal(html.split("NT$12,000").length - 1, "owed" in extra ? 1 : 0, `${what}: the other amount is only what is owed`);
    if (View === RoomV4) assert.deepEqual([html.split(">月租<").length - 1, html.split("NT$13,000").length - 1], [1, 1], what);
  }
});

test("a reported payment comes before what is still owed, in every place from the same value and with the same link to the former lease's bills, without a month", () => {
  const bills = "/m/leases/lease-A?tab=ledger", link = (html: string) => [...html.matchAll(/href="\/m\/leases\/lease-A\?tab=ledger"[^>]*>([^<]*)</g)].map(found => found[1]), state = [propertyRoomState(left)];
  const go = { tenant: "租客", rent: "月租", due: "到期", empty: "—", create: "建立租約", lease: "租約", room: "看房間", confirm: "去確認", record: "記錄", leases: "租約" };
  for (const reported of [true, false]) for (const manage of [true, false]) {
    const said = reported ? "已回報・待確認" : "已退租・待收 NT$12,000", room = row(left, { owed: { ...owed, ...(reported ? { reported: true as const } : {}) }, rent: { amount: "1300000", currency: "TWD", status: null } });
    const rooms: Mgt172Rooms = { manage, money: true, month: "12", rows: [room] }, what = `${said}, ${manage ? "管理員" : "會計"}`;
    const data = { state: "ready", rows: [{ id: "A", name: "A", place: "示範公寓", turn: "mine", status: "room", roomKind: "room", room }], manage, money: true, month: "2026-12", phone: false, accountant: !manage, clickable: true, canConfirm: false } as unknown as Extract<ListData, { state: "ready" }>;
    for (const html of [renderToStaticMarkup(<Mgt172RoomRows data={rooms} locale="zh-TW" />), renderToStaticMarkup(<Mgt175List kind="units" data={data} locale="zh-TW" params={{}} />)]) {
      assert.deepEqual([...new Set(link(html))], [said], what); assert.equal(html.includes("已退租"), !reported, what);
      assert.ok(!html.includes("逾期未繳") && html.includes(`data-tone="${reported ? "warn" : "owed"}"`), what); }
    // 會計 may not open a room's page (props.edit), so the 4.0 page gives them no way there and no panel (property.tsx). They have the things to do.
    const cells = roomCells(state, rooms, { locale: "zh-TW", today: "2026-12-24", hrefs: manage ? { A: "/m/units/room/A" } : undefined }), todos = todoRows(rowUrgencies(rooms), cells, rooms, go, "zh-TW"), word = reported ? "reported" : "overdue";
    assert.deepEqual([propertySummary(state, rooms).counts, roomsUnder(cells, "reported").length, roomsUnder(cells, "overdue").length], [[{ status: word, count: 1 }], Number(reported), Number(!reported)], what);
    assert.deepEqual(todos.map(item => [item.text, item.detail, item.action?.label, item.action?.href]), [[`A ${said}`, "示範租客", reported ? "去確認" : "租約", bills]], what);
    const panels = roomPanels("示範公寓", state, cells, rooms, todos, go, "zh-TW");
    if (!manage) { assert.deepEqual(panels, {}, what); continue; }
    assert.deepEqual([panels.A.links[0], panels.A.main], [{ label: said, href: bills }, reported ? { label: "去確認", href: bills } : undefined], what);
    assert.ok(!JSON.stringify(panels.A).includes("12 月"), `${what}: the bill can be of any month`);
    // The room's page: the words only where their link is, and the amount never beside a reported payment.
    const space = { kind: "room", id: "A", propertyId: "p", propertyName: "示範公寓", currency: "TWD", unitId: "u", unitLabel: "3F", label: "A", floor: "3", roomType: "suite", area: null, rentMinor: "1300000", electricity: null, notes: null, rate: null, rateReason: null, country: "TW" };
    for (const View of [Mgt178RoomView, RoomV4]) for (const line of ["former", "earlier"]) {
      const debt = { leaseId: "lease-A", owed: owed.amount, ...(reported ? { reported: true } : {}) }, model = { space, rows: rooms, tenantLeft: true, lease: null, units: 1, today: "2026-12-24", money: true, editable: false,
        ...(line === "former" ? { former: { ...debt, day: "2026-12-20", tenant: "示範租客" } } : { earlier: debt }), ...(reported ? { urgency: propertyUrgency(state, rooms, [], 0) } : {}) };
      const html = renderToStaticMarkup(<View locale="zh-TW" canAudit={false} model={model as unknown as React.ComponentProps<typeof RoomV4>["model"]} />), page = `${View.name}, ${line}, ${what}`, text = html.replace(/<[^>]+>/g, "");
      assert.equal(html.split(`href="${bills}"`).length - 1, reported ? 2 : 1, page); assert.equal(html.split(said).length - 1, reported ? 2 : 1, page); assert.ok(link(html).includes(said), page);
      assert.deepEqual([text.includes("A 已回報・待確認"), html.includes("已退租・待收")], [reported, !reported], page);
      assert.doesNotMatch(html, /data-testid="mgt172-room-rent-status"[^>]*>已回報/, page);
    }
  }
});

test("a room whose tenant has left names who is invited or has joined, with 「建立租約」 filled in, and still counts as free", () => {
  for (const [state, zh, en] of [["pending", "已邀請・尚未加入", "Invited · not yet joined"], ["joined", "已加入・尚未建立租約", "Joined · lease not yet created"]] as const) {
    const invite = { state, contactId: "next", name: "下一位" } as Mgt172Room["invite"], shown = row(left, { invite });
    assert.deepEqual(locales.map(locale => mgt172RoomStatus(shown, locale).status), [zh, en]);
    assert.equal(mgt172RoomPerson(shown, "zh-TW"), "下一位");
    // One person in the row, with the way to their own page if they have one; never the tenant who has left.
    const person = (extra: Partial<Mgt172Room>) => renderToStaticMarkup(<RoomPerson row={{ ...shown, ...extra }} locale="zh-TW" />);
    assert.match(person({ tenantHref: "/m/tenants/next", owed }), /^<a [^>]*href="\/m\/tenants\/next"[^>]*>下一位<\/a>$/);
    assert.deepEqual([person({}), person({ invite: undefined, owed })], ["下一位", "—"]);
    const states = [propertyRoomState(left)], rooms: Mgt172Rooms = { manage: true, money: false, rows: [shown] }, [cell] = roomCells(states, rooms, { locale: "zh-TW", today: "2026-12-24" });
    assert.deepEqual([cell.kind, cell.name, cell.word], ["vacant", "下一位", zh]);
    assert.equal(propertySummary(states, rooms).occupied, 0);
    // The same for a room that was never let: free until somebody has a lease for it.
    const never = facts({ leaseId: null, leaseStatus: null }), [same] = roomCells([propertyRoomState(never)], { ...rooms, rows: [row(never, { invite })] }, { locale: "zh-TW", today: "2026-12-24" });
    assert.deepEqual([same.kind, same.name, same.word], [cell.kind, cell.name, cell.word]);
  }
});

test("once the nightly job has ended the former lease, the room has no lease any more and 4.0 says the same", () => {
  const ended = facts({ leaseId: null, leaseStatus: null, endDate: null, rentedToday: false }), extra = { owed, personName: "示範租客", rent: { amount: "1200000", currency: "TWD", status: null } };
  const cell = (from: PropertyRoomFacts) => roomCells([propertyRoomState(from)], { manage: true, money: true, month: "12", rows: [row(left, extra)] }, { locale: "zh-TW", today: "2026-12-24" })[0];
  assert.deepEqual(cell(ended), cell(left)); assert.deepEqual([cell(ended).owed, cell(ended).name], ["overdue", ""]);
});

test("租約: 「已結束」 from the day after the move-out in place of 「進行中」 and 「即將到期」, 「{date} 已搬出」 in place of the end date", () => {
  const base = { status: "active", reported: false, overdue: false, renewal: false, gap: false, ended: true };
  assert.deepEqual([base, { ...base, renewal: true }, { ...base, gap: true }, { ...base, overdue: true }, { ...base, reported: true }, { ...base, ended: false, renewal: true }].map(leaseListTurn),
    [{ turn: "rest", status: "ended" }, { turn: "rest", status: "ended" }, { turn: "rest", status: "ended" }, { turn: "waiting", status: "ended" }, { turn: "mine", status: "reported" }, { turn: "mine", status: "renewal" }]);
  assert.deepEqual(locales.map(locale => status({ id: "l", name: "示範租客", turn: "rest", status: "ended" }, locale).status), ["已結束", "Ended"]);
  assert.deepEqual(locales.map(locale => leaseStatusLabels({ status: "active", endingSoon: true, ended: true }, locale)), [["已結束"], ["Ended"]]);
  assert.deepEqual(locales.map(locale => leaseDay({ endDate: "2027-10-01", movedOutOn: "2026-12-20" }, locale, "到期 ")), ["2026/12/20 已搬出", "Moved out 2026/12/20"]);
  assert.equal(leaseDay({ endDate: "2027-10-01" }, "zh-TW", "到期 "), "到期 2027/10/1");
  // The lease's page: no renewal is asked for once the tenant has left.
  const page = (movedOutOn: string | null) => mgt180LineTwo({ leaseId: "l", role: "admin", room: "A", bills: [], failedInvites: [], renewal: { date: "2027-01-10" },
    lease: { status: "active", startDate: "2026-01-01", propertyToday: "2026-12-24", terminatedOn: null, movedOutOn } })?.kind;
  assert.deepEqual([page(null), page("2026-12-24"), page("2026-12-23")], ["renewal", "renewal", undefined]);
});

test("the room's page: 「下一份租約」 and 「前一位租客」, each with the way to that lease; what is owed only for those who may see bills", () => {
  const nextLease = { leaseId: "lease-N", day: "2026-12-28", tenant: "接手租客" }, former = { leaseId: "lease-F", day: "2026-12-20", tenant: "前任租客", owed: "1200000" };
  const draw = (locale: Locale, money: boolean, extra: object) => renderToStaticMarkup(<RoomLeaseLines currency="TWD" money={money} locale={locale} {...extra} />);
  const zh = draw("zh-TW", true, { next: nextLease, former }), en = draw("en", true, { next: nextLease, former });
  for (const said of ["下一份租約：接手租客・2026/12/28 起租", 'href="/m/leases/lease-N">查看下一份租約<', "前一位租客：前任租客・2026/12/20 已搬出", 'href="/m/leases/lease-F">查看租約<', ">已退租・待收 NT$12,000<"]) assert.ok(zh.includes(said), said);
  for (const said of ["Next lease: 接手租客 · starts 2026/12/28", "Previous tenant: 前任租客 · moved out 2026/12/20", ">View lease<", ">View next lease<"]) assert.ok(en.includes(said), said);
  assert.doesNotMatch(draw("zh-TW", false, { former }), /NT\$|已退租|tab=ledger/);
  assert.equal(draw("zh-TW", true, {}), "");
  // The last former tenant owes nothing and one before them does: that one's bills, once and without a name.
  const both = { former: { ...former, owed: null }, earlier: { leaseId: "lease-E", owed: "500000" } }, two = draw("zh-TW", true, both);
  assert.ok(two.includes('href="/m/leases/lease-F">查看租約<') && two.includes('href="/m/leases/lease-E?tab=ledger"') && two.includes(">已退租・待收 NT$5,000<") && two.split("已退租").length === 2, two);
  assert.doesNotMatch(draw("zh-TW", false, both), /NT\$|已退租|tab=ledger/);
  assert.ok(draw("zh-TW", true, { next: { ...nextLease, tenant: null } }).includes("下一份租約：2026/12/28 起租"), "a draft without a tenant");
});
