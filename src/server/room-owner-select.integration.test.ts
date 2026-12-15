/** Audit R-2 (prop-audit-1214 §5): the room/unit page's 屋主 select must
 * preselect the property's current owner even after that owner contact was
 * archived, stay firm-scoped, and an unchanged save must not change the owner.
 * Disposable DB only. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { FlowError } from "./errors";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { updateSpace, type SpaceInput } from "./portfolio";
import { listOwners, spaceEditor } from "./queries";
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
});
