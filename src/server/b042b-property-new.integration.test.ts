// B-042b 新增物件: the brand_v3 create path against a disposable database (package r2 §2–§3; MGT-79-AC7, MGT-80-AC1…AC3,
// MGT-81-AC1/AC3/AC4, MGT-82-AC9; OQ-B042-07, OQ-B042-08). Each test names a unique failure token.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { createPropertyV3, listB042bOwners, type B042bInput } from "./b042b-property-new";
import { governCustomRole } from "./b017-custom-role-governance";
import { updateSpace, type SpaceInput } from "./portfolio";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
const admin: Session = { userId: USERS.admin, sessionId: randomUUID(), orgId: ORG_ID, liveOrgId: ORG_ID,
  environment: "live", kind: "staff", role: "admin", locale: "zh-TW", calendar: "gregorian", leaseId: null,
  email: "synthetic@example.test", name: "Synthetic" };

test.before(async () => {
  clone = await cloneTestDatabase(); db = new Client({ connectionString: clone.url }); await db.connect();
  await db.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 day')`, [admin.sessionId, admin.userId, randomUUID()]);
});
test.after(async () => { await db?.end(); await clone?.cleanup(); });

const input = (over: Partial<B042bInput> = {}): B042bInput => ({ name: `B042B ${randomUUID()}`, existingPropertyId: null, unitLabel: "",
  rentalMode: "whole_unit", rooms: [], owner: { mode: "skip" }, submitToken: randomUUID(), ...over });
const owners = async (propertyId: string) => (await db.query<{ id: string; is_primary: boolean }>(
  `SELECT owner_contact_id::text AS id, is_primary FROM property_owners WHERE property_id=$1 ORDER BY created_at`, [propertyId])).rows;
const units = async (propertyId: string) => (await db.query<{ id: string; label: string; rental_mode: string; floor: string | null }>(
  `SELECT id::text, label, rental_mode::text, floor FROM units WHERE property_id=$1 ORDER BY created_at, label`, [propertyId])).rows;
const ownerContact = async (orgId: string, archived = false) => (await db.query<{ id: string }>(
  `INSERT INTO contacts(org_id,is_owner,display_name,archived_at) VALUES($1,true,$2,$3) RETURNING id::text`,
  [orgId, `B042B owner ${randomUUID().slice(0, 8)}`, archived ? new Date() : null])).rows[0].id;
const count = async (sql: string, args: unknown[]) => Number((await db.query<{ n: string }>(sql, args)).rows[0].n);

test("B042B_ROOM_TYPE_UNSPECIFIED: 分房 creates N rooms with the chip labels and room_type 'unspecified', no address or floor", async () => {
  const made = await createPropertyV3(admin, input({ rentalMode: "by_room", unitLabel: "3F", rooms: ["房間 A", "房間 B", "房間 C"] }));
  const [unit] = await units(made.propertyId);
  assert.equal(unit.label, "3F", "B042B_ROOM_TYPE_UNSPECIFIED unit label");
  assert.equal(unit.rental_mode, "by_room");
  assert.equal(unit.floor, null, "B042B_ROOM_TYPE_UNSPECIFIED floor is not asked");
  const rooms = (await db.query<{ label: string; room_type: string }>(`SELECT label, room_type::text FROM rooms WHERE unit_id=$1 ORDER BY label`, [unit.id])).rows;
  assert.deepEqual(rooms, [{ label: "房間 A", room_type: "unspecified" }, { label: "房間 B", room_type: "unspecified" }, { label: "房間 C", room_type: "unspecified" }],
    "B042B_ROOM_TYPE_UNSPECIFIED");
  const property = (await db.query<{ address: Record<string, unknown>; address_display: string | null }>(`SELECT address, address_display FROM properties WHERE id=$1`, [made.propertyId])).rows[0];
  assert.equal(property.address_display, null, "B042B_ROOM_TYPE_UNSPECIFIED no address at create (MGT-90-AC1)");
  assert.equal(property.address.street, undefined);
});

test("B042B_OWNER_SKIP: 先跳過 creates the property with no owner link", async () => {
  const made = await createPropertyV3(admin, input({ owner: { mode: "skip" } }));
  assert.deepEqual(await owners(made.propertyId), [], "B042B_OWNER_SKIP");
  assert.equal((await units(made.propertyId)).length, 1, "B042B_OWNER_SKIP unit still created");
});

test("B042B_EXISTING_OWNER_LINKED: 選現有屋主 links that owner as primary", async () => {
  const ownerId = await ownerContact(ORG_ID);
  const made = await createPropertyV3(admin, input({ owner: { mode: "existing", id: ownerId } }));
  assert.deepEqual(await owners(made.propertyId), [{ id: ownerId, is_primary: true }], "B042B_EXISTING_OWNER_LINKED");
});

test("B042B_NEW_OWNER_NAME_ONLY: 新增屋主 with only a name creates an owner contact and links it", async () => {
  const name = `B042B new ${randomUUID().slice(0, 8)}`;
  const made = await createPropertyV3(admin, input({ owner: { mode: "new", name, phone: "", email: "" } }));
  const linked = await owners(made.propertyId);
  assert.equal(linked.length, 1, "B042B_NEW_OWNER_NAME_ONLY");
  const contact = (await db.query<{ display_name: string; is_owner: boolean; org_id: string }>(`SELECT display_name, is_owner, org_id::text FROM contacts WHERE id=$1`, [linked[0].id])).rows[0];
  assert.deepEqual(contact, { display_name: name, is_owner: true, org_id: ORG_ID }, "B042B_NEW_OWNER_NAME_ONLY");
});

test("a second owner with the same name can be added, and the list tells the two apart", async () => {
  const name = `B042B same ${randomUUID().slice(0, 8)}`, stamp = randomUUID().slice(0, 8);
  const add = (property: string, phone = "") => createPropertyV3(admin, input({ name: `${property} ${stamp}`, owner: { mode: "new", name, phone, email: "" } }));
  const first = await add("A", "0912345678");
  const [owner] = await owners(first.propertyId);
  for (const property of ["B", "C"]) await createPropertyV3(admin, input({ name: `${property} ${stamp}`, owner: { mode: "existing", id: owner.id } }));
  const second = await add("D");
  const [other] = await owners(second.propertyId);
  assert.notEqual(other.id, owner.id);
  // D's owner was replaced, and E is archived: neither counts any more.
  await db.query("UPDATE property_owners SET is_primary=false WHERE property_id=$1", [second.propertyId]);
  const archived = await createPropertyV3(admin, input({ name: `E ${stamp}`, owner: { mode: "existing", id: owner.id } }));
  await db.query("UPDATE properties SET archived_at=now() WHERE id=$1", [archived.propertyId]);
  await ownerContact(ORG2_ID);
  await ownerContact(ORG_ID, true);
  const listed = await listB042bOwners(admin);
  assert.deepEqual(listed.filter((item) => item.name === name).sort((a, b) => b.propertyCount - a.propertyCount), [
    { id: owner.id, name, phoneTail: "678", properties: [`A ${stamp}`, `B ${stamp}`], propertyCount: 3 },
    { id: other.id, name, phoneTail: null, properties: [], propertyCount: 0 },
  ]);
  const active = (await db.query<{ id: string }>("SELECT id::text FROM contacts WHERE org_id=$1 AND is_owner AND archived_at IS NULL", [ORG_ID])).rows;
  assert.deepEqual(listed.map((item) => item.id).sort(), active.map((item) => item.id).sort());
});

test("B042B_FOREIGN_OWNER_REJECTED: another org's owner or an archived owner is refused and nothing is written", async () => {
  for (const ownerId of [await ownerContact(ORG2_ID), await ownerContact(ORG_ID, true)]) {
    const name = `B042B foreign ${randomUUID()}`;
    const before = await count(`SELECT count(*) AS n FROM units WHERE org_id=$1`, [ORG_ID]);
    await assert.rejects(createPropertyV3(admin, input({ name, rentalMode: "by_room", rooms: ["房間 A"], owner: { mode: "existing", id: ownerId } })),
      /errors\./, "B042B_FOREIGN_OWNER_REJECTED");
    assert.equal(await count(`SELECT count(*) AS n FROM properties WHERE org_id=$1 AND name=$2`, [ORG_ID, name]), 0, "B042B_FOREIGN_OWNER_REJECTED property");
    assert.equal(await count(`SELECT count(*) AS n FROM units WHERE org_id=$1`, [ORG_ID]), before, "B042B_FOREIGN_OWNER_REJECTED unit");
    assert.equal(await count(`SELECT count(*) AS n FROM property_owners WHERE owner_contact_id=$1`, [ownerId]), 0, "B042B_FOREIGN_OWNER_REJECTED link");
  }
});

test("B042B_INHERIT_OWNER: a 戶 added to a property with an owner inherits it and ignores the step-2 payload", async () => {
  const ownerId = await ownerContact(ORG_ID);
  const first = await createPropertyV3(admin, input({ owner: { mode: "existing", id: ownerId } }));
  const other = await ownerContact(ORG_ID);
  const added = await createPropertyV3(admin, input({ name: "", existingPropertyId: first.propertyId, unitLabel: "5F", rentalMode: "whole_unit",
    owner: { mode: "existing", id: other } }));
  assert.equal(added.propertyId, first.propertyId, "B042B_INHERIT_OWNER same property");
  assert.deepEqual((await units(first.propertyId)).map(u => u.label).sort(), ["5F", "整戶"], "B042B_INHERIT_OWNER second 戶");
  assert.deepEqual(await owners(first.propertyId), [{ id: ownerId, is_primary: true }], "B042B_INHERIT_OWNER");
});

test("B042B_NO_OWNER_ASKS_STEP2: a 戶 added to a property with no owner links the step-2 choice to the property", async () => {
  const first = await createPropertyV3(admin, input({ owner: { mode: "skip" } }));
  const ownerId = await ownerContact(ORG_ID);
  await createPropertyV3(admin, input({ name: "", existingPropertyId: first.propertyId, rentalMode: "whole_unit", owner: { mode: "existing", id: ownerId } }));
  assert.deepEqual(await owners(first.propertyId), [{ id: ownerId, is_primary: true }], "B042B_NO_OWNER_ASKS_STEP2");
});

test("B042B_LABEL_RULES: blank 單位號碼 is 整戶 (整層, suffixed on a clash) or the property name (分房)", async () => {
  const name = `B042B label ${randomUUID().slice(0, 8)}`;
  const whole = await createPropertyV3(admin, input({ name, rentalMode: "whole_unit" }));
  await createPropertyV3(admin, input({ name: "", existingPropertyId: whole.propertyId, rentalMode: "whole_unit" }));
  await createPropertyV3(admin, input({ name: "", existingPropertyId: whole.propertyId, rentalMode: "by_room", rooms: ["房間 A"] }));
  assert.deepEqual((await units(whole.propertyId)).map(u => u.label).sort(), [name, "整戶", "整戶-2"].sort(), "B042B_LABEL_RULES");
  const byRoom = await createPropertyV3(admin, input({ name: `${name} rooms`, rentalMode: "by_room", rooms: ["房間 A", "房間 B"] }));
  assert.deepEqual((await units(byRoom.propertyId)).map(u => u.label), [`${name} rooms`], "B042B_LABEL_RULES 分房");
});

test("B042B_SUBMIT_REPLAY: the same submit token and payload returns the first create and writes nothing more", async () => {
  const ownerName = `B042B replay ${randomUUID().slice(0, 8)}`;
  const body = input({ rentalMode: "by_room", rooms: ["房間 A", "房間 B"], owner: { mode: "new", name: ownerName, phone: "", email: "" } });
  const first = await createPropertyV3(admin, body);
  const again = await createPropertyV3(admin, body);
  assert.deepEqual({ propertyId: again.propertyId, unitId: again.unitId, replay: again.replay }, { propertyId: first.propertyId, unitId: first.unitId, replay: true }, "B042B_SUBMIT_REPLAY");
  assert.equal(await count(`SELECT count(*) AS n FROM properties WHERE org_id=$1 AND name=$2`, [ORG_ID, body.name]), 1, "B042B_SUBMIT_REPLAY property");
  assert.equal(await count(`SELECT count(*) AS n FROM contacts WHERE org_id=$1 AND display_name=$2`, [ORG_ID, ownerName]), 1, "B042B_SUBMIT_REPLAY owner");
  assert.equal(await count(`SELECT count(*) AS n FROM rooms r JOIN units u ON u.id=r.unit_id WHERE u.property_id=$1`, [first.propertyId]), 2, "B042B_SUBMIT_REPLAY rooms");
  // An added 戶 replays the same way.
  const add = input({ name: "", existingPropertyId: first.propertyId, rentalMode: "whole_unit" });
  const a1 = await createPropertyV3(admin, add), a2 = await createPropertyV3(admin, add);
  assert.equal(a2.unitId, a1.unitId, "B042B_SUBMIT_REPLAY added 戶");
  assert.equal((await units(first.propertyId)).length, 2, "B042B_SUBMIT_REPLAY added 戶 once");
});

test("B042B_ROLES_AND_INPUT: accountants are refused; a missing rental mode or bad room count writes nothing", async () => {
  const accountant: Session = { ...admin, userId: USERS.accountant, role: "accountant", sessionId: randomUUID() };
  await db.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 day')`, [accountant.sessionId, accountant.userId, randomUUID()]);
  const name = `B042B roles ${randomUUID()}`;
  await assert.rejects(createPropertyV3(accountant, input({ name })), /errors\.forbidden/, "B042B_ROLES_AND_INPUT accountant");
  await assert.rejects(createPropertyV3(admin, input({ name, rentalMode: "" })), /errors\.required/, "B042B_ROLES_AND_INPUT mode");
  await assert.rejects(createPropertyV3(admin, input({ name, rentalMode: "by_room", rooms: [] })), /errors\.required/, "B042B_ROLES_AND_INPUT rooms");
  await assert.rejects(createPropertyV3(admin, input({ name, rentalMode: "by_room", rooms: Array.from({ length: 31 }, (_, i) => `R${i}`) })), /errors\.required/);
  // A real other-org property and a real archived property of this org are both 404s for an added 戶.
  const foreign = (await db.query<{ id: string }>(`SELECT id::text FROM properties WHERE org_id=$1 AND archived_at IS NULL ORDER BY created_at LIMIT 1`, [ORG2_ID])).rows[0];
  assert.ok(foreign, "B042B_ROLES_AND_INPUT seed has an other-org property");
  const archived = await createPropertyV3(admin, input());
  await db.query(`UPDATE properties SET archived_at=now() WHERE id=$1`, [archived.propertyId]);
  for (const id of [foreign.id, archived.propertyId]) {
    const before = await count(`SELECT count(*) AS n FROM units WHERE property_id=$1`, [id]);
    await assert.rejects(createPropertyV3(admin, input({ name: "", existingPropertyId: id })), /errors\.notFound/, "B042B_ROLES_AND_INPUT foreign or archived property");
    assert.equal(await count(`SELECT count(*) AS n FROM units WHERE property_id=$1`, [id]), before, "B042B_ROLES_AND_INPUT no 戶 added");
  }
  assert.equal(await count(`SELECT count(*) AS n FROM properties WHERE name=$1`, [name]), 0, "B042B_ROLES_AND_INPUT nothing written");
});

test("B042B_OWNER_BECOMES_PRIMARY: when the old primary owner is archived or ended, the step-2 choice becomes the primary owner", async () => {
  for (const retire of ["archive", "end"] as const) {
    const oldOwner = await ownerContact(ORG_ID);
    const made = await createPropertyV3(admin, input({ owner: { mode: "existing", id: oldOwner } }));
    if (retire === "archive") await db.query(`UPDATE contacts SET archived_at=now() WHERE id=$1`, [oldOwner]);
    else await db.query(`UPDATE property_owners SET effective_from=(now() AT TIME ZONE 'Asia/Taipei')::date-10, effective_to=(now() AT TIME ZONE 'Asia/Taipei')::date-1 WHERE property_id=$1`, [made.propertyId]);
    const chosen = await ownerContact(ORG_ID);
    await createPropertyV3(admin, input({ name: "", existingPropertyId: made.propertyId, owner: { mode: "existing", id: chosen } }));
    const current = (await db.query<{ id: string }>(
      `SELECT owner_contact_id::text AS id FROM property_owners
        WHERE property_id=$1 AND is_primary AND effective_from<=(now() AT TIME ZONE 'Asia/Taipei')::date AND (effective_to IS NULL OR effective_to>=(now() AT TIME ZONE 'Asia/Taipei')::date)`, [made.propertyId])).rows;
    assert.deepEqual(current, [{ id: chosen }], `B042B_OWNER_BECOMES_PRIMARY (${retire})`);
    assert.equal(await count(`SELECT count(*) AS n FROM property_owners WHERE property_id=$1 AND is_primary`, [made.propertyId]), 1, `B042B_OWNER_BECOMES_PRIMARY one primary (${retire})`);
  }
});

const roomEdit = async (roomId: string, over: Partial<SpaceInput>) => {
  const row = (await db.query<{ property_id: string; floor: string; label: string }>(
    `SELECT u.property_id::text, u.label AS floor, r.label FROM rooms r JOIN units u ON u.id=r.unit_id WHERE r.id=$1`, [roomId])).rows[0];
  const base: SpaceInput = { propertyId: row.property_id, ownerContactId: "", kind: "room", floor: row.floor, roomLabel: row.label, roomType: "",
    area: null, rentMajor: 9000, electricityMethod: "submeter", ratePerKwh: null, rateCapReason: "", taipowerKwh: null, taipowerAmountMajor: null, notes: "" };
  return updateSpace(admin, "room", roomId, { ...base, ...over });
};
const roomOf = async (propertyId: string) => (await db.query<{ id: string; room_type: string; base_rent_minor: string }>(
  `SELECT r.id::text, r.room_type::text, r.base_rent_minor::text FROM rooms r JOIN units u ON u.id=r.unit_id WHERE u.property_id=$1 ORDER BY r.label LIMIT 1`, [propertyId])).rows[0];

test("B042B_EDIT_KEEPS_EMPTY: a rent-only edit of a B-042b room saves and leaves 房型 and 屋主 empty", async () => {
  const made = await createPropertyV3(admin, input({ rentalMode: "by_room", rooms: ["房間 A"], owner: { mode: "skip" } }));
  const room = await roomOf(made.propertyId);
  await roomEdit(room.id, { rentMajor: 12000 });
  const after = await roomOf(made.propertyId);
  assert.deepEqual([after.room_type, after.base_rent_minor !== room.base_rent_minor], ["unspecified", true], "B042B_EDIT_KEEPS_EMPTY");
  assert.deepEqual(await owners(made.propertyId), [], "B042B_EDIT_KEEPS_EMPTY no owner linked");
  // Picking values still works and is validated as today.
  await assert.rejects(roomEdit(room.id, { roomType: "palace" }), /errors\.required/, "B042B_EDIT_KEEPS_EMPTY a picked 房型 is validated");
  await roomEdit(room.id, { roomType: "suite" });
  assert.equal((await roomOf(made.propertyId)).room_type, "suite", "B042B_EDIT_KEEPS_EMPTY picked 房型 saved");
});

test("B042B_EDIT_LEGACY_STILL_REQUIRED: a room with a 房型, or a property with an owner, cannot be blanked on edit", async () => {
  const ownerId = await ownerContact(ORG_ID);
  const made = await createPropertyV3(admin, input({ rentalMode: "by_room", rooms: ["房間 A"], owner: { mode: "existing", id: ownerId } }));
  const room = await roomOf(made.propertyId);
  await db.query(`UPDATE rooms SET room_type='shared_bath' WHERE id=$1`, [room.id]);
  await assert.rejects(roomEdit(room.id, { ownerContactId: ownerId, roomType: "" }), /errors\.required/, "B042B_EDIT_LEGACY_STILL_REQUIRED 房型");
  await assert.rejects(roomEdit(room.id, { ownerContactId: ownerId, roomType: "unspecified" }), /errors\.required/, "B042B_EDIT_LEGACY_STILL_REQUIRED explicit unspecified");
  await assert.rejects(roomEdit(room.id, { ownerContactId: "", roomType: "shared_bath" }), /errors\.required/, "B042B_EDIT_LEGACY_STILL_REQUIRED 屋主");
  const after = await roomOf(made.propertyId);
  assert.deepEqual([after.room_type, after.base_rent_minor], ["shared_bath", room.base_rent_minor], "B042B_EDIT_LEGACY_STILL_REQUIRED nothing written");
  assert.deepEqual(await owners(made.propertyId), [{ id: ownerId, is_primary: true }]);
});

test("B042B_REPICK_ENDED_OWNER_ONE_PRIMARY: re-picking the owner whose own link ended leaves exactly one primary row, the current one", async () => {
  const ownerId = await ownerContact(ORG_ID);
  const made = await createPropertyV3(admin, input({ owner: { mode: "existing", id: ownerId } }));
  await db.query(`UPDATE property_owners SET effective_from=(now() AT TIME ZONE 'Asia/Taipei')::date-10, effective_to=(now() AT TIME ZONE 'Asia/Taipei')::date-1 WHERE property_id=$1`, [made.propertyId]);
  await createPropertyV3(admin, input({ name: "", existingPropertyId: made.propertyId, owner: { mode: "existing", id: ownerId } }));
  const primaries = (await db.query<{ id: string; current: boolean }>(
    `SELECT owner_contact_id::text AS id, (effective_from<=(now() AT TIME ZONE 'Asia/Taipei')::date AND (effective_to IS NULL OR effective_to>=(now() AT TIME ZONE 'Asia/Taipei')::date)) AS current
       FROM property_owners WHERE property_id=$1 AND is_primary`, [made.propertyId])).rows;
  assert.deepEqual(primaries, [{ id: ownerId, current: true }], "B042B_REPICK_ENDED_OWNER_ONE_PRIMARY");
});

test("a role without contact access gets the owner list without phone digits", async () => {
  const name = `B042B contact ${randomUUID().slice(0, 8)}`;
  await createPropertyV3(admin, input({ owner: { mode: "new", name, phone: "0912345678", email: "" } }));
  const manager: Session = { ...admin, userId: USERS.manager, sessionId: randomUUID(), role: "manager" };
  await db.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 day')`, [manager.sessionId, manager.userId, randomUUID()]);
  const phone = async () => (await listB042bOwners(manager)).find((owner) => owner.name === name);
  assert.equal((await phone())?.phoneTail, "678");
  const saved = process.env.CUSTOM_ROLES_ORG_ALLOWLIST;
  process.env.CUSTOM_ROLES_ORG_ALLOWLIST = JSON.stringify([ORG_ID]);
  try {
    await db.query(`INSERT INTO platform_settings(key,value) VALUES('custom_roles',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [ORG_ID]);
    await db.query(`UPDATE organizations SET feature_flags=feature_flags || '{"custom_roles":true}'::jsonb WHERE id=$1`, [ORG_ID]);
    const role = await governCustomRole(admin, { operation: "create", grants: ["props.view", "props.edit"], requestId: randomUUID() });
    assert.ok(role.roleId);
    const memberId = (await db.query<{ id: string }>("SELECT id::text FROM org_members WHERE org_id=$1 AND user_id=$2", [ORG_ID, manager.userId])).rows[0].id;
    await governCustomRole(admin, { operation: "assign", roleId: role.roleId, memberId, requestId: randomUUID() });
    const owner = await phone();
    assert.ok(owner);
    assert.equal("phoneTail" in owner, false);
    assert.equal(owner.propertyCount, 1);
  } finally {
    if (saved === undefined) delete process.env.CUSTOM_ROLES_ORG_ALLOWLIST; else process.env.CUSTOM_ROLES_ORG_ALLOWLIST = saved;
  }
});
