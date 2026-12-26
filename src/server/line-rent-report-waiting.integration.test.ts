// B-136 / PLT-55 rent reminders, with the same LINE runner and recipient fixture as B-137.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { ORG_ID } from "./ids";
import { handoffTransaction } from "./line/handoff-policy";
import { runV3RentPushes, type LineRecipientResolver } from "./line/rent-pushes";
import { createCapturedLineTransport } from "./line/transport";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { link, ON, orgFlags, people, pepper, setPlatform, switches, useDatabase, workerSwitchesOn } from "./test-line-now";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
workerSwitchesOn();
const transaction = handoffTransaction(switches);
const realFetch = globalThis.fetch;
const beforeDue = new Date("2030-04-02T04:00:00Z"), overdue = new Date("2030-04-06T04:00:00Z");
type Tenant = { user: string; contact: string };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
let lease: string, first: string, primary: Tenant;
let transport: ReturnType<typeof createCapturedLineTransport>;
let fetchCalls = 0;

test.before(async () => {
  globalThis.fetch = async () => { fetchCalls++; throw new Error("No network in this test"); };
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
});

test.after(async () => {
  globalThis.fetch = realFetch;
  try { await db?.end(); } finally { await clone?.cleanup(); }
  assert.equal(fetchCalls, 0);
});

async function tenant(role: "primary" | "co_tenant"): Promise<Tenant> {
  const user = randomUUID(), contact = randomUUID(), email = `${role}@example.test`;
  await db.query("INSERT INTO auth.users(id,email,last_sign_in_at) VALUES($1,$2,now())", [user, email]);
  await db.query(`INSERT INTO contacts(id,org_id,user_id,is_tenant,display_name,email,locale)
    VALUES($1,$2,$3,true,'Synthetic tenant',$4,'zh-TW')`, [contact, ORG_ID, user, email]);
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4)", [ORG_ID, lease, contact, role]);
  await link(contact, user, "tenant");
  return { user, contact };
}

async function bill(period: string) {
  const invoice = randomUUID();
  await db.query(`INSERT INTO invoices(id,org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,period_start,status,source)
    SELECT $1,org_id,property_id,id,$2,$3,'TWD','2030-04-05',$4,'open','recurring' FROM leases WHERE id=$5`,
  [invoice, primary.contact, randomUUID(), period, lease]);
  await db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor)
    VALUES($1,$2,1,'rent','Rent',1850000,1850000)`, [ORG_ID, invoice]);
  return invoice;
}

test.beforeEach(async () => {
  const saved = process.env;
  try {
    process.env = { ...saved, DEMO_MODE: "true", ID_DOC_ENCRYPTION_KEY: randomBytes(32).toString("hex") };
    await resetAndSeed();
  } finally { process.env = saved; }
  await useDatabase(db);
  const flags = ["line_platform", "line_push", "line_tenant_portal", "line_rent_push", "rent_reminders_v2",
    "notification_delivery_v2", "handoff_notifications_v3", "notification_center_v2"];
  await orgFlags({ brand_v2: true, brand_v3: true, ...Object.fromEntries(flags.map(key => [key, true])) });
  for (const key of flags) await setPlatform(key, ON);
  await setPlatform("rent_reminder_mail", ON);
  transport = createCapturedLineTransport({ mode: "accepted" });

  const property = randomUUID(), unit = randomUUID(), room = randomUUID();
  lease = randomUUID();
  await db.query("INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Synthetic home','TW','TWD','Asia/Taipei')", [property, ORG_ID]);
  await db.query("INSERT INTO units(id,org_id,property_id,label,rental_mode) VALUES($1,$2,$3,'2F','by_room')", [unit, ORG_ID, property]);
  await db.query("INSERT INTO rooms(id,org_id,unit_id,label) VALUES($1,$2,$3,'A')", [room, ORG_ID, unit]);
  await db.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$4,$5,'active','imported','2029-01-01','2090-12-31','TWD',0)`, [lease, ORG_ID, property, unit, room]);
  primary = await tenant("primary");
  first = await bill("2030-03-01");
});

async function report(who = primary) {
  const payment = randomUUID();
  const inserted = await db.query(`INSERT INTO payments(id,org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,
    payer_account_last5,status,source,submitted_by)
    SELECT $1,org_id,property_id,id,$2,'TWD',100000,'2030-04-02','bank_transfer','12345','submitted','tenant_portal',$3
    FROM leases WHERE id=$4`, [payment, who.contact, who.user, lease]);
  assert.equal(inserted.rowCount, 1);
  return payment;
}

// The LINE source is scheduled even when a waiting report rules out every tenant.
async function plan(at: Date, invoice = first, mailOn = true) {
  const { rows: [row] } = await transaction(null, c => c.query(
    "SELECT app.rent_reminder_mail_on($1) AS mail, app.b010_schedule_rent($1,$2,$3) AS event", [ORG_ID, invoice, at]));
  assert.equal(row.mail, mailOn);
  assert.ok(row.event, "committed rent event");
  return row.event as string;
}

const resolve: LineRecipientResolver = async ({ contactId }) => {
  const to = people.get(contactId);
  return to ? { to, identityPepper: pepper } : null;
};
const run = (at: Date, resolver = resolve) =>
  runV3RentPushes(ORG_ID, at, transport, resolver, switches, { skipWithoutRecipient: true });
const claims = async () => (await db.query(`SELECT claim_id,recipient_contact_id,event_id,kind,state
  FROM app.b037_rent_push_claims WHERE org_id=$1 AND lease_id=$2`, [ORG_ID, lease])).rows;

async function noReminder(at: Date) {
  assert.deepEqual(await run(at), []);
  assert.deepEqual(await claims(), []);
  assert.equal(transport.calls.length, 0);
}

async function sentOnce(at: Date, event: string, kind: "rent_due" | "rent_overdue") {
  const results = await run(at);
  assert.deepEqual(await run(at), []);
  assert.equal(transport.calls.length, 1);
  const [call] = transport.calls;
  assert.ok(call.method === "push" && call.request.to === people.get(primary.contact));
  const id = call.request.headers["X-Line-Retry-Key"];
  assert.deepEqual(results, [{ claimId: id, outcome: "sent" }]);
  assert.deepEqual(await claims(), [{ claim_id: id, recipient_contact_id: primary.contact, event_id: event, kind, state: "sent" }]);
}

test("no report, three days before the due date: one LINE claim and one send", async () => {
  await sentOnce(beforeDue, await plan(beforeDue), "rent_due");
});

test("a report waiting before planning stops LINE three days before the due date and on the first day overdue", async () => {
  await report();
  for (const at of [beforeDue, overdue]) {
    const event = await plan(at);
    assert.equal((await db.query("SELECT 1 FROM app.b136_rent_admissions WHERE event_id=$1", [event])).rowCount, 0);
    await noReminder(at);
  }
});

test("a report submitted after the LINE claim and preparation stops the send", async () => {
  const event = await plan(beforeDue);
  // Resolution runs between b037_prepare and the final b136_line_current check.
  const current = (id: string) => transaction(null, async c => (await c.query(
    "SELECT app.b136_line_current($1,$2,$3) AS ok", [ORG_ID, id, beforeDue])).rows[0].ok);
  let claimed: string | undefined;
  let eligibleBefore: boolean | undefined;
  const results = await run(beforeDue, async input => {
    const [row] = await claims();
    eligibleBefore = await current(row.claim_id);
    await report();
    claimed = row.claim_id;
    return resolve(input);
  });
  assert.ok(claimed, "the report was saved while the claim was open");
  assert.equal(eligibleBefore, true);
  assert.equal(await current(claimed), false);
  assert.deepEqual(results, [{ claimId: claimed, outcome: "retry" }]);
  assert.deepEqual(await claims(), [{ claim_id: claimed, recipient_contact_id: primary.contact, event_id: event, kind: "rent_due", state: "claimed" }]);
  assert.equal((await db.query("SELECT 1 FROM app.b033_push_reservations WHERE claim_id=$1", [claimed])).rowCount, 0);
  assert.deepEqual(await run(beforeDue), []);
  assert.equal(transport.calls.length, 0);
});

test("staff refuse the report before the first overdue day: one overdue LINE send", async () => {
  const payment = await report();
  await plan(beforeDue);
  await noReminder(beforeDue);
  await db.query("UPDATE payments SET status='rejected',rejected_reason='Synthetic' WHERE id=$1", [payment]);
  await sentOnce(overdue, await plan(overdue), "rent_overdue");
});

async function pending() {
  return transaction(null, async c => (await c.query<{ admission_id: string }>(
    "SELECT * FROM app.b136_pending_line($1,$2,25)", [ORG_ID, beforeDue])).rows.map(row => row.admission_id));
}

async function neitherClaimed(admissions: string[]) {
  assert.deepEqual(await pending(), []);
  for (const id of admissions) {
    const { rows: [row] } = await transaction(null, c => c.query("SELECT app.b136_claim_line($1,$2,$3) AS claim", [ORG_ID, id, beforeDue]));
    assert.equal(row.claim, null);
  }
  await noReminder(beforeDue);
}

test("a co-tenant's report stops both tenants' LINE reminders", async () => {
  const other = await tenant("co_tenant");
  await plan(beforeDue);
  const admissions = await pending();
  assert.equal(admissions.length, 2);
  await report(other);
  await neitherClaimed(admissions);
});

test("a report allocated only to the first bill stops LINE for both open bills on the lease", async () => {
  const second = await bill("2030-04-01");
  await plan(beforeDue);
  await plan(beforeDue, second);
  const admissions = await pending();
  assert.equal(admissions.length, 2);
  const payment = await report();
  await db.query("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES($1,$2,$3,100000)",
    [ORG_ID, payment, first]);
  assert.deepEqual((await db.query("SELECT invoice_id FROM payment_allocations WHERE payment_id=$1", [payment])).rows, [{ invoice_id: first }]);
  await neitherClaimed(admissions);
});

test("unused combination, rent_reminder_mail off and LINE on: one send while a report waits", async () => {
  await setPlatform("rent_reminder_mail", { enabled: false, allowed_org_ids: [] });
  await report();
  await sentOnce(beforeDue, await plan(beforeDue, first, false), "rent_due");
});
