// The three staff reads of a tenant's or signer's invitation hold one database connection at a time.
// Synthetic rows in a disposable clone. No mail, LINE or storage call leaves this process.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import { Client } from "pg";
import { newTestMailbox } from "../../tests/mail-env";
import { setup, staff } from "./b005-s2b-test-fixture";
import { buildStoredConsent } from "./consent";
import { query } from "./db";
import { createLease } from "./domain";
import { ORG_ID } from "./ids";
import { leaseInviteCardsV3, signingInviteElsewhere, tenantPageInviteV3 } from "./invite-card";
import { issuePortalInvite } from "./portal-invite";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const origin = "https://staging.condola.app";
const switches = ["ESIGN_ENABLED", "ESIGN_V3_MAIL_ENABLED"] as const, saved = switches.map(key => process.env[key]);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, restore: () => Promise<void>;
const roomInvite = (on: boolean) => query("UPDATE platform_settings SET value=$1 WHERE key='room_invite_v1'", [{ enabled: on, allowed_org_ids: on ? [ORG_ID] : [] }]);

test.before(async () => {
  clone = await cloneTestDatabase();
  restore = await setup();
  for (const key of switches) process.env[key] = "true";
  staff.consent = buildStoredConsent("reconsent");
  await query(`UPDATE organizations SET feature_flags=feature_flags || '{"room_invite_v1":true,"brand_v2":true,"brand_v3":true,"esign":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  await roomInvite(true);
});
test.after(async () => {
  await restore?.(); await clone?.cleanup();
  switches.forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; });
});

/** A pool with a single connection: whoever asks for a second one while the first is out is refused, as when the waiting time is over. */
async function withOneConnection<T>(work: () => Promise<T>): Promise<{ value: T; refused: number }> {
  const { connect } = Client.prototype;
  let open = 0, refused = 0;
  Client.prototype.connect = async function (this: Client) {
    if (open) { refused += 1; throw new Error("no connection left"); }
    open += 1; this.once("end", () => { open -= 1; });
    return (connect as () => Promise<unknown>).call(this);
  } as typeof connect;
  try { return { value: await work(), refused }; } finally { Client.prototype.connect = connect; }
}
/** The same answer as with connections to spare, and nobody was refused one. */
async function sameWithOne<T>(work: () => Promise<T>) {
  const usual = await work(), one = await withOneConnection(work);
  assert.deepEqual(one, { value: usual, refused: 0 });
  return usual;
}
/** The delivery of an invitation can't be read: the database really refuses it. */
async function withoutDelivery<T>(work: () => Promise<T>) {
  await query("ALTER TABLE app.mgt172_invite_delivery RENAME TO mgt172_invite_delivery_away");
  try { return await work(); } finally { await query("ALTER TABLE app.mgt172_invite_delivery_away RENAME TO mgt172_invite_delivery"); }
}

async function home() {
  const property = randomUUID(), unit = randomUUID(), name = `物件${property.slice(0, 6)}`;
  await query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,$3,'TW','TWD','Asia/Taipei')", [property, ORG_ID, name]);
  await query("INSERT INTO units(id,org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'2 樓','whole_unit')", [unit, ORG_ID, property]);
  return { unit, place: `${name} 2 樓` };
}
const person = async (name: string, email: string | null = null) => (await query<{ id: string }>(
  "INSERT INTO contacts(org_id,is_tenant,display_name,email,phone_e164,locale) VALUES($1,true,$2,$3,'+886912000001','zh-TW') RETURNING id::text", [ORG_ID, name, email])).rows[0].id;
async function lease(unit: string, tenant: string, signed: boolean) {
  const days = (await query<{ from: string; month: string; to: string }>(`SELECT d::date::text AS from, (d + interval '1 month - 1 day')::date::text AS month,
    (d + interval '1 year - 1 day')::date::text AS to FROM (SELECT date_trunc('month', now() AT TIME ZONE 'Asia/Taipei') + interval '2 months' AS d) x`)).rows[0];
  const doc = await PDFDocument.create(); doc.addPage();
  return (await createLease(staff, { roomId: unit, tenantContactId: tenant, tenantName: "", tenantPhone: "", tenantEmail: "", lineUserId: "",
    startDate: days.from, endDate: days.to, rentMajor: 9000, depositMonths: 2, depositReason: "", dueDay: 5, splitMethod: "even",
    periodStart: days.from, periodEnd: days.month, billTotalMajor: null, usageKwh: null, rateMajor: null, rateSource: "fixed_rate", overrideReason: "", subUsages: [],
    idempotencyKey: randomUUID(), ...(signed ? { signing: { pdf: new Uint8Array(await doc.save()), pair: "company_tenant" as const, foreign: [], coTenantContactIds: [] } } : {}) })).leaseId;
}

test("MGT-160-AC2 / MGT-172 the lease page's cards load with a single database connection, and stand when the sending can't be read", async () => {
  // No Email address: 建立租約 leaves a link, which is a state of its own on the card.
  const at = await home(), tenant = await person("租客甲"), id = await lease(at.unit, tenant, true);
  const cotenant = await person("租客乙");
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID, id, cotenant]);
  const cards = await sameWithOne(() => leaseInviteCardsV3(staff, id));
  assert.deepEqual(cards?.map(card => [card.contactId, card.role, card.data.state]), [[tenant, "primary", "pending"], [cotenant, "co_tenant", "none"]]);
  const [{ data }] = cards!;
  assert.ok(data.state === "pending"); assert.equal(data.delivery, "link");
  const { delivery: _sent, ...without } = data; void _sent;
  const unread = await withoutDelivery(() => sameWithOne(() => leaseInviteCardsV3(staff, id)));
  assert.deepEqual(unread, [{ ...cards![0], data: without }, cards![1]]);
  // The switch is off: the cards are there without what it adds.
  await roomInvite(false);
  try { assert.deepEqual(await sameWithOne(() => leaseInviteCardsV3(staff, id)), unread); } finally { await roomInvite(true); }
});

test("MGT-174 the page of a tenant without a lease reads its invitation with a single database connection", async () => {
  const at = await home(), tenant = await person("租客丙", newTestMailbox());
  await issuePortalInvite(staff, { kind: "tenant", contactId: tenant, pageId: at.unit, targetId: at.unit }, origin);
  const page = await sameWithOne(() => tenantPageInviteV3(staff, tenant));
  assert.deepEqual([page?.data.state, page?.targetId, page?.place], ["pending", at.unit, at.place]);
  assert.deepEqual(await withoutDelivery(() => sameWithOne(() => tenantPageInviteV3(staff, tenant))), page);
});

test("MGT-160-AC9 a refused 送出簽署 finds the first signer invited elsewhere with a single database connection", async () => {
  const [first, second, here] = [await home(), await home(), await home()];
  const people = [await person("租客丁"), await person("租客戊", newTestMailbox())];
  const held = await lease(first.unit, people[0], true);
  await issuePortalInvite(staff, { kind: "tenant", contactId: people[1], pageId: second.unit, targetId: second.unit }, origin);
  const id = await lease(here.unit, people[0], false);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')", [ORG_ID, id, people[1]]);
  const answers = new Map([
    [people[0], { name: "租客丁", role: "tenant", place: first.place, href: `/m/leases/${held}` }],
    [people[1], { name: "租客戊", role: "tenant", place: second.place, href: `/m/units/${second.unit}` }],
  ]);
  const found = answers.get([...people].sort()[0]);
  assert.deepEqual(await sameWithOne(() => signingInviteElsewhere(staff, id, true)), found);
  assert.deepEqual(await withoutDelivery(() => sameWithOne(() => signingInviteElsewhere(staff, id, true))), found);
  // The switch is only asked after the connection is open, and the answer is the same without it.
  await roomInvite(false);
  try { assert.deepEqual(await sameWithOne(() => signingInviteElsewhere(staff, id, true)), found); } finally { await roomInvite(true); }
});
