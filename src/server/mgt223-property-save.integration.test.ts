/** MGT-223: 編輯物件 can be saved while 地址 and 屋主 are still missing, and neither can be emptied. Disposable DB only. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { createPropertyV3 } from "./b042b-property-new";
import { FlowError } from "./errors";
import { ORG_ID, USERS } from "./ids";
import { updateProperty } from "./portfolio";
import { propertyEditor } from "./queries";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
const admin: Session = { userId: USERS.admin, sessionId: randomUUID(), orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", kind: "staff",
  role: "admin", locale: "zh-TW", calendar: "gregorian", leaseId: null, email: "synthetic@example.test", name: "Synthetic" };

test.before(async () => {
  clone = await cloneTestDatabase(); db = new Client({ connectionString: clone.url }); await db.connect();
  await db.query(`INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 day')`, [admin.sessionId, admin.userId, randomUUID()]);
});
test.after(async () => { await db?.end(); await clone?.cleanup(); });

const input = (over: Partial<Parameters<typeof updateProperty>[2]> = {}) => ({ name: `MGT223 ${randomUUID().slice(0, 8)}`, city: "", district: "",
  street: "", ownerContactId: "", electricity: { serial: "", split: "", bill: "", usage: "", rate: "" }, ...over });
/** A property made with both skipped, as the 3.0 page makes it. */
const made = async () => (await createPropertyV3(admin, { name: `MGT223 ${randomUUID()}`, existingPropertyId: null, unitLabel: "",
  rentalMode: "whole_unit", rooms: [], owner: { mode: "skip" }, submitToken: randomUUID() })).propertyId;
const owner = async () => (await db.query<{ id: string }>(`INSERT INTO contacts(org_id,is_owner,display_name) VALUES($1,true,'Synthetic owner') RETURNING id::text`, [ORG_ID])).rows[0].id;
/** Everything stored about the property, its owners, units and meters. */
const stored = async (id: string) => (await db.query(`SELECT to_jsonb(p) - 'updated_at' - 'name' AS property, p.name,
    (SELECT coalesce(jsonb_agg(to_jsonb(o) ORDER BY o.id), '[]') FROM property_owners o WHERE o.property_id=p.id) AS owners,
    (SELECT coalesce(jsonb_agg(to_jsonb(u) ORDER BY u.id), '[]') FROM units u WHERE u.property_id=p.id) AS units,
    (SELECT coalesce(jsonb_agg(to_jsonb(m) ORDER BY m.id), '[]') FROM meters m WHERE m.property_id=p.id) AS meters
  FROM properties p WHERE p.id=$1`, [id])).rows[0];
const refused = (key: string, field: string) => (error: unknown) => error instanceof FlowError && error.key === key && error.vars?.field === field;

test("a property without an address and an owner can be saved, and only its name changes", async () => {
  const id = await made(), before = await stored(id), next = input();
  await assert.doesNotReject(() => updateProperty(admin, id, next), "MGT223_SAVE_WITHOUT_BOTH_REFUSED");
  const after = await stored(id);
  assert.equal(after.name, next.name);
  // Lease, bill and report readers find the property exactly as they do today.
  assert.deepEqual({ ...after, name: "" }, { ...before, name: "" });
  assert.deepEqual([after.property.address_display, after.property.address.street, after.owners], [null, undefined, []]);
  const editor = await propertyEditor(admin, id);
  assert.deepEqual([editor?.name, editor?.owner_contact_id], [next.name, null]);
});

test("the electricity settings can be saved while both are still missing (MGT-223-AC1)", async () => {
  const id = await made(), before = await stored(id);
  await assert.doesNotReject(() => updateProperty(admin, id, input({ electricity: { serial: "SYN-223", split: "even", bill: "3000", usage: "600", rate: "5.5", opened: { bill: "", usage: "" } } })), "MGT223_SAVE_WITHOUT_BOTH_REFUSED");
  const after = await stored(id), editor = await propertyEditor(admin, id);
  assert.deepEqual(after.meters.map((meter: Record<string, unknown>) => [meter.serial_number, meter.split_method, meter.rate_source, Number(meter.rate_minor_per_unit)]), [["SYN-223", "even", "fixed_rate", 550]]);
  assert.deepEqual([editor?.meter_serial, editor?.bill_minor, Number(editor?.usage)], ["SYN-223", "300000", 600], "the page shows them again");
  assert.deepEqual([after.property, after.owners], [before.property, []], "the address and the owner are still missing");
});

test("the address and the owner can be added one at a time, in either order", async () => {
  const first = await made(), second = await made(), someone = await owner();
  await updateProperty(admin, first, input({ city: "台北市", district: "信義區", street: "範例路1號" }));
  assert.deepEqual([(await stored(first)).property.address_display, (await stored(first)).owners], ["台北市信義區範例路1號", []]);
  await updateProperty(admin, second, input({ ownerContactId: someone }));
  const saved = await stored(second);
  assert.equal(saved.property.address_display, null);
  assert.deepEqual(saved.owners.map((row: { owner_contact_id: string; is_primary: boolean }) => [row.owner_contact_id, row.is_primary]), [[someone, true]]);
  // The other one may still be missing afterwards.
  await updateProperty(admin, first, input({ city: "台北市", district: "信義區", street: "範例路1號" }));
  await updateProperty(admin, second, input({ ownerContactId: someone }));
});

test("an address or an owner that is there can't be emptied; the refusal names the field and nothing is saved", async () => {
  const id = await made(), someone = await owner();
  const full = { city: "台北市", district: "信義區", street: "範例路1號", ownerContactId: someone };
  await updateProperty(admin, id, input(full));
  const before = await stored(id);
  await assert.rejects(() => updateProperty(admin, id, input({ ...full, street: " " })), refused("errors.required", "street"));
  await assert.rejects(() => updateProperty(admin, id, input({ ...full, city: "", district: "", street: "" })), refused("errors.required", "street"));
  await assert.rejects(() => updateProperty(admin, id, input({ ...full, ownerContactId: "" })), refused("errors.required", "ownerContactId"));
  await assert.rejects(() => updateProperty(admin, id, input({ ...full, name: " " })), refused("errors.required", "name"));
  assert.deepEqual(await stored(id), before);
  // An imported address is stored in one piece and counts too.
  const imported = await made();
  await db.query(`UPDATE properties SET address=$2::jsonb, address_display=$3 WHERE id=$1`, [imported, JSON.stringify({ country: "TW", line: "台北市範例路2號" }), "台北市範例路2號"]);
  const was = await stored(imported);
  await assert.rejects(() => updateProperty(admin, imported, input()), refused("errors.required", "street"));
  assert.deepEqual(await stored(imported), was);
});

test("half an address, another owner and a wrong amount name their field, and nothing is saved", async () => {
  const id = await made(), someone = await owner(), another = await owner();
  const before = await stored(id);
  await assert.rejects(() => updateProperty(admin, id, input({ city: "台北市" })), refused("errors.required", "street"));
  await assert.rejects(() => updateProperty(admin, id, input({ ownerContactId: randomUUID() })), refused("errors.required", "ownerContactId"));
  const electricity = (over: object) => input({ electricity: { serial: "", split: "", bill: "", usage: "", rate: "", ...over } });
  await assert.rejects(() => updateProperty(admin, id, electricity({ bill: "100" })), refused("errors.required", "usage"));
  await assert.rejects(() => updateProperty(admin, id, electricity({ usage: "10" })), refused("errors.required", "bill"));
  await assert.rejects(() => updateProperty(admin, id, electricity({ bill: "x", usage: "10" })), refused("errors.amount", "bill"));
  await assert.rejects(() => updateProperty(admin, id, electricity({ bill: "100", usage: "0" })), refused("errors.amount", "usage"));
  await assert.rejects(() => updateProperty(admin, id, electricity({ rate: "-1" })), refused("errors.amount", "rate"));
  assert.deepEqual(await stored(id), before);
  await updateProperty(admin, id, input({ ownerContactId: someone }));
  await assert.rejects(() => updateProperty(admin, id, input({ ownerContactId: another })), refused("errors.ownerReplace", "ownerContactId"));
});
