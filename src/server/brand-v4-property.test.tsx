import assert from "node:assert/strict";
import test from "node:test";
import React, { type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PropertyLoadingV4, PropertyV4, propertyFitsV4 } from "../components/v4/property";
import { readPropertyTodos } from "../components/v4/property-todo";
import { floorLabel, floorPlan, readFloor, roomCells, roomPanels } from "../components/v4/property-rules";
import type { LegacyPropertyControls } from "../components/v3/m/properties/legacy-controls";
import type { Mgt172Rooms } from "../components/v3/m/properties/room-rows";
import type { PropertyReady } from "./b3-property";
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

test("MGT-157-AC9: a room whose bill the deposit settled says so, without the look of a paid or late one", () => {
  const rows = [room("301"), room("302")], cells = roomCells(rows, projection(rows, { 301: "settled", 302: "paid" }), { locale: "zh-TW", today: "2026-12-22" });
  assert.deepEqual(cells.map(cell => [cell.word, cell.tone, cell.kind]), [["已用押金扣抵", "mute", ""], ["已繳", "ok", ""]]);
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
  assert.doesNotMatch(admin, /b4-btn pri/, "nothing waiting, no solid button");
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

type Deps = NonNullable<Parameters<typeof readPropertyTodos>[4]>;
function todoDeps(failed: { leaseId: string; failedAt: string }[] = [], open: string[] = [], lane = "v3") {
  const calls: string[] = [];
  const deps = {
    readInviteFailureTurns: async (_: unknown, property: string) => { calls.push(`failures ${property}`); return { state: "ready", rows: failed.map(item => ({ ...item, invitationId: `i-${item.leaseId}`, name: "", kind: "invite_send_failed" })) }; },
    renewalLane: async () => lane,
    readRenewals: async (_: unknown, ids: string[]) => { calls.push(`renewals ${ids.join(",")}`); return ids.map(leaseId => ({ leaseId, status: "ready", mutable: true, intentRevision: open.includes(leaseId) ? 0 : 1, noticeRevision: 0, owners: [] })); },
  } as unknown as Deps;
  return { calls, deps };
}
const lease = (id: string, extra: Partial<PropertyRoomFacts> = {}) => room(id, { leaseId: `lease-${id}`, renewalStatus: "none", ...extra });
const todos = (rows: Room[], rooms: Mgt172Rooms, found: Parameters<typeof readPropertyTodos>[3], deps: Deps) =>
  readPropertyTodos(session, props(rows).data as PropertyReady, rooms, found, deps, now);
const names = (items: { kind: string; roomId: string }[]) => items.map(item => `${item.kind} ${item.roomId}`).sort();

test("todo: nothing waiting reads nothing; one expiring lease the 3.0 page already read is not read again", async () => {
  const quiet = todoDeps(), rows = [lease("A"), lease("B", { endDate: "2027-01-20" })];
  assert.deepEqual(await todos(rows, projection(rows), [], quiet.deps), []);
  assert.deepEqual(names(await todos(rows, projection(rows), [{ kind: "renewal", roomId: "B", date: "2027-01-20", href: "/x" }], quiet.deps)), ["renewal B"]);
  assert.deepEqual(quiet.calls, []);
});

test("todo: with rent waiting, one read for failed invitations and one for all expiring leases", async () => {
  const rows = [lease("A"), lease("B", { endDate: "2027-01-20" }), lease("C", { endDate: "2027-02-01" }), lease("D", { endDate: "2027-01-31" }), lease("E", { leaseStatus: "pending_signature" })];
  const rooms = projection(rows, { A: "overdue", B: "reported" });
  const { calls, deps } = todoDeps([{ leaseId: "lease-E", failedAt: "2026-12-20T00:00:00Z" }, { leaseId: "lease-elsewhere", failedAt: "2026-12-19T00:00:00Z" }], ["lease-B", "lease-D"]);
  assert.deepEqual(names(await todos(rows, rooms, [], deps)), ["inviteFailed E", "overdue A", "renewal B", "renewal D", "reported B"]);
  assert.deepEqual(calls.sort(), ["failures p", "renewals lease-B,lease-D,lease-C"]);
  const off = todoDeps([], ["lease-B"], "off");
  assert.deepEqual(names(await todos(rows, rooms, [], off.deps)), ["overdue A", "reported B"]);
  assert.deepEqual(off.calls, ["failures p"], "renewals off: not read");
  const staff = todoDeps([{ leaseId: "lease-E", failedAt: "2026-12-20T00:00:00Z" }]);
  await todos(rows, { ...rooms, manage: false }, [], staff.deps);
  assert.ok(!staff.calls.includes("failures p"), "failed invitations only for those who manage leases");
});

test("todo: a failed read keeps what is known, and nothing is listed twice", async () => {
  const rows = [lease("A", { endDate: "2027-01-20" }), lease("E", { leaseStatus: "pending_signature" })];
  const found = [{ kind: "inviteFailed" as const, roomId: "E", date: "2026-12-20", href: "/m/leases/lease-E#tenant-invite" }];
  const broken = { ...todoDeps().deps, readInviteFailureTurns: async () => { throw new Error("x"); }, readRenewals: async () => { throw new Error("x"); } } as unknown as Deps;
  assert.deepEqual(await todos(rows, projection(rows), found, broken), found);
  const again = todoDeps([{ leaseId: "lease-E", failedAt: "2026-12-20T00:00:00Z" }]);
  assert.deepEqual(names(await todos(rows, projection(rows), found, again.deps)), ["inviteFailed E"]);
});

test("the list: most urgent first with the one solid button, three shown, each to its own place", () => {
  const rows = [lease("A"), lease("B"), lease("C", { endDate: "2027-01-20" }), lease("D", { leaseStatus: null, endDate: undefined })];
  const rooms = projection(rows, { A: "reported", B: "overdue" });
  rooms.rows[3].invite = { state: "joined", contactId: "t1", name: "新租客" };
  // 9,900 with 3,000 paid, and a payment of 4,000 that waits: the rent of NT$12,000 is neither.
  rooms.rows[1].rent!.waits = { amount: "690000", currency: "TWD" }; rooms.rows[0].rent!.waits = { amount: "400000", currency: "TWD" };
  const list: Props["todos"] = [{ kind: "renewal", roomId: "C", date: "2027-01-20", href: "/m/leases/lease-C/renewal" }, { kind: "joined", roomId: "D" }, { kind: "reported", roomId: "A", href: "/m/leases/lease-A" }, { kind: "overdue", roomId: "B", href: "/m/leases/lease-B" }];
  const out = html(props(rows, rooms, { todos: list }));
  assert.match(out, /待你處理 <span class="num">4</);
  assert.equal(count(out, "b4-todo"), 3);
  assert.match(out, /查看全部 <span class="num">4</);
  assert.equal((out.match(/b4-btn pri/g) ?? []).length, 1);
  const items = out.split('data-testid="b4-todo"').slice(1);
  for (const [index, parts] of [["b4-st danger\">B 的 12 月帳單逾期未繳。", "租客B，NT$6,900<", "href=\"/m/units/room/B\"", ">看房間<"], ["A 的租客已回報 12 月帳單，待你確認。", "租客A，NT$4,000<", "href=\"/m/leases/lease-A\"", ">去確認<"],
    ["href=\"/m/leases/new?roomId=D&amp;tenantId=t1\"", ">建立租約<"]].entries()) for (const part of parts) assert.ok(items[index].includes(part), part);
  assert.ok(items.every(item => !item.split("</li>")[0].includes("NT$12,000")), "never the monthly rent");
  const english = html({ ...props(rows, rooms, { todos: list }), locale: "en" });
  assert.match(english, /B(?:'|&#x27;)s December bill is overdue\./); assert.match(english, /A(?:'|&#x27;)s tenant reported a payment on the December bill, awaiting your confirmation\./);
  delete rooms.rows[1].rent!.waits; const unknown = html(props(rows, rooms, { todos: list.slice(3) })).split('data-testid="b4-todo"')[1];
  assert.match(unknown, /租客B<\/span>/, "an amount that isn't known is left out");
  assert.match(html(props(rows, rooms, { todos: list.slice(0, 1) })), /href="\/m\/leases\/lease-C\/renewal"[^>]*>記下意向</);
  assert.match(out, /class="a">月租 NT\$12,000</); assert.doesNotMatch(out, /class="a">NT\$/, "in the building the rent says what it is; the table has its column title");
  const accountant = html(props(rows, { ...rooms, manage: false }, { todos: list.slice(0, 2) }, "accountant"));
  assert.doesNotMatch(accountant, />記下意向<|>建立租約<|>看房間</);
});

const words = { tenant: "租客", rent: "月租", due: "租約到期", empty: "尚未填寫", create: "建立租約", lease: "查看租約", room: "看完整資料", leases: "租約" };
function panels(rows: Room[], rooms: Mgt172Rooms, { hrefs = true, todos = [] as Parameters<typeof roomPanels>[4] } = {}) {
  const cells = roomCells(rows, rooms, { locale: "zh-TW", today: "2026-12-22", hrefs: hrefs ? Object.fromEntries(rows.map(row => [row.id, `/m/units/room/${row.id}`])) : undefined });
  return roomPanels("示範公寓", rows, cells, rooms, todos, words, "zh-TW");
}
const full = (id: string) => ({ label: "看完整資料", href: `/m/units/room/${id}` }), leaseLink = (id: string) => ({ label: "查看租約", href: `/m/leases/lease-${id}` });

test("room panel: one sentence, the facts, one thing to do, the full page last", () => {
  const rows = [room("3A"), room("3B"), room("3C")], rooms = projection(rows, { "3A": "overdue", "3B": "paid", "3C": "reported" });
  const go = (roomId: string, label: string, href: string) => ({ key: roomId, roomId, tone: "warn" as const, text: "", detail: "", action: { label, href, about: "" } });
  const all = panels(rows, rooms, { todos: [go("3A", "看房間", "/m/units/room/3A"), go("3C", "去確認", "/m/leases/lease-3C"), go("3C", "記下意向", "/m/leases/lease-3C/renewal")] });
  assert.deepEqual(all["3A"], { title: "示範公寓 3A", say: "12 月租金逾期未繳", tone: "danger", facts: [["租客", "租客3A"], ["月租", "NT$12,000"], ["租約到期", "2027/10/1"]],
    main: undefined, invite: undefined, links: [leaseLink("3A"), full("3A")] }, "「看房間」 is not offered inside the room");
  assert.equal(all["3B"].say, "12 月租金已繳");
  assert.deepEqual([all["3C"].main, all["3C"].links], [{ label: "去確認", href: "/m/leases/lease-3C" }, [full("3C")]], "the first thing only, and no second link to the same page");
});

test("room panel: rooms without a lease offer the invitation or the lease, never both as the main thing", () => {
  const rows = ["V", "P", "J"].map(id => room(id, { leaseStatus: null, endDate: undefined })), rooms = projection(rows);
  const create = (id: string, tenant = "") => ({ label: "建立租約", href: `/m/leases/new?roomId=${id}${tenant}` });
  rooms.rows[0] = { ...rooms.rows[0], rent: undefined, inviteAvailable: true, callingCode: "+886" };
  rooms.rows[1] = { ...rooms.rows[1], tenantHref: "/m/tenants/t1", invite: { state: "pending", inviteId: "i", contactId: "t1", name: "王先生", invitedAt: "", maskedEmail: "" } };
  rooms.rows[2] = { ...rooms.rows[2], invite: { state: "joined", contactId: "t2", name: "李小姐" } };
  const all = panels(rows, rooms);
  assert.deepEqual([all.V.say, all.V.facts, all.V.main, all.V.invite], ["此房間待出租。", [["月租", "尚未填寫"]], undefined, { targetId: "V", place: "V", callingCode: "+886" }]);
  assert.deepEqual(all.V.links, [create("V"), full("V")]);
  assert.deepEqual([all.P.say, all.P.main, all.P.invite, all.P.links], ["王先生已受邀加入 P，尚未建立租約。", undefined, undefined, [create("P", "&tenantId=t1"), { label: "租客", href: "/m/tenants/t1" }, full("P")]]);
  assert.deepEqual([all.J.say, all.J.main, all.J.links], ["李小姐已加入 J，尚未建立租約。", create("J", "&tenantId=t2"), [full("J")]]);
});

test("room panel: nothing beyond what this person already had", () => {
  const rows = [room("A"), room("V", { leaseStatus: null, endDate: undefined })], rooms = projection(rows, { A: "overdue" });
  assert.deepEqual(panels(rows, rooms, { hrefs: false }), {}, "no room page, no panel");
  rooms.rows[1].inviteAvailable = true;
  const reader = panels(rows, { ...rooms, manage: false });
  assert.deepEqual([reader.A.links, reader.V.links, reader.V.invite], [[full("A")], [full("V")], undefined], "no lease, tenant or invitation without leases.edit");
  const noMoney = panels(rows, { ...rooms, money: false });
  assert.deepEqual([noMoney.A.say, noMoney.A.facts], ["出租中", [["租客", "租客A"], ["租約到期", "2027/10/1"]]]);
  assert.doesNotMatch(html(props(rows)), /b4-room-panel/, "closed until a room is pressed");
});
