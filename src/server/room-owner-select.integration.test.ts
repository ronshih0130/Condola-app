/** Audit R-2 (prop-audit-1214 §5): the room/unit page's 屋主 select must
 * preselect the property's current owner even after that owner contact was
 * archived, stay firm-scoped, and an unchanged save must not change the owner.
 * The property edit page (/m/properties/{id}/edit) shares the same select and save rule.
 * Disposable DB only. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { FlowError } from "./errors";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { updateOwner, updateProperty, updateSpace, type SpaceInput } from "./portfolio";
import { listOwners, propertyEditor, spaceEditor } from "./queries";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import type { Session } from "./types";

let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
let session: Session;

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  await resetAndSeed();
  const sessionId = randomUUID();
  await db.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at)
    VALUES ($1,$2,$3,clock_timestamp()+interval '1 hour')`, [sessionId, USERS.admin, randomUUID()]);
  session = { userId: USERS.admin, sessionId, orgId: ORG_ID, liveOrgId: ORG_ID,
    kind: "staff", role: "admin", environment: "live", locale: "zh-TW", calendar: "gregorian",
    leaseId: null, name: "Synthetic", email: "" };
});

test.after(async () => {
  await db?.end();
  await clone?.cleanup();
});

async function id(sql: string, params: unknown[]) {
  return (await db.query<{ id: string }>(sql, params)).rows[0].id;
}
const property = (org: string, name: string) => id(`INSERT INTO properties(org_id,name,country_code,currency,timezone)
  VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text`, [org, name]);
const owner = (org: string, name: string) => id(`INSERT INTO contacts(org_id,is_owner,display_name)
  VALUES($1,true,$2) RETURNING id::text`, [org, name]);
const link = (org: string, prop: string, contact: string) => db.query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,is_primary)
  VALUES($1,$2,$3,true)`, [org, prop, contact]);
async function links(prop: string) {
  return (await db.query<{ owner: string; primary: boolean }>(`SELECT owner_contact_id::text AS owner, is_primary AS primary
    FROM property_owners WHERE property_id=$1 ORDER BY owner_contact_id`, [prop])).rows;
}

test("R2 room/unit owner select keeps the property's archived current owner and an unchanged save keeps it", async () => {
  const tag = randomUUID().slice(0, 8);
  const prop = await property(ORG_ID, `R2 property ${tag}`);
  const current = await owner(ORG_ID, `R2 current owner ${tag}`);
  await link(ORG_ID, prop, current);
  const whole = await id(`INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'W1','whole_unit') RETURNING id::text`, [ORG_ID, prop]);
  const byRoom = await id(`INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'R1','by_room') RETURNING id::text`, [ORG_ID, prop]);
  const room = await id(`INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,'A') RETURNING id::text`, [ORG_ID, byRoom]);
  // Many active owners in the firm (the audit saw ~80 options), none of them this property's owner.
  for (let n = 0; n < 85; n++) await owner(ORG_ID, `R2 other owner ${tag} ${String(n).padStart(2, "0")}`);
  // Another property's archived owner and another firm's owner must never be offered.
  const otherProp = await property(ORG_ID, `R2 other property ${tag}`);
  const otherArchived = await owner(ORG_ID, `R2 other archived ${tag}`);
  await link(ORG_ID, otherProp, otherArchived);
  const foreign = await owner(ORG2_ID, `R2 foreign owner ${tag}`);
  // The staging shape: the owner contact was archived while the property and its link stayed live.
  await db.query(`UPDATE contacts SET archived_at=clock_timestamp() WHERE id=ANY($1::uuid[])`, [[current, otherArchived]]);
  const before = await links(prop);
  assert.deepEqual(before, [{ owner: current, primary: true }]);

  for (const [kind, spaceId, floor] of [["whole_unit", whole, "W1"], ["room", room, "R1"]] as const) {
    const space = await spaceEditor(session, kind, spaceId);
    assert.ok(space, `${kind} editor`);
    assert.equal(space.ownerContactId, current, `${kind} editor reads the property's primary owner`);
    const options = await listOwners(session, space.propertyId);
    assert.ok(options.some((option) => option.id === current),
      `R2_ROOM_OWNER_NOT_PRESELECTED: ${kind} owner options lack the property's current owner`);
    assert.ok(!options.some((option) => option.id === foreign), `R2_ROOM_OWNER_FOREIGN_FIRM: ${kind}`);
    assert.ok(!options.some((option) => option.id === otherArchived), `R2_ROOM_OWNER_OTHER_ARCHIVED: ${kind}`);

    const input: SpaceInput = { propertyId: space.propertyId, ownerContactId: space.ownerContactId ?? "", kind, floor,
      roomLabel: kind === "room" ? "A" : "", roomType: kind === "room" ? "suite" : "", area: null, rentMajor: 100,
      electricityMethod: "shared", ratePerKwh: null, rateCapReason: "", taipowerKwh: null, taipowerAmountMajor: null, notes: "" };
    await assert.doesNotReject(() => updateSpace(session, kind, spaceId, input),
      `R2_ROOM_OWNER_UNCHANGED_SAVE_REJECTED: ${kind}`);
    assert.deepEqual(await links(prop), before, `R2_ROOM_OWNER_SAVE_CHANGED: ${kind}`);

    // A client-supplied owner from another firm is still refused and writes nothing.
    await assert.rejects(() => updateSpace(session, kind, spaceId, { ...input, ownerContactId: foreign }),
      (error) => error instanceof FlowError && error.key === "errors.required");
    // So is another property's archived owner.
    await assert.rejects(() => updateSpace(session, kind, spaceId, { ...input, ownerContactId: otherArchived }),
      (error) => error instanceof FlowError && error.key === "errors.required");
    assert.deepEqual(await links(prop), before, `R2_ROOM_OWNER_FOREIGN_WRITE: ${kind}`);
  }

  // Both room-page loaders must scope the owner list to the space's property.
  for (const page of ["src/app/m/units/whole/[id]/page.tsx", "src/app/m/units/room/[id]/page.tsx"]) {
    assert.match(readFileSync(page, "utf8"), /listOwners\(session, space\.propertyId\)/,
      `R2_ROOM_OWNER_NOT_PRESELECTED: ${page} loads owners without the property`);
  }

  // The property edit page (/m/properties/{id}/edit) has the same select and save.
  const editor = await propertyEditor(session, prop);
  assert.ok(editor, "property editor");
  assert.equal(editor.owner_contact_id, current, "property editor reads the primary owner");
  const propertyOptions = await listOwners(session, prop);
  assert.ok(propertyOptions.some((option) => option.id === current),
    "R2_PROPERTY_OWNER_NOT_PRESELECTED: property owner options lack the current owner");
  assert.ok(!propertyOptions.some((option) => option.id === foreign || option.id === otherArchived), "R2_PROPERTY_OWNER_SCOPE");
  assert.match(readFileSync("src/app/m/properties/[id]/edit/page.tsx", "utf8"), /listOwners\(session, id\)/,
    "R2_PROPERTY_OWNER_NOT_PRESELECTED: property edit page loads owners without the property");
  const propertyInput = { name: `R2 property ${tag}`, city: "", district: "", street: "R2 street", ownerContactId: current,
    electricity: { serial: "", split: "", bill: "", usage: "", rate: "" } };
  await assert.doesNotReject(() => updateProperty(session, prop, propertyInput), "R2_PROPERTY_OWNER_UNCHANGED_SAVE_REJECTED");
  assert.deepEqual(await links(prop), before, "R2_PROPERTY_OWNER_SAVE_CHANGED");
  for (const bad of [foreign, otherArchived]) {
    await assert.rejects(() => updateProperty(session, prop, { ...propertyInput, ownerContactId: bad }),
      (error) => error instanceof FlowError && error.key === "errors.required");
  }
  assert.deepEqual(await links(prop), before, "R2_PROPERTY_OWNER_FOREIGN_WRITE");
});

test("R2 another owner is refused while the property has one, from the space and the property form (CoS 12/22)", async () => {
  const tag = randomUUID().slice(0, 8);
  const prop = await property(ORG_ID, `R2 positive ${tag}`);
  const first = await owner(ORG_ID, `R2 first owner ${tag}`);
  await link(ORG_ID, prop, first);
  const whole = await id(`INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'W1','whole_unit') RETURNING id::text`, [ORG_ID, prop]);
  const second = await owner(ORG_ID, `R2 second owner ${tag}`);
  const third = await owner(ORG_ID, `R2 third owner ${tag}`);
  const input: SpaceInput = { propertyId: prop, ownerContactId: second, kind: "whole_unit", floor: "W1", roomLabel: "", roomType: "",
    area: null, rentMajor: 100, electricityMethod: "shared", ratePerKwh: null, rateCapReason: "", taipowerKwh: null,
    taipowerAmountMajor: null, notes: "" };
  const refused = (error: unknown) => error instanceof FlowError && error.key === "errors.ownerReplace";
  const toProperty = (ownerContactId: string) => updateProperty(session, prop, { name: `R2 positive ${tag}`, city: "", district: "", street: "R2 street",
    ownerContactId, electricity: { serial: "", split: "", bill: "", usage: "", rate: "" } });
  const before = await links(prop);
  await assert.rejects(() => updateSpace(session, "whole_unit", whole, input), refused);
  await assert.rejects(() => toProperty(third), refused);
  assert.deepEqual(await links(prop), before, "a refusal leaves the owner and the primary mark as they were");
  // An owner who was archived, or whose time ended, doesn't stop the next one.
  await db.query(`UPDATE property_owners SET effective_from=current_date-30, effective_to=current_date-1 WHERE property_id=$1`, [prop]);
  await toProperty(third);
  assert.ok((await links(prop)).some((row) => row.owner === third && row.primary));
});

test("R2 the archived exemption covers only the current primary owner, never an archived co-owner", async () => {
  const tag = randomUUID().slice(0, 8);
  const coLink = (prop: string, contact: string) => db.query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,is_primary)
    VALUES($1,$2,$3,false)`, [ORG_ID, prop, contact]);
  const spaceInput = (prop: string, ownerContactId: string): SpaceInput => ({ propertyId: prop, ownerContactId, kind: "whole_unit",
    floor: "W1", roomLabel: "", roomType: "", area: null, rentMajor: 100, electricityMethod: "shared", ratePerKwh: null,
    rateCapReason: "", taipowerKwh: null, taipowerAmountMajor: null, notes: "" });
  const propertyInput = (name: string, ownerContactId: string) => ({ name, city: "", district: "", street: "R2 street", ownerContactId,
    electricity: { serial: "", split: "", bill: "", usage: "", rate: "" } });
  const sorted = (rows: { owner: string; primary: boolean }[]) => rows.sort((a, b) => (a.owner < b.owner ? -1 : 1));

  // Archived primary plus an archived co-owner: only the primary is listed and kept.
  const prop = await property(ORG_ID, `R2 coowner ${tag}`);
  const primary = await owner(ORG_ID, `R2 primary ${tag}`);
  const archivedCo = await owner(ORG_ID, `R2 archived co-owner ${tag}`);
  await link(ORG_ID, prop, primary);
  await coLink(prop, archivedCo);
  const whole = await id(`INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'W1','whole_unit') RETURNING id::text`, [ORG_ID, prop]);
  await db.query(`UPDATE contacts SET archived_at=clock_timestamp() WHERE id=ANY($1::uuid[])`, [[primary, archivedCo]]);
  const before = await links(prop);
  assert.deepEqual(before, sorted([{ owner: primary, primary: true }, { owner: archivedCo, primary: false }]));
  const options = await listOwners(session, prop);
  assert.ok(options.some((option) => option.id === primary), "R2_ARCHIVED_PRIMARY_NOT_LISTED");
  assert.ok(!options.some((option) => option.id === archivedCo), "R2_ARCHIVED_COOWNER_LISTED");
  await assert.doesNotReject(() => updateSpace(session, "whole_unit", whole, spaceInput(prop, primary)), "R2_ARCHIVED_PRIMARY_SPACE_REJECTED");
  await assert.doesNotReject(() => updateProperty(session, prop, propertyInput(`R2 coowner ${tag}`, primary)), "R2_ARCHIVED_PRIMARY_PROPERTY_REJECTED");
  assert.deepEqual(await links(prop), before, "R2_ARCHIVED_PRIMARY_SAVE_CHANGED");
  await assert.rejects(() => updateSpace(session, "whole_unit", whole, spaceInput(prop, archivedCo)),
    (error) => error instanceof FlowError && error.key === "errors.required", "R2_ARCHIVED_COOWNER_SPACE_ACCEPTED");
  assert.deepEqual(await links(prop), before, "R2_ARCHIVED_COOWNER_SPACE_WRITE");
  await assert.rejects(() => updateProperty(session, prop, propertyInput(`R2 coowner ${tag}`, archivedCo)),
    (error) => error instanceof FlowError && error.key === "errors.required", "R2_ARCHIVED_COOWNER_PROPERTY_ACCEPTED");
  assert.deepEqual(await links(prop), before, "R2_ARCHIVED_COOWNER_PROPERTY_WRITE");

  // An already-linked active co-owner is allowed as on base and can be promoted to primary.
  const prop2 = await property(ORG_ID, `R2 promote ${tag}`);
  const first = await owner(ORG_ID, `R2 promote first ${tag}`);
  const activeCo = await owner(ORG_ID, `R2 active co-owner ${tag}`);
  await link(ORG_ID, prop2, first);
  await coLink(prop2, activeCo);
  const whole2 = await id(`INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'W1','whole_unit') RETURNING id::text`, [ORG_ID, prop2]);
  const before2 = await links(prop2);
  await assert.doesNotReject(() => updateSpace(session, "whole_unit", whole2, spaceInput(prop2, activeCo)), "R2_ACTIVE_COOWNER_SPACE_REJECTED");
  assert.deepEqual(await links(prop2), before2, "R2_ACTIVE_COOWNER_SPACE_WRITE");
  await updateProperty(session, prop2, propertyInput(`R2 promote ${tag}`, activeCo));
  assert.deepEqual(await links(prop2), sorted([{ owner: first, primary: false }, { owner: activeCo, primary: true }]),
    "R2_ACTIVE_COOWNER_NOT_PROMOTED");
});

test("the owner page removes only a property it showed and the person unticked (CoS 12/22)", async () => {
  const tag = randomUUID().slice(0, 8), email = `links-${tag}@example.test`;
  const me = await owner(ORG_ID, `Links ${tag}`), other = await owner(ORG_ID, `Links other ${tag}`);
  await db.query(`UPDATE contacts SET email=$2 WHERE id=$1`, [me, email]);
  const [shown, archived, later, taken, let_] = [await property(ORG_ID, `L1 ${tag}`), await property(ORG_ID, `L2 ${tag}`),
    await property(ORG_ID, `L3 ${tag}`), await property(ORG_ID, `L4 ${tag}`), await property(ORG_ID, `L5 ${tag}`)];
  for (const p of [shown, archived, later, let_]) await link(ORG_ID, p, me);
  await link(ORG_ID, taken, other);
  await db.query(`UPDATE properties SET archived_at=clock_timestamp() WHERE id=$1`, [archived]);
  await db.query(`INSERT INTO expenses(org_id,property_id,category,description,amount_minor,currency,incurred_on,paid_by,bill_to) VALUES($1,$2,'other','Synthetic',100,'TWD',current_date,'manager_firm','owner')`, [ORG_ID, let_]);
  const mine = async () => (await db.query<{ id: string }>(`SELECT property_id::text id FROM property_owners WHERE owner_contact_id=$1 ORDER BY 1`, [me])).rows.map(r => r.id);
  const save = (propertyIds: string[], shownPropertyIds?: string[]) =>
    updateOwner(session, me, { name: `Links ${tag}`, email, phone: "", propertyIds, ...(shownPropertyIds ? { shownPropertyIds } : {}) });
  const all = [shown, archived, later, let_].sort();
  // The page showed two of them ticked; the archived one and one linked since were not on it.
  await save([shown, let_], [shown, let_]);
  assert.deepEqual(await mine(), all, "saving a phone number keeps every link");
  await save([]);
  assert.deepEqual(await mine(), all, "a form without the shown list removes nothing");
  const refused = (error: unknown) => error instanceof FlowError && error.key === "errors.ownerReplace";
  await assert.rejects(() => save([shown], [shown, let_]), refused, "a property with money keeps its owner");
  await assert.rejects(() => save([shown, let_, taken], [shown, let_]), refused, "another owner's property can't be added");
  assert.deepEqual(await mine(), all);
  await save([let_], [shown, let_]);
  assert.deepEqual(await mine(), all.filter(p => p !== shown), "an empty property ticked by mistake can still be unticked");
});

test("two people choosing an owner for the same empty property at once: one is linked, the other is told", async () => {
  for (let round = 0; round < 5; round++) {
    const tag = randomUUID().slice(0, 8), prop = await property(ORG_ID, `Race ${tag}`);
    const people = [await owner(ORG_ID, `Race A ${tag}`), await owner(ORG_ID, `Race B ${tag}`)];
    const save = async (id: string, i: number) => {
      const email = `race-${i}-${tag}@example.test`;
      await db.query(`UPDATE contacts SET email=$2 WHERE id=$1`, [id, email]);
      return () => updateOwner(session, id, { name: `Race ${i}`, email, phone: "", propertyIds: [prop], shownPropertyIds: [] }).then(() => "ok", (error) => error instanceof FlowError ? error.key : String(error));
    };
    const saves = [await save(people[0], 0), await save(people[1], 1)];
    assert.deepEqual((await Promise.all(saves.map((run) => run()))).sort(), ["errors.ownerReplace", "ok"]);
    assert.equal((await links(prop)).length, 1);
  }
});

test("the owner after an archived or ended one becomes the property's owner on its page", async () => {
  const tag = randomUUID().slice(0, 8), prop = await property(ORG_ID, `After ${tag}`), old = await owner(ORG_ID, `Old ${tag}`), next = await owner(ORG_ID, `Next ${tag}`);
  await link(ORG_ID, prop, old); const email = `after-${tag}@example.test`;
  await db.query(`UPDATE property_owners SET is_primary=true, effective_from=current_date-30, effective_to=current_date WHERE property_id=$1`, [prop]);
  await db.query(`UPDATE contacts SET email=$2 WHERE id=$1`, [next, email]);
  await updateOwner(session, next, { name: `Next ${tag}`, email, phone: "", propertyIds: [prop], shownPropertyIds: [] });
  assert.deepEqual((await links(prop)).filter((row) => row.primary).map((row) => row.owner), [next]);
});
