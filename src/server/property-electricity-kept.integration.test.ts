/** MGT-238-AC1: 編輯物件 sends 分攤方式 and 每度電價 along. Unchanged, they change no home's or room's electricity. Disposable clone only. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { FlowError } from "./errors";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { setMeterSerial } from "./domain";
import { commitImportBatch } from "./import-batch";
import { monthBounds } from "./money";
import { addMonth } from "./owner-fee-rules";
import { matchColumns, tableToRows } from "./owner-import";
import { updateProperty } from "./portfolio";
import { shownRates } from "./property-electricity";
import { propertyEditor } from "./queries";
import { RATE_NOTE } from "../lib/rate-note";
import { readMgt178Space, saveMgt178Space } from "./mgt178-room";
import { ORG_ID, scheduleHarness, USERS } from "./r34-handover-schedule-fixtures";
import type { Session } from "./types";
import { confirmUtilityRun, currentUtilityPeriod, listUtilityBoard, prepareUtilityRun } from "./utility-posting";

let h: Awaited<ReturnType<typeof scheduleHarness>>, admin: Session;
const SECOND = addMonth(currentUtilityPeriod().start.slice(0, 7), -1), FIRST = addMonth(SECOND, -1);
test.before(async () => {
  h = await scheduleHarness();
  admin = { userId: USERS.admin, sessionId: h.sessions.admin, email: "admin@example.invalid", name: "Synthetic", kind: "staff", role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID,
    environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null } as Session;
  for (const key of ["billing_previews", "monthly_rent_posting"]) {
    await h.db.query("UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text)) WHERE key=$1", [key, ORG_ID]);
    await h.db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, key]);
  }
  await h.db.query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]);
  await enableFullBillForTest(h.db, ORG_ID);
});
test.after(async () => { await h?.cleanup(); });

/** One property from a file: 2F with a room at 5, one with electricity included and one whose tenant pays Taipower, and 3F with a room at 6; or the rooms named. */
async function imported(rooms = [["2F", "A", "分表", "5"], ["2F", "B", "包含", ""], ["2F", "C", "租客自繳", ""], ["3F", "D", "分表", "6"]]) {
  const name = `Synthetic ${randomUUID().slice(0, 8)}`, table = [["物件名稱", "地址", "屋主姓名", "出租型態", "戶別／樓層", "房號", "月租", "租客姓名", "租客電話", "起租日", "到期日", "押金", "繳租日", "電費方式", "每度電價"],
    ...rooms.map(([floor, room, method, rate], n) => [name, `${name} 測試路 1 號`, `Owner ${name}`, "分租", floor, room, "8000",
      `Tenant ${n} ${name}`, `09${String(Math.floor(Math.random() * 1e8)).padStart(8, "0")}`, `${addMonth(FIRST, -1)}-01`, "2090-01-01", "0", "5", method, rate])];
  await commitImportBatch(admin, { fileName: `${name}.csv`, rows: tableToRows(table, matchColumns(table[0])) });
  const units = (await h.db.query("SELECT u.id::text, u.label, p.id::text AS property FROM units u JOIN properties p ON p.id=u.property_id WHERE p.name=$1 ORDER BY u.label", [name])).rows as { id: string; label: string; property: string }[];
  await h.db.query("INSERT INTO app.property_taipower_payers(org_id,property_id,payer,set_by) VALUES($1,$2,'company',$3)", [ORG_ID, units[0].property, USERS.admin]);
  return { id: units[0].property, second: units[0].id, third: units[1]?.id ?? "", name };
}
type Property = Awaited<ReturnType<typeof imported>>;

/** 試算 and 登記 of one home for a month, 100 kWh in each room the page lists, at its price. Returns what each room's tenant pays. */
async function register(unit: string, month: string, confirm = true) {
  const { start, end } = monthBounds(month), from = month === FIRST ? 0 : 100;
  const board = (await listUtilityBoard(admin, start, end, 1, undefined, 1, undefined, unit)).spaces.filter(space => space.unit_id === unit);
  const { runId: run } = await prepareUtilityRun(admin, { unitId: unit, periodStart: start, periodEnd: end, rateMajor: Number(board.find(space => space.rate)?.rate), totalKwh: null, billTotalMajor: null, overrideReason: "",
    readings: board.map(space => ({ spaceId: space.space_id, kwh: 100, previousKwh: from, currentKwh: from + 100 })) });
  if (confirm) await confirmUtilityRun(admin, run);
  // Every registration before MGT-241 left its price on the meter, and those meters keep it.
  await h.db.query("UPDATE meters SET rate_source='fixed_rate', rate_minor_per_unit=$2 WHERE unit_id=$1 AND rate_minor_per_unit IS NULL", [unit, Number(board.find(space => space.rate)?.rate) * 100]);
  return (await h.db.query("SELECT r.label, l.amount_minor::int / 100 AS amount FROM utility_allocation_lines l JOIN rooms r ON r.id=l.room_id WHERE l.run_id=$1 AND l.bearer='tenant' ORDER BY r.label", [run])).rows.map(row => `${row.label} ${row.amount}`);
}

type Typed = Partial<Record<"street" | "serial" | "split" | "bill" | "usage" | "rate", string>>;
const SPLITS: Record<string, string> = { days_occupied: "days", sub_meter: "sub", even: "even" };
/** Opens 編輯物件 and sends it: the fields as the page shows them, with what was shown when it was opened, except for what is typed. `sends` false: a page from before it sent them. */
async function open(p: Property, sends = true) {
  const shown = await propertyEditor(admin, p.id), rate = shown?.rate_minor ? String(Number(shown.rate_minor) / 100) : "", split = SPLITS[shown?.split_method ?? ""] ?? "";
  const bill = shown?.bill_minor ? String(Number(shown.bill_minor) / 100) : "", usage = shown?.usage ?? "", serial = shown?.meter_serial ?? "", street = shown?.address.street || shown?.address.line || "";
  const send = ({ street: typedStreet, ...typed }: Typed = {}) => updateProperty(admin, p.id, { name: p.name, city: "台北市", district: "信義區", street: typedStreet ?? street, ownerContactId: shown?.owner_contact_id ?? "",
    electricity: { serial, split, bill, usage, rate, ...typed, opened: { bill, usage, ...(sends ? { split, rate } : {}) } } });
  return Object.assign(send, { split, rate });
}
const spaces = async (p: Property) => (await h.db.query(`SELECT u.label || r.label AS at, r.electricity_method AS method, r.electricity_included AS included, r.rate_per_kwh::float8 AS rate FROM rooms r JOIN units u ON u.id=r.unit_id WHERE u.property_id=$1
  UNION ALL SELECT u.label, u.electricity_method, u.electricity_included, u.rate_per_kwh::float8 FROM units u WHERE u.property_id=$1 ORDER BY 1`, [p.id])).rows;
const meters = async (p: Property) => (await h.db.query("SELECT split_method::text AS split, rate_source::text AS source, rate_minor_per_unit::float8 AS rate, serial_number AS serial FROM meters WHERE property_id=$1 AND room_id IS NULL ORDER BY created_at", [p.id])).rows;
const street = async (p: Property) => (await h.db.query("SELECT address->>'street' AS street FROM properties WHERE id=$1", [p.id])).rows[0].street;

test("a new address after the first registration changes no room's electricity: the next month each tenant pays the price of the file", async () => {
  const p = await imported();
  assert.deepEqual(await register(p.second, FIRST), ["A 500"]);
  const before = [await spaces(p), await meters(p)], page = await open(p);
  assert.deepEqual([page.split, page.rate], ["sub", "5"], "the page now opens with the method and the price of 2F's meter");
  await page({ street: "範例路2號" });
  assert.equal(await street(p), "範例路2號");
  assert.deepEqual([await spaces(p), await meters(p)], before, "ELECTRICITY_OF_OTHER_ROOMS_CHANGED");
  assert.deepEqual([await register(p.second, SECOND), await register(p.third, SECOND)], [["A 500"], ["D 600"]]);
});

test("opened while empty, and a colleague's 試算 filled both in meanwhile: the meter keeps its method, price and source", async () => {
  const p = await imported(), page = await open(p);
  assert.deepEqual([page.split, page.rate], ["", ""]);
  await register(p.second, FIRST, false);
  const before = [await spaces(p), await meters(p)];
  await page({ street: "範例路3號" });
  assert.deepEqual([await spaces(p), await meters(p)], before, "COLLEAGUES_METER_EMPTIED");
});

test("the serial number and the bill are saved, and the electricity stays", async () => {
  const p = await imported();
  await register(p.second, FIRST, false);
  const rooms = await spaces(p), [meter] = await meters(p);
  await (await open(p))({ serial: "SYN-238", bill: "3000", usage: "600" });
  assert.deepEqual([await spaces(p), await meters(p)], [rooms, [{ ...meter, serial: "SYN-238" }]]);
  assert.deepEqual((await h.db.query("SELECT b.total_amount_minor::int AS amount, b.total_usage::float8 AS usage FROM utility_bills b JOIN meters m ON m.id=b.meter_id WHERE m.property_id=$1 AND b.provider='Taipower'", [p.id])).rows, [{ amount: 300000, usage: 600 }]);
});

test("one of the two changed on purpose: both go to every home and room of the property, as before", async () => {
  for (const [typed, method, rate, split] of [[{ rate: "5.5" }, "submeter", 5.5, "sub_meter"], [{ split: "even" }, "even", 5, "even"]] as const) {
    const p = await imported();
    await register(p.second, FIRST, false);
    await (await open(p))(typed);
    assert.deepEqual((await spaces(p)).map(row => [row.method, row.rate]), Array.from({ length: 6 }, () => [method, rate]));
    assert.deepEqual((await meters(p)).map(row => [row.split, row.source, row.rate]), [[split, "fixed_rate", rate * 100]]);
  }
});

test("a page from before this change: what the meter has, or nothing, is kept; anything else is refused and nothing is saved", async () => {
  const p = await imported(), empty = await open(p, false);
  await register(p.second, FIRST, false);
  const before = [await spaces(p), await meters(p)], filled = await open(p, false);
  for (const page of [empty, filled]) await page({ street: "範例路4號" });
  assert.deepEqual([await spaces(p), await meters(p)], before, "OLD_PAGE_COUNTED_AS_CHANGED");
  await assert.rejects(() => filled({ street: "範例路5號", rate: "7" }), (error: unknown) => error instanceof FlowError && error.key === "errors.joinChanged");
  assert.deepEqual([await spaces(p), await meters(p), await street(p)], [...before, "範例路4號"]);
  await (await open(p))({ rate: "7" });
  assert.ok((await spaces(p)).every(row => row.rate === 7), "loaded again, the change is taken");
  // Without a meter the page can only have been empty, so what it sends was typed.
  const fresh = await imported();
  await (await open(fresh, false))({ split: "sub", rate: "7" });
  assert.ok((await spaces(fresh)).every(row => row.rate === 7));
});

test("only the serial number entered on the property's page: nobody chose a split, so 編輯物件 opens without one, and 平均分攤 can be chosen", async () => {
  const p = await imported(), before = await spaces(p);
  await setMeterSerial(admin, p.id, "SYN-239");
  const page = await open(p);
  assert.deepEqual([page.split, page.rate, await spaces(p)], ["", "", before], "SPLIT_NOBODY_CHOSE");
  await page({ split: "even" });
  assert.deepEqual([...new Set((await spaces(p)).map(row => row.method))], ["even"]);
  assert.deepEqual((await meters(p)).map(row => [row.split, row.serial]), [["even", "SYN-239"]]);
});

test("平均分攤 chosen after the import, while both fields are still empty: every home and room gets it", async () => {
  for (const [typed, rate] of [[{ split: "even" }, null], [{ split: "even", rate: "5" }, 5]] as const) {
    const p = await imported(), page = await open(p);
    assert.deepEqual([page.split, page.rate, await meters(p)], ["", "", []]);
    await page(typed);
    assert.deepEqual((await spaces(p)).map(row => [row.method, row.rate]), Array.from({ length: 6 }, () => ["even", rate]));
    assert.deepEqual((await meters(p)).map(row => [row.split, row.rate]), [["even", rate === null ? null : rate * 100]]);
  }
});

/** 編輯物件 in 3.0 and 4.0: the price shown is that of the homes and rooms, not the meter's. */
async function opened(p: Property) {
  const shown = (await propertyEditor(admin, p.id))!, { split, rate, mixed } = shownRates(shown);
  const send = (typed: { street?: string; split?: string; rate?: string } = {}) => updateProperty(admin, p.id, { name: p.name, city: "台北市", district: "信義區", street: typed.street ?? "範例路6號", ownerContactId: shown.owner_contact_id ?? "",
    electricity: { serial: shown.meter_serial ?? "", split: typed.split ?? split, bill: "", usage: "", rate: typed.rate ?? rate, opened: { bill: "", usage: "", split, rate, rooms: true } } });
  return Object.assign(send, { split, rate, mixed });
}

test("MGT-241-AC8: rooms with different prices: the field opens empty; left so, no price changes, also with another 分攤方式; filled in, it counts for all", async () => {
  const p = await imported(), before = await spaces(p), page = await opened(p);
  assert.deepEqual([page.split, page.rate, page.mixed], ["", "", true], "imported at 5 and 6");
  await page({ street: "範例路7號" });
  assert.deepEqual([await street(p), await spaces(p), await meters(p)], ["範例路7號", before, []]);
  // After a registration the meter has a price of its own; the page still shows the rooms'.
  assert.deepEqual(await register(p.second, FIRST), ["A 500"]);
  const [meter] = await meters(p), later = await opened(p);
  assert.deepEqual([later.split, later.rate, later.mixed], ["sub", "", true]);
  await later({ split: "even" });
  assert.deepEqual((await spaces(p)).map(row => [row.at, row.method, row.rate]), before.map(row => [row.at, "even", row.rate]), "PRICES_CHANGED_WITH_THE_SPLIT");
  assert.deepEqual((await meters(p)).map(row => [row.split, row.source, row.rate]), [["even", meter.source, meter.rate]]);
  // An even split writes its own price to the meter. It isn't the rooms', so the page doesn't offer it for them.
  await h.db.query("UPDATE meters SET rate_source='fixed_rate', rate_minor_per_unit=500 WHERE property_id=$1", [p.id]);
  const even = await opened(p);
  assert.deepEqual([even.split, even.rate, even.mixed], ["even", "", true], "PRICES_HIDDEN_BY_THE_SPLIT");
  await even({ split: "sub" });
  assert.deepEqual((await spaces(p)).map(row => [row.at, row.method, row.rate]), before.map(row => [row.at, "submeter", row.rate]));
  await (await opened(p))({ rate: "7" });
  assert.deepEqual([...new Set((await spaces(p)).map(row => row.rate))], [7], "one price for all, because it was typed");
  const same = await opened(p);
  assert.deepEqual([same.rate, same.mixed], ["7", false]);
  await same({ split: "even" });
  assert.deepEqual([...new Set((await spaces(p)).map(row => `${row.method} ${row.rate}`))], ["even 7"]);
  // Before anybody chose a 分攤方式, as after an import: the price counts for all, and each keeps how it is charged.
  const fresh = await imported(), methods = (await spaces(fresh)).map(row => [row.at, row.method]);
  await (await opened(fresh))({ rate: "7" });
  assert.deepEqual((await spaces(fresh)).map(row => [row.at, row.method, row.rate]), methods.map(row => [...row, 7]), "PRICE_FOR_ALL_LOST");
});

test("MGT-241-AC8: a room without a price of its own has the 戶別's; that is also a different price while 平均分攤 is on", async () => {
  const p = await imported();
  await h.db.query("UPDATE rooms SET rate_per_kwh=CASE label WHEN 'A' THEN 5 END WHERE unit_id=ANY($1::uuid[])", [[p.second, p.third]]);
  await h.db.query("UPDATE units SET rate_per_kwh=6 WHERE property_id=$1", [p.id]);
  await h.db.query("UPDATE rooms SET electricity_method='submeter', electricity_included=false WHERE unit_id=ANY($1::uuid[])", [[p.second, p.third]]);
  await register(p.second, FIRST);
  await (await opened(p))({ split: "even" });
  await h.db.query("UPDATE meters SET rate_source='fixed_rate', rate_minor_per_unit=600 WHERE property_id=$1", [p.id]);
  const before = (await spaces(p)).map(row => [row.at, row.rate]), even = await opened(p);
  assert.deepEqual([even.split, even.rate, even.mixed], ["even", "", true], "INHERITED_PRICE_HIDDEN");
  await even({ split: "sub" });
  assert.deepEqual((await spaces(p)).map(row => [row.at, row.rate]), before, "PRICE_OVERWRITTEN");
});

test("MGT-241-AC6: a file with a price above the average of its Taipower bill comes in; 房間資料 saved as it opens keeps the app's note", async () => {
  const name = `Synthetic ${randomUUID().slice(0, 8)}`, table = [["物件名稱", "地址", "屋主姓名", "出租型態", "戶別／樓層", "房號", "月租", "電費方式", "每度電價", "台電帳單度數", "台電帳單金額", "電價超過上限原因"],
    ...[["A", "6", "200", "1000", ""], ["B", "6", "200", "1000", "屋主同意"], ["C", "5", "200", "1000", ""], ["D", "6", "", "", ""]].map(([room, ...rest]) => [name, `${name} 測試路 1 號`, `Owner ${name}`, "分租", "2F", room, "8000", "分表", ...rest])];
  const done = await commitImportBatch(admin, { fileName: `${name}.csv`, rows: tableToRows(table, matchColumns(table[0])) });
  assert.deepEqual(done.errors, [], "ROW_REFUSED");
  const rooms = async () => (await h.db.query("SELECT r.id::text, r.label, r.rate_per_kwh::float8 AS rate, r.rate_cap_reason AS reason FROM rooms r JOIN units u ON u.id=r.unit_id JOIN properties p ON p.id=u.property_id WHERE p.name=$1 ORDER BY r.label", [name])).rows as { id: string; label: string; rate: number; reason: string | null }[];
  const saved = await rooms();
  assert.deepEqual(saved.map(room => [room.label, room.rate, room.reason]), [["A", 6, RATE_NOTE], ["B", 6, "屋主同意"], ["C", 5, null], ["D", 6, null]]);
  // As room-page.tsx fills the form.
  const space = (await readMgt178Space(admin, "room", saved[0].id))!;
  assert.deepEqual(await saveMgt178Space(admin, "room", space.id, { label: space.label, roomType: space.roomType ?? "", area: space.area ? String(Number(space.area)) : "", rent: String(BigInt(space.rentMinor!) / BigInt(100)),
    electricity: space.electricity ?? "", notes: space.notes ?? "", rate: String(Number(space.rate)), rateReason: space.rateReason ?? "" }), { state: "saved" });
  assert.deepEqual(await rooms(), saved);
});

/** Who is in a 試算 of 2F for a bill of NT$3,000, and what each pays. */
async function split(p: Property, month: string, confirm = false) {
  const { start, end } = monthBounds(month), board = (await listUtilityBoard(admin, start, end, 1, undefined, 1, undefined, p.second)).spaces.filter(space => space.unit_id === p.second);
  const { runId } = await prepareUtilityRun(admin, { unitId: p.second, periodStart: start, periodEnd: end, rateMajor: 5, totalKwh: null, billTotalMajor: 3000, overrideReason: "",
    readings: board.filter(space => space.method !== "even").map(space => ({ spaceId: space.space_id, kwh: 100, previousKwh: 0, currentKwh: 100 })) });
  if (confirm) await confirmUtilityRun(admin, runId);
  return { board: board.map(space => space.space_label).sort(), pays: (await h.db.query("SELECT r.label, l.bearer::text AS bearer, l.amount_minor::int / 100 AS amount FROM utility_allocation_lines l JOIN rooms r ON r.id=l.room_id WHERE l.run_id=$1 ORDER BY r.label", [runId])).rows.map(row => `${row.label} ${row.bearer} ${row.amount}`) };
}
/** 房間資料 saved with another 電費方式, the rest as it opens. */
async function pick(p: Property, label: string, electricity: string) {
  const id = (await h.db.query("SELECT id::text FROM rooms WHERE unit_id=$1 AND label=$2", [p.second, label])).rows[0].id as string, space = (await readMgt178Space(admin, "room", id))!;
  assert.deepEqual(await saveMgt178Space(admin, "room", id, { label, roomType: space.roomType ?? "", area: "", rent: "8000", electricity, notes: "", rate: "", rateReason: "" }), { state: "saved" });
}

test("only the price typed: rooms with meters at 5 and 6 and one on 共同電表 get the one price, and each keeps how it is charged", async () => {
  const p = await imported([["2F", "A", "分表", "5"], ["2F", "E", "分表", "6"], ["2F", "H", "分表", "5"]]);
  await (await opened(p))({ split: "sub" });
  await pick(p, "H", "shared");
  const before = await spaces(p), page = await opened(p);
  assert.deepEqual([page.split, page.rate, page.mixed], ["sub", "", true]);
  await page({ rate: "7" });
  assert.deepEqual(await spaces(p), before.map(row => ({ ...row, rate: 7 })), "WAY_CHANGED_WITH_THE_PRICE");
  assert.deepEqual((await meters(p)).map(row => [row.split, row.source, row.rate]), [["sub_meter", "fixed_rate", 700]]);
  assert.deepEqual((await split(p, FIRST)).board, ["A", "E"], "the room on 共同電表 isn't billed");
  // The way itself chosen anew goes to every room, that one too, as before.
  await (await opened(p))({ split: "even" });
  assert.deepEqual([...new Set((await spaces(p)).map(row => `${row.method} ${row.rate}`))], ["even 7"]);
});

test("only the price typed after an even split was registered: still even, and the registered month stays", async () => {
  const p = await imported([["2F", "A", "分表", "5"], ["2F", "E", "分表", "6"]]);
  await (await opened(p))({ split: "even" });
  assert.deepEqual((await split(p, FIRST, true)).pays, ["A tenant 1500", "E tenant 1500"]);
  const lines = async () => (await h.db.query("SELECT to_jsonb(l) AS line FROM utility_allocation_lines l JOIN rooms r ON r.id=l.room_id WHERE r.unit_id=$1 ORDER BY l.id", [p.second])).rows, registered = await lines();
  const rows = await spaces(p), ways = (await meters(p)).map(row => row.split);
  await (await opened(p))({ rate: "7" });
  assert.deepEqual([await spaces(p), (await meters(p)).map(row => row.split)], [rows.map(row => ({ ...row, rate: 7 })), ways]);
  assert.deepEqual(await lines(), registered);
  assert.deepEqual((await split(p, SECOND)).pays, ["A tenant 1500", "E tenant 1500"], "平均分攤 doesn't use the price");
});

for (const [file, what] of [["包含", "含在租金"], ["租客自繳", "租客自繳台電"]] as const) test(`a property whose rooms are all ${what} changes to 平均分攤: the next registration bills every room evenly`, async () => {
  const p = await imported([["2F", "A", file, ""], ["2F", "E", file, ""], ["2F", "H", file, ""]]);
  await (await opened(p))({ split: "even" });
  assert.deepEqual(await split(p, FIRST), { board: ["A", "E", "H"], pays: ["A tenant 1000", "E tenant 1000", "H tenant 1000"] }, "NOBODY_BILLED");
});
