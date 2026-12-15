// MGT-179 物件頁「新增房間」 against a disposable database (hub stories.md MGT-179-AC1…AC4; MGT-178-AC4 errors; MGT-80-AC2
// 30 per 戶). Each assert names a unique MGT179_DB_* failure token.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { createPropertyV3, type B042bInput } from "./b042b-property-new";
import { createRoomV3 } from "./mgt179-room-new";
import { brandProperty } from "./b3-property";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
const admin: Session = { userId: USERS.admin, sessionId: randomUUID(), orgId: ORG_ID, liveOrgId: ORG_ID,
  environment: "live", kind: "staff", role: "admin", locale: "zh-TW", calendar: "gregorian", leaseId: null,
  email: "synthetic@example.test", name: "Synthetic" };
const as = (role: "manager" | "accountant" | "maintenance"): Session => ({ ...admin, userId: USERS[role], role, sessionId: randomUUID() });
const manager = as("manager"), accountant = as("accountant"), maintenance = as("maintenance");

test.before(async () => {
  clone = await cloneTestDatabase(); db = new Client({ connectionString: clone.url }); await db.connect();
  for (const s of [admin, manager, accountant, maintenance])
    await db.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 day')`, [s.sessionId, s.userId, randomUUID()]);
});
test.after(async () => { await db?.end(); await clone?.cleanup(); });

const property = (over: Partial<B042bInput> = {}) => createPropertyV3(admin, { name: `MGT179 ${randomUUID()}`, existingPropertyId: null, unitLabel: "",
  rentalMode: "by_room", rooms: ["A", "B", "C"], owner: { mode: "skip" }, submitToken: randomUUID(), ...over });
const add = (session: Session, made: { propertyId: string; unitId: string }, over: Record<string, unknown> = {}) =>
  createRoomV3(session, { propertyId: made.propertyId, unitId: made.unitId, label: "D", roomType: "", submitToken: randomUUID(), ...over });
const roomsOf = async (unitId: string) => (await db.query<{ id: string; label: string; room_type: string; base_rent_minor: string | null; area_unit: string | null; org_id: string; archived: boolean }>(
  `SELECT id::text, label, room_type::text, base_rent_minor::text, area_unit, org_id::text, archived_at IS NOT NULL AS archived FROM rooms WHERE unit_id=$1 ORDER BY created_at, label`, [unitId])).rows;

test("MGT179_DB_SAME_RECORD: an added room is the record create makes, 'unspecified' with no 房型, in that 戶", async () => {
  const made = await property();
  const created = await add(admin, made);
  assert.equal(created.state, "created", "MGT179_DB_SAME_RECORD created");
  const rooms = await roomsOf(made.unitId);
  const [a, d] = [rooms.find(r => r.label === "A")!, rooms.find(r => r.label === "D")!];
  assert.deepEqual({ ...d, id: undefined }, { ...a, id: undefined, label: "D" }, "MGT179_DB_SAME_RECORD same columns as a created room (unspecified, no rent, same area unit, same org)");
  assert.equal(d.room_type, "unspecified", "MGT179_DB_SAME_RECORD unspecified");
  assert.equal(d.base_rent_minor, null, "MGT179_DB_SAME_RECORD 月租 「—」");
  const typed = await add(manager, made, { label: "E", roomType: "shared_bath" });
  assert.equal(typed.state, "created", "MGT179_DB_SAME_RECORD manager may add");
  assert.equal((await roomsOf(made.unitId)).find(r => r.label === "E")?.room_type, "shared_bath", "MGT179_DB_SAME_RECORD chosen 房型 stored");
});

test("MGT179_DB_AFTER: R41's reader shows the new room as 待出租 in its 戶, counts it in line 1, and lists 補房型", async () => {
  const made = await property({ unitLabel: "3F" });
  await add(admin, made, { label: "D" });
  const page = await brandProperty(admin, made.propertyId, { v3: async () => true });
  assert.equal(page.state, "ready");
  if (page.state !== "ready") return;
  const row = page.rows.find(r => r.label === "D");
  assert.ok(row, "MGT179_DB_AFTER row present");
  assert.deepEqual([row!.kind, row!.unitId, row!.unitLabel, row!.leaseStatus, row!.status], ["room", made.unitId, "3F", null, "vacant"], "MGT179_DB_AFTER 待出租 in its 戶");
  assert.equal(page.rooms, 4, "MGT179_DB_AFTER 出租 {a}／{n} 間 counts it");
  assert.ok(row!.pending.includes("roomType"), "MGT179_DB_AFTER 補房型");
});

test("MGT179_DB_ROLE_REFUSED: P-ACC and P-MNT are refused by the server and nothing is written", async () => {
  const made = await property();
  for (const session of [accountant, maintenance])
    await assert.rejects(add(session, made), /errors\.forbidden/, `MGT179_DB_ROLE_REFUSED ${session.role}`);
  assert.deepEqual((await roomsOf(made.unitId)).map(r => r.label), ["A", "B", "C"], "MGT179_DB_ROLE_REFUSED nothing written");
});

test("MGT179_DB_IDOR: the 戶 is re-checked against the property and the org; another property's, another org's, a 整層 or an archived 戶 is a 404", async () => {
  const mine = await property(), other = await property();
  // Another property's 戶 under this property's id, and the reverse.
  await assert.rejects(add(admin, { propertyId: mine.propertyId, unitId: other.unitId }), /errors\.notFound/, "MGT179_DB_IDOR other property's 戶");
  // Another org's 戶, with its own property id.
  const foreign = (await db.query<{ id: string; property_id: string }>(`SELECT id::text, property_id::text FROM units WHERE org_id=$1 ORDER BY created_at LIMIT 1`, [ORG2_ID])).rows[0];
  assert.ok(foreign, "MGT179_DB_IDOR seed has an other-org 戶");
  await assert.rejects(add(admin, { propertyId: foreign.property_id, unitId: foreign.id }), /errors\.notFound/, "MGT179_DB_IDOR other org");
  // A 整層出租 戶 takes no room here.
  const whole = await property({ rentalMode: "whole_unit", rooms: [] });
  await assert.rejects(add(admin, whole), /errors\.notFound/, "MGT179_DB_IDOR 整層 戶");
  // An archived 戶, and a 戶 of an archived property.
  const archivedUnit = await property();
  await db.query(`UPDATE units SET archived_at=now() WHERE id=$1`, [archivedUnit.unitId]);
  await assert.rejects(add(admin, archivedUnit), /errors\.notFound/, "MGT179_DB_IDOR archived 戶");
  const archivedProperty = await property();
  await db.query(`UPDATE properties SET archived_at=now() WHERE id=$1`, [archivedProperty.propertyId]);
  await assert.rejects(add(admin, archivedProperty), /errors\.notFound/, "MGT179_DB_IDOR archived property");
  for (const unitId of [other.unitId, foreign.id, archivedUnit.unitId, archivedProperty.unitId])
    assert.equal((await roomsOf(unitId)).some(r => r.label === "D"), false, "MGT179_DB_IDOR nothing written");
  assert.deepEqual(await roomsOf(whole.unitId), [], "MGT179_DB_IDOR no room under a 整層 戶");
});

test("MGT179_DB_CAP_30: a 戶 with 30 active rooms takes no 31st; archiving one frees a place", async () => {
  const made = await property({ rooms: Array.from({ length: 30 }, (_, i) => `R${i + 1}`) });
  await assert.rejects(add(admin, made, { label: "R31" }), /errors\.generic/, "MGT179_DB_CAP_30 refused");
  assert.equal((await roomsOf(made.unitId)).length, 30, "MGT179_DB_CAP_30 nothing written");
  await db.query(`UPDATE rooms SET archived_at=now() WHERE unit_id=$1 AND label='R30'`, [made.unitId]);
  assert.equal((await add(admin, made, { label: "R31" })).state, "created", "MGT179_DB_CAP_30 archived rooms do not count");
});

test("MGT179_DB_ERRORS: 「請輸入房號。」 for an empty 房號; 「此房號已在使用。」 for a name in this 戶, archived rooms included", async () => {
  const made = await property();
  assert.deepEqual(await add(admin, made, { label: "  " }), { state: "invalid", errors: { label: "required" } }, "MGT179_DB_ERRORS required");
  assert.deepEqual(await add(admin, made, { label: " B " }), { state: "invalid", errors: { label: "taken" } }, "MGT179_DB_ERRORS taken");
  await db.query(`UPDATE rooms SET archived_at=now() WHERE unit_id=$1 AND label='C'`, [made.unitId]);
  assert.deepEqual(await add(admin, made, { label: "C" }), { state: "invalid", errors: { label: "taken" } }, "MGT179_DB_ERRORS archived name");
  // The same name in another 戶 is fine (MGT-178-AC1: two rooms named A in different 戶).
  const second = await createPropertyV3(admin, { name: "", existingPropertyId: made.propertyId, unitLabel: "5F", rentalMode: "by_room", rooms: ["X"],
    owner: { mode: "skip" }, submitToken: randomUUID() });
  assert.equal((await add(admin, second, { label: "A" })).state, "created", "MGT179_DB_ERRORS other 戶 may reuse a name");
  assert.deepEqual((await roomsOf(made.unitId)).map(r => r.label), ["A", "B", "C"], "MGT179_DB_ERRORS nothing written");
});

test("MGT179_DB_REPLAY: the same submit (token and payload) returns the first room and writes nothing more", async () => {
  const made = await property();
  const body = { label: "D", roomType: "studio", submitToken: randomUUID() };
  const first = await add(admin, made, body), again = await add(admin, made, body);
  assert.equal(first.state, "created");
  assert.equal(again.state, "created");
  if (first.state !== "created" || again.state !== "created") return;
  assert.deepEqual({ roomId: again.roomId, label: again.label, replay: again.replay }, { roomId: first.roomId, label: "D", replay: true }, "MGT179_DB_REPLAY");
  assert.equal((await roomsOf(made.unitId)).filter(r => r.label === "D").length, 1, "MGT179_DB_REPLAY one room");
  // Replay comes before the 30-room check, so a retry after the 30th room was written still succeeds.
  const full = await property({ rooms: Array.from({ length: 29 }, (_, i) => `R${i + 1}`) });
  const last = { label: "R30", submitToken: randomUUID() };
  assert.equal((await add(admin, full, last)).state, "created");
  const retry = await add(admin, full, last);
  assert.equal(retry.state === "created" && retry.replay, true, "MGT179_DB_REPLAY after the 30th room");
  // Another user's identical token is not a replay of this one.
  const other = await add(manager, made, body);
  assert.deepEqual(other, { state: "invalid", errors: { label: "taken" } }, "MGT179_DB_REPLAY per user");
});
