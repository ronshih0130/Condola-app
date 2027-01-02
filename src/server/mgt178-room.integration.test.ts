/** MGT-178-AC4/AC5/AC7 (hub stories.md, Round 49): the room page's 房間資料 save and reads on a real schema.
 * The save writes only the dialog's fields, keeps the property's primary owner and the imported 總度數／台電帳單金額,
 * refuses roles without the edit permission (live role), and scopes everything to the signed-in firm.
 * Disposable DB only (cloneTestDatabase refuses any other URL). */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { FlowError } from "./errors";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { readMgt178Leases, readMgt178Space, saveMgt178Space } from "./mgt178-room";
import { governCustomRole, resolveCustomRoleSession } from "./b017-custom-role-governance";
import { can } from "./perms";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import type { Session } from "./types";
import { electricityWay, inheritedWay, markedInRent, type Mgt178Values } from "../components/v3/m/properties/room-page-rules";
import { listUtilityBoard } from "./utility-posting";

let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
const sessions: Record<"admin" | "manager" | "accountant" | "maintenance", Session> = {} as never;

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  await resetAndSeed();
  for (const role of ["admin", "manager", "accountant", "maintenance"] as const) {
    const sessionId = randomUUID();
    await db.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES ($1,$2,$3,clock_timestamp()+interval '1 hour')`,
      [sessionId, USERS[role], randomUUID()]);
    sessions[role] = { userId: USERS[role], sessionId, orgId: ORG_ID, liveOrgId: ORG_ID, kind: "staff", role, environment: "live",
      locale: "zh-TW", calendar: "gregorian", leaseId: null, name: "Synthetic", email: "" };
  }
});
test.after(async () => {
  await db?.end();
  await clone?.cleanup();
});

const id = async (sql: string, params: unknown[]) => (await db.query<{ id: string }>(sql, params)).rows[0].id;
async function fixture(org = ORG_ID) {
  const tag = randomUUID().slice(0, 8);
  const prop = await id(`INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text`, [org, `MGT178 ${tag}`]);
  const unit = await id(`INSERT INTO units(org_id,property_id,label,rental_mode,floor) VALUES($1,$2,'3F','by_room','3') RETURNING id::text`, [org, prop]);
  const room = await id(`INSERT INTO rooms(org_id,unit_id,label,room_type,area_value,area_unit,base_rent_minor,electricity_method,taipower_kwh,taipower_amount_minor,notes)
    VALUES($1,$2,'A','suite',8,'ping',1200000,'submeter',123.5,456700,'imported') RETURNING id::text`, [org, unit]);
  const whole = await id(`INSERT INTO units(org_id,property_id,label,rental_mode,floor) VALUES($1,$2,'5F','whole_unit','5') RETURNING id::text`, [org, prop]);
  return { prop, unit, room, whole, tag };
}
const values = (over: Partial<Mgt178Values> = {}): Mgt178Values => ({
  label: "A", roomType: "shared_bath", area: "6.5", rent: "13000", electricity: "by_reading", notes: "窗戶朝南", rate: "", rateReason: "", ...over,
});
const roomRow = async (room: string) => (await db.query(`SELECT label, room_type::text, area_value::text, base_rent_minor::text, electricity_method,
  notes, taipower_kwh::text, taipower_amount_minor::text FROM rooms WHERE id=$1`, [room])).rows[0];
const owners = async (prop: string) => (await db.query(`SELECT owner_contact_id::text, is_primary FROM property_owners WHERE property_id=$1 ORDER BY owner_contact_id`, [prop])).rows;

test("MGT178_SAVE: writes only the dialog fields; empty optional values clear; 總度數／台電帳單金額 stay as imported", async () => {
  const { room } = await fixture();
  assert.deepEqual(await saveMgt178Space(sessions.manager, "room", room, values()), { state: "saved" }, "MGT178_SAVE_REJECTED");
  assert.deepEqual(await roomRow(room), { label: "A", room_type: "shared_bath", area_value: "6.50", base_rent_minor: "1300000",
    electricity_method: "by_reading", notes: "窗戶朝南", taipower_kwh: "123.50", taipower_amount_minor: "456700" }, "MGT178_SAVE_FIELDS");
  await saveMgt178Space(sessions.admin, "room", room, values({ area: "", rent: "", electricity: "", notes: "" }));
  const cleared = await roomRow(room);
  assert.deepEqual([cleared.area_value, cleared.base_rent_minor, cleared.electricity_method, cleared.notes], [null, null, null, null], "MGT178_CLEAR");
  assert.deepEqual([cleared.taipower_kwh, cleared.taipower_amount_minor], ["123.50", "456700"], "MGT178_AC5_IMPORT_KEPT");
});

test("MGT178_ELECTRICITY: a room in the rent is not billed for electricity; saving something else keeps its way, price and reason", async () => {
  const { unit, room, whole } = await fixture();
  const other = await id(`INSERT INTO rooms(org_id,unit_id,label,electricity_method,electricity_included) VALUES($1,$2,'B',NULL,true) RETURNING id::text`, [ORG_ID, unit]);
  const month = { start: "2026-11-01", end: "2026-11-30" };
  const billed = async () => (await listUtilityBoard(sessions.admin, month.start, month.end, 1, undefined, 1, undefined, unit)).spaces.filter(space => space.unit_id === unit).map(space => space.space_label);
  const stored = async () => (await db.query(`SELECT electricity_method AS way, rate_per_kwh::float AS rate, rate_cap_reason AS reason FROM rooms WHERE id=$1`, [room])).rows[0];
  const save = (electricity: string, over: Partial<Mgt178Values> = {}) => saveMgt178Space(sessions.admin, "room", room, values({ electricity, rate: "6.5", rateReason: "公用電梯", ...over }));
  for (const way of ["submeter", "by_reading"]) {
    assert.deepEqual(await save(way), { state: "saved" });
    assert.deepEqual([await stored(), await billed()], [{ way, rate: 6.5, reason: "公用電梯" }, ["A"]], way);
  }
  await save("shared");
  const space = (await readMgt178Space(sessions.admin, "room", room))!;
  assert.deepEqual([electricityWay(space), await billed()], ["included", []]);
  await save("shared", { notes: "只改備註" });
  assert.deepEqual(await stored(), { way: "shared", rate: 6.5, reason: "公用電梯" });
  // Imported as in the rent, without a way of its own: the room is not set and isn't billed; the mark is said for itself. Once its home
  // has a meter the room follows it and is billed, and the mark is still only a mark.
  const imported = async () => { const space = (await readMgt178Space(sessions.admin, "room", other))!; return [space.electricityIncluded, space.unitElectricity, electricityWay(space), inheritedWay(space), markedInRent(space)]; };
  assert.deepEqual([await imported(), (await billed()).includes("B")], [[true, null, "unset", null, true], false]);
  await db.query("UPDATE units SET electricity_method='submeter' WHERE id=$1", [unit]);
  assert.deepEqual([await imported(), await billed()], [[true, "submeter", "unset", "meter", true], ["B"]]);
  assert.equal((await readMgt178Space(sessions.admin, "whole_unit", whole))!.unitElectricity, undefined);
});

test("MGT178_ELECTRICITY_ROUND: one imported room goes 租客自繳, cleared, opened again, then chosen 含在租金; each step stores what was chosen, follows its home only while it has nothing, and keeps the mark", async () => {
  const { unit, room: sibling } = await fixture();
  await db.query("UPDATE units SET electricity_method='submeter' WHERE id=$1", [unit]);
  const room = await id(`INSERT INTO rooms(org_id,unit_id,label,electricity_method,electricity_included) VALUES($1,$2,'C',NULL,true) RETURNING id::text`, [ORG_ID, unit]);
  const month = { start: "2026-11-01", end: "2026-11-30" };
  const billed = async () => (await listUtilityBoard(sessions.admin, month.start, month.end, 1, undefined, 1, undefined, unit)).spaces.filter(space => space.unit_id === unit).map(space => space.space_label).includes("C");
  const open = async () => (await readMgt178Space(sessions.admin, "room", room))!;
  // [stored way, stored mark, the room's own line, what it follows from its home, the mark's line]
  const at = async () => {
    const row = (await db.query(`SELECT electricity_method AS way, electricity_included AS mark FROM rooms WHERE id=$1`, [room])).rows[0], space = await open();
    assert.deepEqual([space.electricity, space.electricityIncluded, space.unitElectricity], [row.way, row.mark, "submeter"], "the page reads what is stored");
    return [row.way, row.mark, electricityWay(space), inheritedWay(space), markedInRent(space)];
  };
  const choose = async (electricity: string) => assert.deepEqual(await saveMgt178Space(sessions.admin, "room", room, values({ label: "C", electricity })), { state: "saved" }, electricity || "cleared");
  // As imported: nothing of its own, follows the home's meter, marked.
  assert.deepEqual([await at(), await billed()], [[null, true, "unset", "meter", true], true], "MGT178_ROUND_IMPORTED");
  await choose("tenant_direct");
  // Chosen 租客自繳: the room has a way of its own, so its home's meter no longer puts it on the reading board (utility-posting lists meters and even splits only).
  assert.deepEqual([await at(), await billed()], [["tenant_direct", true, "direct", null, true], false], "MGT178_ROUND_DIRECT");
  await choose("");
  assert.deepEqual([await at(), await billed()], [[null, true, "unset", "meter", true], true], "MGT178_ROUND_CLEARED");
  // Opened again: the dialog starts from 未設定 and nothing remembers 自繳.
  const again = await open();
  assert.deepEqual([again.electricity, electricityWay(again), inheritedWay(again), markedInRent(again)], [null, "unset", "meter", true], "MGT178_ROUND_REOPENED");
  assert.deepEqual(await at(), [null, true, "unset", "meter", true], "a second read changes nothing");
  await choose("shared");
  assert.deepEqual([await at(), await billed()], [["shared", true, "included", null, true], false], "MGT178_ROUND_CHOSEN");
  // The walk wrote this room only: its home and the room beside it keep their ways.
  assert.deepEqual((await db.query(`SELECT (SELECT electricity_method FROM units WHERE id=$1) AS home, (SELECT electricity_method FROM rooms WHERE id=$2) AS sibling,
    (SELECT electricity_included FROM rooms WHERE id=$2) AS mark`, [unit, sibling])).rows[0], { home: "submeter", sibling: "submeter", mark: null }, "MGT178_ROUND_OTHERS");
});

test("MGT178_OWNER: a save never changes the property's owner, even an archived primary owner or none at all", async () => {
  const { prop, room, whole, tag } = await fixture();
  const current = await id(`INSERT INTO contacts(org_id,is_owner,display_name) VALUES($1,true,$2) RETURNING id::text`, [ORG_ID, `MGT178 owner ${tag}`]);
  await db.query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,is_primary) VALUES($1,$2,$3,true)`, [ORG_ID, prop, current]);
  await db.query(`UPDATE contacts SET archived_at=clock_timestamp() WHERE id=$1`, [current]);
  const before = await owners(prop);
  for (const [kind, target] of [["room", room], ["whole_unit", whole]] as const)
    assert.deepEqual(await saveMgt178Space(sessions.admin, kind, target, values({ label: kind === "room" ? "A" : "5F" })), { state: "saved" });
  assert.deepEqual(await owners(prop), before, "MGT178_OWNER_CHANGED");
  // No owner on the property: the room data still saves (the legacy form required one).
  const bare = await fixture();
  assert.deepEqual(await saveMgt178Space(sessions.admin, "room", bare.room, values()), { state: "saved" }, "MGT178_OWNER_REQUIRED");
  assert.deepEqual(await owners(bare.prop), [], "MGT178_OWNER_INVENTED");
});

test("MGT178_FIELD_ERRORS: 房號 required and unique in its 戶 (archived rooms included); 坪數 and 月租 above zero", async () => {
  const { unit, room } = await fixture();
  await db.query(`INSERT INTO rooms(org_id,unit_id,label,archived_at) VALUES($1,$2,'B',clock_timestamp())`, [ORG_ID, unit]);
  for (const [input, errors] of [
    [values({ label: " " }), { label: "required" }],
    [values({ label: "B" }), { label: "taken" }],
    [values({ area: "0" }), { area: "positive" }],
    [values({ rent: "0" }), { rent: "positive" }],
    [values({ rent: "12.5" }), { rent: "positive" }],
  ] as const) assert.deepEqual(await saveMgt178Space(sessions.admin, "room", room, input), { state: "invalid", errors }, `MGT178_FIELD_ERRORS ${JSON.stringify(errors)}`);
  assert.equal((await roomRow(room)).label, "A", "MGT178_FIELD_ERRORS_WROTE");
  // The same label in another 戶 is fine.
  const other = await fixture();
  assert.deepEqual(await saveMgt178Space(sessions.admin, "room", other.room, values({ label: "B" })), { state: "saved" });
});

test("MGT178_LIST_PRICE: a room with a lease that has not ended keeps its list price; its lease reads the primary tenant", async () => {
  const { prop, unit, room } = await fixture();
  const lease = await id(`INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,'active','imported','2026-01-01','2027-09-30','TWD',1100000) RETURNING id::text`, [ORG_ID, prop, unit, room]);
  assert.deepEqual(await saveMgt178Space(sessions.admin, "room", room, values({ rent: "1" })), { state: "saved" });
  assert.equal((await roomRow(room)).base_rent_minor, "1200000", "MGT178_LIST_PRICE_WRITTEN_WHILE_LET");
  const read = async () => (await readMgt178Leases(sessions.admin, { id: room, propertyId: prop }, lease, false)).lease;
  assert.deepEqual(await read(), { status: "active", startDate: "2026-01-01", endDate: "2027-09-30", tenant: null }, "MGT178_NO_TENANT");
  const tenant = await id(`INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,'鄭雅婷') RETURNING id::text`, [ORG_ID]);
  const co = await id(`INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,'Co tenant') RETURNING id::text`, [ORG_ID]);
  await db.query(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant'),($1,$2,$4,'primary')`, [ORG_ID, lease, co, tenant]);
  assert.equal((await read())?.tenant, "鄭雅婷", "MGT178_PRIMARY_TENANT");
});

test("MGT178_ROLES: the server refuses roles without the edit permission; reads stay in the firm", async () => {
  const { room } = await fixture();
  for (const role of ["accountant", "maintenance"] as const) {
    await assert.rejects(() => saveMgt178Space(sessions[role], "room", room, values({ label: "Z" })),
      (error) => error instanceof FlowError && error.key === "errors.forbidden", `MGT178_ROLE_WRITE ${role}`);
  }
  assert.equal((await roomRow(room)).label, "A", "MGT178_ROLE_WROTE");
  const foreign = await fixture(ORG2_ID);
  assert.equal(await readMgt178Space(sessions.admin, "room", foreign.room), null, "MGT178_FOREIGN_READ");
  await assert.rejects(() => saveMgt178Space(sessions.admin, "room", foreign.room, values()), FlowError, "MGT178_FOREIGN_WRITE");
  assert.equal((await db.query(`SELECT label FROM rooms WHERE id=$1`, [foreign.room])).rows[0].label, "A");
});

test("MGT178_WHOLE_UNIT: 單位號碼 is optional (blank shows 整戶), unique per property; archived rooms refuse writes", async () => {
  const { room, whole, unit } = await fixture();
  assert.deepEqual(await saveMgt178Space(sessions.admin, "whole_unit", whole, values({ label: "" })), { state: "saved" });
  const saved = (await db.query(`SELECT label, floor FROM units WHERE id=$1`, [whole])).rows[0];
  assert.deepEqual(saved, { label: "", floor: "5" }, "MGT178_WHOLE_BLANK_OR_FLOOR_WRITTEN");
  assert.deepEqual(await saveMgt178Space(sessions.admin, "whole_unit", whole, values({ label: "3F" })), { state: "invalid", errors: { label: "taken" } });
  const space = await readMgt178Space(sessions.admin, "whole_unit", whole);
  assert.equal(space?.label, "", "MGT178_WHOLE_READ");
  await db.query(`UPDATE units SET archived_at=clock_timestamp() WHERE id=$1`, [unit]);
  await assert.rejects(() => saveMgt178Space(sessions.admin, "room", room, values()), FlowError, "MGT178_ARCHIVED_WRITE");
  assert.equal(await readMgt178Space(sessions.admin, "room", room), null, "MGT178_ARCHIVED_READ");
});

test("MGT178_RATE: 每度電價 and its reason save, and clear when emptied (AC5 keeps them on this page)", async () => {
  const { room } = await fixture();
  const rate = async () => (await db.query(`SELECT rate_per_kwh::text AS rate, rate_cap_reason AS reason FROM rooms WHERE id=$1`, [room])).rows[0];
  assert.deepEqual(await saveMgt178Space(sessions.manager, "room", room, values({ rate: "6.5", rateReason: "台電夏月費率" })), { state: "saved" });
  assert.deepEqual(await rate(), { rate: "6.5000", reason: "台電夏月費率" }, "MGT178_RATE_SAVE");
  assert.deepEqual(await saveMgt178Space(sessions.manager, "room", room, values({ rate: "", rateReason: " " })), { state: "saved" });
  assert.deepEqual(await rate(), { rate: null, reason: null }, "MGT178_RATE_CLEAR");
  assert.deepEqual(await saveMgt178Space(sessions.manager, "room", room, values({ rate: "-1" })), { state: "invalid", errors: { rate: "invalid" } }, "MGT178_RATE_INVALID");
});

test("MGT178_NULL_ROOMTYPE_SAVE: 房型 「—」 keeps the stored value and saves the other fields; a value outside the options is a field error", async () => {
  const { room } = await fixture();
  assert.deepEqual(await saveMgt178Space(sessions.admin, "room", room, values({ roomType: "", notes: "只改備註" })), { state: "saved" }, "MGT178_NULL_ROOMTYPE_SAVE");
  const saved = await roomRow(room);
  assert.deepEqual([saved.room_type, saved.notes], ["suite", "只改備註"], "MGT178_NULL_ROOMTYPE_KEPT");
  assert.deepEqual(await saveMgt178Space(sessions.admin, "room", room, values({ roomType: "castle", electricity: "solar" })),
    { state: "invalid", errors: { roomType: "invalid", electricity: "invalid" } }, "MGT178_NULL_ROOMTYPE_FIELD_ERROR");
  assert.equal((await roomRow(room)).notes, "只改備註");
});

// Last in this file: it turns custom roles on for the firm, then restores the manager's native role and the flag.
test("MGT178_RENT_SERVER_GATE: a props.edit role without stmt.view never writes 月租, even on a vacant room", async () => {
  const flag = async (on: boolean) => {
    await db.query(`INSERT INTO platform_settings(key,value) VALUES('custom_roles',jsonb_build_object('enabled',$1::boolean,'allowed_org_ids',jsonb_build_array($2::text,$3::text)))
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [on, ORG_ID, ORG2_ID]);
    await db.query(`UPDATE organizations SET feature_flags=feature_flags || jsonb_build_object('custom_roles',$1::boolean) WHERE id=ANY($2::uuid[])`, [on, [ORG_ID, ORG2_ID]]);
  };
  const member = (await db.query(`SELECT id FROM org_members WHERE org_id=$1 AND user_id=$2`, [ORG_ID, sessions.manager.userId])).rows[0].id as string;
  // customRolesAdmitted() reads the deployment allowlist from the environment, as in the other custom-role DB tests;
  // without it the admin session resolves no custom-role context and governance refuses (CI shard 6/6, #580).
  const savedAllow = process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
  process.env.CUSTOM_ROLES_ORG_ALLOWLIST = JSON.stringify([ORG_ID, ORG2_ID]);
  await flag(true);
  try {
    const created = await governCustomRole(sessions.admin, { operation: "create", grants: ["props.view", "props.edit"], requestId: randomUUID() });
    assert.ok(created.roleId);
    await governCustomRole(sessions.admin, { operation: "assign", roleId: created.roleId, memberId: member, requestId: randomUUID() });
    const editor = await resolveCustomRoleSession(sessions.manager);
    assert.deepEqual([can(editor, "props.edit"), can(editor, "stmt.view")], [true, false], "MGT178_RENT_SERVER_GATE fixture");
    const { room } = await fixture();
    // The stale snapshot (native manager) is what the action passes; the writer resolves the live custom role.
    assert.deepEqual(await saveMgt178Space(sessions.manager, "room", room, values({ rent: "1", notes: "改備註" })), { state: "saved" });
    const saved = await roomRow(room);
    assert.deepEqual([saved.base_rent_minor, saved.notes], ["1200000", "改備註"], "MGT178_RENT_SERVER_GATE");
    // An empty 月租 (the field is not on the page) does not clear it either.
    await saveMgt178Space(sessions.manager, "room", room, values({ rent: "" }));
    assert.equal((await roomRow(room)).base_rent_minor, "1200000", "MGT178_RENT_SERVER_GATE empty");
  } finally {
    await governCustomRole(sessions.admin, { operation: "unassign", memberId: member, requestId: randomUUID() }).catch(() => undefined);
    await flag(false);
    if (savedAllow === undefined) delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST; else process.env.CUSTOM_ROLES_ORG_ALLOWLIST = savedAllow;
  }
});
