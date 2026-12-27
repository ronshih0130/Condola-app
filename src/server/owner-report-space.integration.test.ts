// OWN-38-AC11: the owner's payment reports say which unit they are about. A cloned disposable database and synthetic people. Nothing is sent.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { decideOwnerPayment, ownerPaymentRecords, ownerPendingPayments } from "./b062-owner-payments";
import { decisionSession, selectOwnerAccount, setOwnerPaymentFlags, syntheticOwner } from "./b062-owner-payments.test.fixture";
import { sessionLanding } from "./b064-notification-landing";
import { ownerUnits } from "./b092-owner-units";
import { recordPayment } from "./domain";
import { ORG_ID, USERS } from "./ids";
import { centerSessionOpen, centerSessionPage } from "./notification-center";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;
const oldBrand = process.env.BRAND_V2;
test.before(async () => {
  process.env.BRAND_V2 = "true";
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  await setOwnerPaymentFlags(db, true);
  await setOwnerPaymentFlags(db, true, ["brand_v2", "brand_v3", "notification_events_v2", "handoff_notifications_v3"]);
  await setOwnerPaymentFlags(db, false, ["owner_payment_reminders", "line_owner_portal"]);
});
test.after(async () => { if (oldBrand === undefined) delete process.env.BRAND_V2; else process.env.BRAND_V2 = oldBrand; try { await db?.end(); } finally { await clone?.cleanup(); } });

const one = async (sql: string, values: unknown[]) => (await db.query<{ id: string }>(sql, values)).rows[0].id;
type Owner = Awaited<ReturnType<typeof syntheticOwner>>;
const owns = (property: string, owner: Owner, share: number, from: string, to: string | null = null) => db.query(
  "INSERT INTO property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary,effective_from,effective_to) VALUES($1,$2,$3,$4,$5,$6,$7)", [ORG_ID, property, owner.contact, share, to === null, from, to]);
const person = async (name: string) => one("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,$2,true) RETURNING id", [ORG_ID, name]);
const unit = async (property: string, label: string, mode = "whole_unit") => one("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,$3,$4) RETURNING id", [ORG_ID, property, label, mode]);
const room = async (of: string, label: string) => one("INSERT INTO rooms(org_id,unit_id,label) VALUES($1,$2,$3) RETURNING id", [ORG_ID, of, label]);
/** A lease with its December bill and the tenants in this order: the first is the primary one. */
async function let_(at: { property: string; unit: string; room?: string }, owner: Owner, tenants: string[], days: [string, string] = ["2026-01-01", "2027-12-31"], status = "active") {
  const lease = await one("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$4,$5,$6,'imported',$7,$8,'TWD',1500000) RETURNING id",
    [ORG_ID, at.property, at.unit, at.room ? null : at.unit, at.room ?? null, status, ...days]);
  for (const [place, name] of tenants.entries()) await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4)", [ORG_ID, lease, await person(name), place ? "co_tenant" : "primary"]);
  await selectOwnerAccount(db, ORG_ID, at.property, lease, owner.contact);
  const bill = await one("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,'TWD','2026-12-05','2026-12-01','open') RETURNING id", [ORG_ID, at.property, lease, randomUUID()]);
  await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic',1500000,1500000)", [ORG_ID, bill]);
  return lease;
}
const report = async (property: string, lease: string) => one(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by,payer_account_last5)
  SELECT $1,$2,$3,(SELECT contact_id FROM lease_parties WHERE lease_id=$3 AND role='primary'),'TWD',1500000,'2026-12-04','bank_transfer','submitted','tenant_portal',$4,'12345' RETURNING id`, [ORG_ID, property, lease, USERS.tenant]);
const home = async (name: string) => one("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id", [ORG_ID, name]);
/** What the drawer says of each waiting report: property, unit, tenant. */
async function told(session: Session) {
  const list = await ownerPendingPayments(session);
  assert.ok(list.state === "ready");
  assert.doesNotMatch(JSON.stringify(list), /"tenant"/, "the list itself carries no tenant");
  const all = new Map<string, unknown[]>();
  for (const { id } of list.rows) {
    const read = await ownerPendingPayments(session, null, id);
    assert.ok(read.state === "ready");
    assert.ok(read.rows.every(row => row.id === id || !("tenant" in row)), "only the open payment carries its tenant");
    const row = read.rows.find(row => row.id === id)!;
    all.set(id, [row.property, row.space, row.tenant]);
  }
  return all;
}

test("OWN-38-AC11: two units and a room of one property, each with its own name and tenant, as 我的物件 writes them", async t => {
  const owner = await syntheticOwner(db, ORG_ID, "Synthetic collecting owner"), property = await home("測試公寓");
  await owns(property, owner, 10000, "2026-01-01");
  const first = await unit(property, "3F"), split = await unit(property, "4F", "by_room"), a = await room(split, "401"), b = await room(split, "402");
  const leases = [await let_({ property, unit: first }, owner, ["測試甲"]), await let_({ property, unit: split, room: a }, owner, ["測試乙", "測試丙"]), await let_({ property, unit: split, room: b }, owner, ["測試丁"])];
  const [whole, shared, other] = [await report(property, leases[0]), await report(property, leases[1]), await report(property, leases[2])];
  const units = await ownerUnits(owner.session);
  assert.ok(units.state === "ready");
  const written = units.rows.map(row => [row.property, row.space, row.tenant ?? undefined]);
  const all = await told(owner.session);
  assert.deepEqual([whole, shared, other].map(id => all.get(id)), [["測試公寓", "3F", "測試甲"], ["測試公寓", "4F 401", "測試乙"], ["測試公寓", "4F 402", "測試丁"]]);
  assert.deepEqual([...all.values()].sort(), written.sort(), "the same words as in 我的物件");

  await t.test("the company hides the tenants' names: only the unit stands there", async () => {
    await db.query("UPDATE organizations SET settings=coalesce(settings,'{}'::jsonb)||'{\"show_tenant_name\":false}'::jsonb WHERE id=$1", [ORG_ID]);
    try { assert.deepEqual((await told(owner.session)).get(shared), ["測試公寓", "4F 401", undefined]); }
    finally { await db.query("UPDATE organizations SET settings=settings-'show_tenant_name' WHERE id=$1", [ORG_ID]); }
  });
  await t.test("the lease has ended, and somebody else lives there now: the unit, and neither tenant's name", async () => {
    await db.query("UPDATE leases SET status='ended',end_date='2026-12-10' WHERE id=$1", [leases[2]]);
    assert.deepEqual((await told(owner.session)).get(other), ["測試公寓", "4F 402", undefined]);
    const next = await let_({ property, unit: split, room: b }, owner, ["測試戊"], ["2026-12-11", "2027-12-31"]), theirs = await report(property, next);
    const now = await told(owner.session);
    assert.deepEqual([now.get(other), now.get(theirs)], [["測試公寓", "4F 402", undefined], ["測試公寓", "4F 402", "測試戊"]]);
  });
  await t.test("a renewal beside the old lease, which is still active: the new lease's tenant for its own report, no name on the old one", async () => {
    await db.query("UPDATE leases SET end_date='2026-12-10' WHERE id=$1", [leases[1]]);
    const renewal = await let_({ property, unit: split, room: a }, owner, ["測試庚"], ["2026-12-11", "2027-12-31"]), theirs = await report(property, renewal);
    const now = await told(owner.session);
    assert.deepEqual([now.get(shared), now.get(theirs)], [["測試公寓", "4F 401", undefined], ["測試公寓", "4F 401", "測試庚"]]);
    // A lease that has not begun changes nothing.
    await let_({ property, unit: split, room: a }, owner, ["測試辛"], ["2028-01-01", "2028-12-31"]);
    assert.deepEqual((await told(owner.session)).get(theirs), ["測試公寓", "4F 401", "測試庚"]);
  });
  await t.test("the day of moving out has passed, or the lease was terminated, and it is still active: no name; on the day itself the name stays", async () => {
    const day = (offset: number) => db.query("UPDATE leases SET moved_out_on=(clock_timestamp() AT TIME ZONE 'Asia/Taipei')::date+$2::int WHERE id=$1", [leases[0], offset]);
    const seen: unknown[] = [];
    for (const offset of [0, -1]) { await day(offset); seen.push((await told(owner.session)).get(whole)); }
    await db.query("UPDATE leases SET moved_out_on=NULL,terminated_on='2027-01-31' WHERE id=$1", [leases[0]]); seen.push((await told(owner.session)).get(whole));
    await db.query("UPDATE leases SET terminated_on=NULL WHERE id=$1", [leases[0]]); seen.push((await told(owner.session)).get(whole));
    assert.deepEqual(seen, [["測試公寓", "3F", "測試甲"], ["測試公寓", "3F", undefined], ["測試公寓", "3F", undefined], ["測試公寓", "3F", "測試甲"]]);
  });
  await t.test("the versions of an open panel don't depend on the unit's name, and 款項紀錄 names it", async () => {
    const before = await ownerPendingPayments(owner.session, whole);
    assert.ok(before.state === "ready" && before.rows[0].preview);
    await db.query("UPDATE units SET label='3F 前' WHERE id=$1", [first]);
    const after = await ownerPendingPayments(owner.session, whole);
    assert.ok(after.state === "ready");
    assert.deepEqual([after.rows[0].space, after.rows[0].rejectionVersion, after.rows[0].preview?.version], ["3F 前", before.rows[0].rejectionVersion, before.rows[0].preview.version]);
    assert.deepEqual(await decideOwnerPayment(owner.session, "confirm", { paymentId: whole, version: before.rows[0].preview.version }), { ok: true });
    const record = (await ownerPaymentRecords(owner.session))?.find(row => row.id === whole);
    assert.deepEqual([record?.property, record?.space, record && "tenant" in record], ["測試公寓", "3F 前", false]);
  });
});

test("OWN-38-AC11: a co-owner who doesn't collect, a former, a later and another home's owner get neither the unit nor the name", async () => {
  const people = await Promise.all(["collecting", "co-owner", "former", "later", "other"].map(name => syntheticOwner(db, ORG_ID, `Synthetic ${name}`)));
  const [owner, beside, former, later, stranger] = people, property = await home("共有公寓"), elsewhere = await home("別的公寓");
  await owns(property, owner, 5000, "2026-01-01"); await owns(property, beside, 5000, "2026-01-01");
  await owns(property, former, 5000, "2025-01-01", "2026-01-01"); await owns(property, later, 5000, "2099-01-01");
  await owns(elsewhere, stranger, 10000, "2026-01-01");
  const lease = await let_({ property, unit: await unit(property, "5F") }, owner, ["測試己"]), id = await report(property, lease);
  assert.deepEqual((await told(owner.session)).get(id), ["共有公寓", "5F", "測試己"]);
  for (const person_ of [beside, former, later, stranger]) {
    const read = await ownerPendingPayments(person_.session, id), records = await ownerPaymentRecords(person_.session);
    assert.deepEqual(read, { state: "ready", rows: [] }); assert.doesNotMatch(JSON.stringify(records), /5F|測試己/);
  }
  const staff = await decisionSession(db, USERS.manager, "staff", "manager");
  assert.deepEqual(await ownerPendingPayments(staff, id), { state: "forbidden" });
  const open = await ownerPendingPayments(owner.session, id);
  assert.ok(open.state === "ready" && open.rows[0].preview);
  assert.deepEqual(await decideOwnerPayment(owner.session, "confirm", { paymentId: id, version: open.rows[0].preview.version }), { ok: true });
  assert.deepEqual((await ownerPaymentRecords(owner.session))?.map(row => [row.id, row.space]), [[id, "5F"]]);
  for (const person_ of [beside, former, later, stranger]) assert.doesNotMatch(JSON.stringify(await ownerPaymentRecords(person_.session)), /5F|測試己/);
  // Once somebody else owns the home, the one who collected reads nothing of it any more.
  await db.query("UPDATE property_owners SET effective_to=current_date-1 WHERE property_id=$1 AND owner_contact_id=$2", [property, owner.contact]);
  assert.deepEqual(await ownerPendingPayments(owner.session, id), { state: "ready", rows: [] });
  assert.doesNotMatch(JSON.stringify(await ownerPaymentRecords(owner.session)), /5F|測試己/);
});

test("OWN-38-AC11: two payments of the same amount in one property: each notice opens its own, and the drawer names the right unit", async () => {
  const owner = await syntheticOwner(db, ORG_ID, "Synthetic owner of two"), property = await home("同名公寓");
  await owns(property, owner, 10000, "2026-01-01");
  const paid = new Map<string, unknown[]>();
  for (const [label, user] of [["6F", USERS.tenant], ["7F", USERS.tenant2]] as const) {
    const contact = await one("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant AND archived_at IS NULL LIMIT 1", [ORG_ID, user]);
    const lease = await let_({ property, unit: await unit(property, label) }, owner, []);
    await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, contact]);
    const { paymentId } = await recordPayment(await decisionSession(db, user, "tenant"), { leaseId: lease, amountMajor: 15000, paidOn: "2026-12-04", last5: "12345", reference: "" });
    paid.set(paymentId, ["同名公寓", label, (await db.query("SELECT display_name FROM contacts WHERE id=$1", [contact])).rows[0].display_name]);
  }
  const notices = (await centerSessionPage(owner.session)).items.filter(item => item.kind === "owner_payment_reported");
  assert.deepEqual(notices.map(item => item.place), ["同名公寓", "同名公寓"], "the notice names the property alone (CoS 2026-12-26)");
  const opened: string[] = [];
  for (const notice of notices) {
    const { location } = await sessionLanding(owner.session, await centerSessionOpen(owner.session, notice.recipient_id), { billCursor: async () => ({ found: false }) });
    const id = new URL(location, "https://example.invalid").searchParams.get("payment")!, read = await ownerPendingPayments(owner.session, id);
    assert.ok(read.state === "ready" && read.rows.length === 1);
    assert.deepEqual([read.rows[0].property, read.rows[0].space, read.rows[0].tenant], paid.get(id));
    opened.push(id);
  }
  assert.deepEqual(opened.sort(), [...paid.keys()].sort(), "both payments, each from its own notice");
});
