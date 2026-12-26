// Ron 2026-12-26: owners see their tenants' phone numbers without a tick on every property. A new link takes the company's own choice
// (settings.show_tenant_phone). What decides who reads a number is unchanged. Synthetic data on a disposable clone.
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { OwnerUnitView as UnitV3 } from "../components/v3/owner/unit";
import { OwnerUnitView as UnitV4 } from "../components/v4/owner-unit";
import { ownerUnit } from "./b092-owner-unit";
import { createPropertyV3 } from "./b042b-property-new";
import { query, withClient } from "./db";
import { setOwnerPhoneVisibility } from "./domain";
import { ORG_ID, USERS } from "./ids";
import { commitImportBatch } from "./import-batch";
import type { ImportRequestRow } from "./owner-import";
import { updateProperty } from "./portfolio";
import { ownerHome } from "./queries";
import { insertTestAuthSession } from "./test-auth-session";
import { cloneTestDatabase } from "./test-database-clone";
import type { Session } from "./types";

Object.assign(globalThis, { React });
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, admin: Session;
const one = async <T extends object = { id: string }>(sql: string, values: unknown[] = []) => (await query<T>(sql, values)).rows[0];
const login = async (userId: string) => withClient(c => insertTestAuthSession(c, userId));
test.before(async () => {
  clone = await cloneTestDatabase();
  admin = { userId: USERS.admin, sessionId: await login(USERS.admin), orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", kind: "staff", role: "admin", locale: "zh-TW", calendar: "gregorian", leaseId: null,
    email: "synthetic@example.test", name: "Synthetic" };
});
test.after(async () => { await clone?.cleanup(); });

type Choice = true | false | null | "true";
/** 「讓屋主看到租客電話」 of the company. null: never chosen. */
const company = (choice: Choice) => choice === null ? query("UPDATE organizations SET settings=settings-'show_tenant_phone' WHERE id=$1", [ORG_ID])
  : query("UPDATE organizations SET settings=coalesce(settings,'{}')||jsonb_build_object('show_tenant_phone',$2::jsonb) WHERE id=$1", [ORG_ID, JSON.stringify(choice)]);
const links = async (property: string) => (await query<{ owner: string; phone: boolean }>("SELECT owner_contact_id::text AS owner, can_view_tenant_phone AS phone FROM property_owners WHERE property_id=$1 ORDER BY created_at, owner_contact_id", [property])).rows;

/** One home from a file, let to one tenant. */
async function imported(over: Partial<ImportRequestRow> = {}) {
  const mark = randomUUID().slice(0, 8), phone = `09${randomInt(10_000_000, 99_999_999)}`;
  const row = { line: 2, propertyName: `合成物件${mark}`, address: `台北市大安區合成路${mark}號`, ownerName: `合成屋主${mark}`, ownerEmail: "", rentalMode: "整層", unitLabel: "5F", roomLabel: "", roomType: "", area: "", rent: "30000",
    tenantName: "合成租客", tenantPhone: phone, tenantEmail: "", startDate: "2025-01-01", endDate: "2090-12-31", deposit: "0", dueDay: "5", electricity: "", rate: "", billKwh: "", billAmount: "", depositReason: "", rateReason: "", notes: "", ...over } satisfies ImportRequestRow;
  const load = async (saved: string[] = []) => {
    const done = await commitImportBatch(admin, { fileName: `${mark}.csv`, rows: [row], sameOwners: { file: [], saved, other: [] } });
    assert.deepEqual(done.errors, []);
    return done;
  };
  await load();
  const { id } = await one("SELECT id::text FROM properties WHERE org_id=$1 AND name=$2", [ORG_ID, row.propertyName]);
  const { unit } = await one<{ unit: string }>("SELECT id::text AS unit FROM units WHERE property_id=$1", [id]);
  const { owner } = await one<{ owner: string }>("SELECT owner_contact_id::text AS owner FROM property_owners WHERE property_id=$1", [id]);
  return { id, unit, owner, row, load, tail: phone.slice(-9) };
}
type Home = Awaited<ReturnType<typeof imported>>;

/** The owner with a login of their own. */
async function person(contact: string): Promise<Session> {
  const userId = randomUUID();
  await query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [userId, `${userId}@example.test`]);
  await query("UPDATE contacts SET user_id=$2 WHERE id=$1", [contact, userId]);
  return { ...admin, userId, sessionId: await login(userId), kind: "owner", role: null };
}
/** Where the owner reads the number: the home's page in 3.0 and in 4.0, and the list outside them. */
async function reads(owner: Session, home: Home) {
  const seen = (value: unknown) => String(value).replace(/\D/g, "").includes(home.tail.slice(1));
  const unit = await ownerUnit(owner, home.unit, null, { v3: async () => true });
  const pages = unit.state === "ready" ? [UnitV3, UnitV4].map(View => seen(renderToStaticMarkup(<View unit={unit.unit} locale="zh-TW" calendar="gregorian" contracts={null} />))) : [unit.state, unit.state];
  const row = (await ownerHome(owner)).find(line => line.property_name === home.row.propertyName);
  return [...pages, row ? seen(row.tenant_phone) : "no row"];
}
const ALL = [true, true, true], NONE = [false, false, false], NOTHING = ["forbidden", "forbidden", "no row"];

test("import: a new link takes the company's choice; off, never chosen or anything but true stays off", async () => {
  for (const [choice, expected] of [[true, ALL], [false, NONE], [null, NONE], ["true", NONE]] as const) {
    await company(choice);
    const home = await imported(), owner = await person(home.owner);
    assert.deepEqual([(await links(home.id)).map(link => link.phone), await reads(owner, home)], [[choice === true], expected], String(choice));
  }
});

test("import again: a link that exists keeps its own value, also one ended today that goes on", async () => {
  for (const first of [true, false]) {
    await company(first);
    const home = await imported();
    await company(!first);
    await home.load();
    assert.deepEqual(await links(home.id), [{ owner: home.owner, phone: first }], "the same file");
    await query("UPDATE property_owners SET effective_to=effective_from WHERE property_id=$1", [home.id]);
    await home.load([home.owner]); // "Yes, the owner who is saved"
    assert.deepEqual(await query("SELECT owner_contact_id::text AS owner, can_view_tenant_phone AS phone, effective_to FROM property_owners WHERE property_id=$1", [home.id]).then(r => r.rows),
      [{ owner: home.owner, phone: first, effective_to: null }], "the same ownership goes on");
  }
  await company(true);
});

test("a property made by hand, and another owner for a property that exists, follow the company's choice", async () => {
  for (const choice of [true, false]) {
    await company(choice);
    const contact = async () => (await one("INSERT INTO contacts(org_id,is_owner,display_name) VALUES($1,true,$2) RETURNING id::text", [ORG_ID, `合成屋主${randomUUID().slice(0, 8)}`])).id;
    const [first, second] = [await contact(), await contact()];
    for (const owner of [{ mode: "existing", id: first }, { mode: "new", name: `合成屋主${randomUUID().slice(0, 8)}`, phone: "", email: "" }] as const) {
      const made = await createPropertyV3(admin, { name: `合成物件${randomUUID().slice(0, 8)}`, existingPropertyId: null, unitLabel: "", rentalMode: "whole_unit", rooms: [], owner, submitToken: randomUUID() });
      assert.deepEqual((await links(made.propertyId)).map(link => link.phone), [choice], owner.mode);
    }
    // 編輯物件, once the first owner's time has ended. Theirs keeps what it had.
    await company(!choice);
    const home = await imported();
    await query("UPDATE property_owners SET effective_from=current_date-30, effective_to=current_date-1 WHERE property_id=$1", [home.id]);
    await company(choice);
    await updateProperty(admin, home.id, { name: home.row.propertyName, city: "台北市", district: "大安區", street: "合成路1號", ownerContactId: second, electricity: { serial: "", split: "", bill: "", usage: "", rate: "" } });
    assert.deepEqual(await links(home.id), [{ owner: home.owner, phone: !choice }, { owner: second, phone: choice }]);
    const [former, now] = [await person(home.owner), await person(second)];
    assert.deepEqual([await reads(former, home), await reads(now, home)], [NOTHING, choice ? ALL : NONE], "a former owner reads nothing");
    // 新增物件, step 2, for a home whose former owner takes it again: a new link, with today's choice.
    await query("UPDATE property_owners SET effective_from=current_date-10, effective_to=current_date-1 WHERE property_id=$1 AND owner_contact_id=$2", [home.id, second]);
    await createPropertyV3(admin, { name: "", existingPropertyId: home.id, unitLabel: "6F", rentalMode: "whole_unit", rooms: [], owner: { mode: "existing", id: second }, submitToken: randomUUID() });
    assert.deepEqual((await links(home.id)).map(link => link.phone), [!choice, choice, choice]);
  }
  await company(true);
});

test("the box taken out for one property hides the number there only; no other owner reads it; the company's choice taken back hides all", async () => {
  await company(true);
  const a = await imported(), b = await imported(), other = await imported();
  // Both homes belong to one owner.
  await query("UPDATE property_owners SET owner_contact_id=$2 WHERE property_id=$1", [b.id, a.owner]);
  const owner = await person(a.owner), stranger = await person(other.owner);
  assert.deepEqual([await reads(owner, a), await reads(owner, b), await reads(owner, other), await reads(stranger, a)], [ALL, ALL, NOTHING, NOTHING]);
  await setOwnerPhoneVisibility(admin, (await one("SELECT id::text FROM property_owners WHERE property_id=$1", [a.id])).id, false);
  assert.deepEqual([await reads(owner, a), await reads(owner, b)], [NONE, ALL]);
  await a.load();
  assert.deepEqual(await reads(owner, a), NONE, "the same file doesn't put the tick back");
  await company(false);
  assert.deepEqual((await reads(owner, b)).slice(0, 2), [false, false]);
  await company(true);
});

test("only the tenant who lives there today: not one who has left, not one who hasn't moved in; past the end date without a move-out day they still do", async () => {
  await company(true);
  const home = await imported(), owner = await person(home.owner), other = "+886900111222";
  const { id: first } = await one("SELECT id::text FROM leases WHERE property_id=$1", [home.id]);
  const day = async (offset: number) => (await one<{ day: string }>("SELECT ((now() AT TIME ZONE timezone)::date+$2::int)::text AS day FROM properties WHERE id=$1", [home.id, offset])).day;
  const change = async (set: string, values: unknown[]) => withClient(async c => {
    await c.query("BEGIN");
    try {
      await c.query("ALTER TABLE leases DISABLE TRIGGER USER");
      await c.query(`UPDATE leases SET ${set} WHERE id=$1`, [first, ...values]);
      await c.query("ALTER TABLE leases ENABLE TRIGGER USER");
      await c.query("COMMIT");
    } catch (error) { await c.query("ROLLBACK"); throw error; }
  });
  /** Every number the owner gets for this home: on its page, in 3.0 and 4.0, and in the list outside them. */
  const listed = async () => {
    const unit = await ownerUnit(owner, home.unit, null, { v3: async () => true });
    assert.ok(unit.state === "ready");
    return [unit.unit.phone, ...(await ownerHome(owner)).filter(row => row.property_name === home.row.propertyName).map(row => row.tenant_phone).filter(Boolean)];
  };
  await change("end_date=$2::date", [await day(-10)]);
  assert.deepEqual(await reads(owner, home), ALL, "still lives there");
  for (const [offset, expected] of [[0, ALL], [5, ALL], [-1, NONE]] as const) {
    await change("end_date='2090-12-31', moved_out_on=$2::date", [await day(offset)]);
    assert.deepEqual(await reads(owner, home), expected, `PHONE_OF_A_FORMER_TENANT ${offset}`);
  }
  // The same while the lease is still being signed.
  for (const [offset, expected] of [[0, ALL], [-1, NONE]] as const) {
    await change("status='pending_signature', moved_out_on=$2::date", [await day(offset)]);
    assert.deepEqual(await reads(owner, home), expected, `FORMER_TENANT_BEFORE_SIGNING ${offset}`);
  }
  await change("status='active'", []);
  // The next tenant, from the day after tomorrow.
  const next = await one("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported',$4,'2090-12-31','TWD',3000000) RETURNING id::text", [ORG_ID, home.id, home.unit, await day(2)]);
  const contact = await one("INSERT INTO contacts(org_id,is_tenant,display_name,phone_e164) VALUES($1,true,'合成租客二',$2) RETURNING id::text", [ORG_ID, other]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, next.id, contact.id]);
  assert.deepEqual(await listed(), [null], "PHONE_BEFORE_MOVING_IN");
  // From the day they move in it is theirs.
  await query("ALTER TABLE leases DISABLE TRIGGER USER");
  await query("UPDATE leases SET start_date=$2::date WHERE id=$1", [next.id, await day(0)]);
  await query("ALTER TABLE leases ENABLE TRIGGER USER");
  assert.deepEqual(await listed(), [other, other]);
  const guarantor = await one("INSERT INTO contacts(org_id,is_tenant,display_name,phone_e164) VALUES($1,true,'合成保證人','+886900111333') RETURNING id::text", [ORG_ID]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'guarantor')", [ORG_ID, next.id, guarantor.id]);
  assert.deepEqual(await listed(), [other, other], "a guarantor isn't the tenant");
});
