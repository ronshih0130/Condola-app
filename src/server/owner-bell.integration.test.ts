// PLT-55 (the owner's line about a reported payment) and PLT-74-AC7 (an owner has joined): both in the bell only.
// A cloned disposable database and synthetic people. Nothing is sent.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { decisionSession, selectOwnerAccount, setOwnerPaymentFlags, syntheticOwner } from "./b062-owner-payments.test.fixture";
import { sessionLanding } from "./b064-notification-landing";
import { changeTenantReport } from "./b117-report-change";
import { confirmPayment, recordPayment, rejectPayment } from "./domain";
import { ORG_ID, USERS } from "./ids";
import { centerSessionOpen, centerSessionPage } from "./notification-center";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const WAITING = "租客回報已繳，待你確認", FINISHED = "此筆繳款回報已無需確認";
const PAGE = ["owner_proxy_confirm", "mgt176_payee_s1"];
const oldBrand = process.env.BRAND_V2, oldFetch = globalThis.fetch;
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client;

test.before(() => {
  process.env.BRAND_V2 = "true";
  globalThis.fetch = async () => { throw new Error("Nothing is sent in this test"); };
});
test.beforeEach(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  await setOwnerPaymentFlags(db, true);
  // Every channel is open, so a message that went out would leave a row. The owner's reminder by LINE stays off.
  await setOwnerPaymentFlags(db, true, ["brand_v2", "brand_v3", "tenant_report_edit", "handoff_notifications_v3", "notification_events_v2"]);
  await setOwnerPaymentFlags(db, false, ["owner_payment_reminders", "line_owner_portal"]);
});
test.afterEach(async () => {
  const done = clone;
  clone = undefined;
  if (done) try { await db.end(); } finally { await done.cleanup(); }
});
test.after(() => {
  globalThis.fetch = oldFetch;
  if (oldBrand === undefined) delete process.env.BRAND_V2; else process.env.BRAND_V2 = oldBrand;
});

const one = async (sql: string, values: unknown[]) => (await db.query<{ id: string }>(sql, values)).rows[0].id;
type Line = ["rent" | "utility", number];
/** An owner without LINE who collects the rent, their tenant, and one open bill a month with these lines (minor units). */
async function home(bills: Record<string, Line[]> = { "2026-12-01": [["rent", 1500000]] }) {
  const owner = await syntheticOwner(db);
  owner.session.locale = "zh-TW";
  const payer = await decisionSession(db, USERS.tenant, "tenant");
  const manager = { ...await decisionSession(db, USERS.manager, "staff", "manager"), locale: "zh-TW" as const };
  const contact = await one("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant AND archived_at IS NULL LIMIT 1", [ORG_ID, payer.userId]);
  const property = await one("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'Synthetic property','TW','TWD','Asia/Taipei') RETURNING id", [ORG_ID]);
  await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary,effective_from) VALUES($1,$2,$3,10000,true,current_date-365)", [ORG_ID, property, owner.contact]);
  const unit = await one("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'Synthetic') RETURNING id", [ORG_ID, property]);
  const lease = await one("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported',current_date-60,current_date+365,'TWD',0) RETURNING id", [ORG_ID, property, unit]);
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, contact]);
  await selectOwnerAccount(db, ORG_ID, property, lease, owner.contact);
  for (const [month, lines] of Object.entries(bills)) await bill({ property, lease }, month, lines);
  return { owner, payer, manager, property, lease };
}
async function bill(at: { property: string; lease: string }, month: string, lines: Line[]) {
  const invoice = await one("INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status) VALUES($1,$2,$3,$4,'TWD',$5::date,$5::date,'open') RETURNING id", [ORG_ID, at.property, at.lease, randomUUID(), month]);
  for (const [index, [chargeType, minor]] of lines.entries()) {
    await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,$3,$4,'Synthetic',$5::bigint,$5::bigint)", [ORG_ID, invoice, index + 1, chargeType, minor]);
  }
}
type Home = Awaited<ReturnType<typeof home>>;
const report = async (f: Home, amountMajor = 15000, paidOn = "2026-11-29") =>
  (await recordPayment(f.payer, { leaseId: f.lease, amountMajor, paidOn, last5: "12345", reference: "" })).paymentId;
const confirm = (f: Home, payment: string) => confirmPayment(f.manager, payment, { proxyOwnerConfirmed: true, proxyOwnerContactId: f.owner.contact });

/** The rows of one kind in this person's bell, as the page shows them. */
async function rows(session: Session, kind: string) {
  return (await centerSessionPage(session)).items.filter(item => item.kind === kind);
}
const lines = async (session: Session) => (await rows(session, "owner_payment_reported")).map(row => [row.title, ...row.lines ?? []]);
/** Where a tap on this row leads. */
async function tap(session: Session, recipient: string) {
  return (await sessionLanding(session, await centerSessionOpen(session, recipient), { billCursor: async () => ({ found: false }) })).location;
}
const written = async (kind: string) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM app.b120_handoff_events WHERE org_id=$1 AND kind=$2", [ORG_ID, kind])).rows[0].n;
/** Messages for LINE or Email that belong to a line of this kind. */
const messages = async (kind: string) => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM app.b120_handoff_deliveries d
  JOIN app.b120_handoff_recipients r ON r.id=d.recipient_id JOIN app.b120_handoff_events e ON e.id=r.event_id WHERE e.kind=$1`, [kind])).rows[0].n;
const staffLines = async (session: Session) => (await centerSessionPage(session)).items.map(item => item.kind).filter(kind => kind.startsWith("payment_report"));

for (const [name, bills, amount, line] of [
  ["rent alone", { "2026-12-01": [["rent", 1500000]] }, 15000, "12 月租金，NT$15,000"],
  ["rent and electricity", { "2026-12-01": [["rent", 1500000], ["utility", 80000]] }, 15800, "12 月帳單，NT$15,800"],
  ["December and January", { "2026-12-01": [["rent", 1500000], ["utility", 80000]], "2027-01-01": [["rent", 1500000]] }, 30800, "2026 年 12 月–2027 年 1 月帳單，NT$30,800"],
] as [string, Record<string, Line[]>, number, string][]) {
  test(`PLT-55 bell: page on, one line for ${name}, for an owner without LINE and with the reminder switched off`, async () => {
    const f = await home(bills);
    await db.query("INSERT INTO app.b120_handoff_preferences(org_id,persona,contact_id,handoff_action,handoff_result) VALUES($1,'owner',$2,false,false)", [ORG_ID, f.owner.contact]);
    const payment = await report(f, amount);
    const [row, ...more] = await rows(f.owner.session, "owner_payment_reported");
    assert.deepEqual([row.title, row.lines, row.place, row.read_at, more.length], [WAITING, [line], "Synthetic property", null, 0]);
    assert.equal(await tap(f.owner.session, row.recipient_id), `/o?payment=${payment}`);
    assert.equal(await messages("owner_payment_reported"), 0);
    assert.equal(await written("owner_payment_reported"), 1);
  });
}

test("PLT-55 bell: page off, no line for the owner, and the staff's notices are the same", async () => {
  const seen: string[][] = [];
  for (const on of [true, false]) {
    await setOwnerPaymentFlags(db, on, ["owner_proxy_confirm"]);
    const f = await home(), payment = await report(f);
    await changeTenantReport(f.payer, { paymentId: payment, requestId: randomUUID(), kind: "withdraw" });
    seen.push(await staffLines(f.manager));
    assert.equal(await written("owner_payment_reported"), 1, on ? "written while the page is on" : "nothing new while it is off");
    if (!on) assert.deepEqual(await rows(f.owner.session, "owner_payment_reported"), []);
  }
  assert.deepEqual(seen, [["payment_report_withdrawn"], ["payment_report_withdrawn", "payment_report_withdrawn"]]);
});

test("PLT-55 bell: the page is turned off while a report waits, and staff can still confirm it", async () => {
  const f = await home(), payment = await report(f);
  const [row] = await rows(f.owner.session, "owner_payment_reported");
  await setOwnerPaymentFlags(db, false, PAGE);
  await confirm(f, payment);
  assert.equal((await db.query("SELECT status FROM payments WHERE id=$1", [payment])).rows[0].status, "confirmed");
  assert.deepEqual((await db.query("SELECT amount_minor::text FROM payment_allocations WHERE payment_id=$1", [payment])).rows, [{ amount_minor: "1500000" }]);
  assert.equal(row.title, WAITING);
});

test("PLT-55 bell: the page is turned off while a report waits, and the owner's line neither shows nor opens", async () => {
  const f = await home(), payment = await report(f);
  const [row] = await rows(f.owner.session, "owner_payment_reported");
  await setOwnerPaymentFlags(db, false, PAGE);
  assert.deepEqual(await rows(f.owner.session, "owner_payment_reported"), []);
  assert.equal(await centerSessionOpen(f.owner.session, row.recipient_id), null);
  assert.equal((await db.query("SELECT 1 FROM app.b028_center_reads WHERE recipient_id=$1", [row.recipient_id])).rowCount, 0);
  await setOwnerPaymentFlags(db, true, PAGE);
  assert.deepEqual(await lines(f.owner.session), [[WAITING, "12 月租金，NT$15,000"]]);
  assert.equal(await tap(f.owner.session, row.recipient_id), `/o?payment=${payment}`);
});

for (const [how, finish] of [
  ["confirmed", confirm],
  ["rejected", (f, payment) => rejectPayment(f.manager, payment, "Synthetic reason", { quiet: true, bell: true })],
  ["withdrawn", (f, payment) => changeTenantReport(f.payer, { paymentId: payment, requestId: randomUUID(), kind: "withdraw" })],
] as [string, (f: Home, payment: string) => Promise<unknown>][]) {
  test(`PLT-55 bell: a report that was ${how} asks for nothing and keeps its second line`, async () => {
    const f = await home({ "2026-12-01": [["rent", 1500000], ["utility", 80000]] }), payment = await report(f, 15800);
    await finish(f, payment);
    const kept = [[FINISHED, "12 月帳單，NT$15,800"]];
    assert.deepEqual(await lines(f.owner.session), kept);
    const [row] = await rows(f.owner.session, "owner_payment_reported");
    assert.equal(await tap(f.owner.session, row.recipient_id), "/o");
    // What comes later on the same lease changes nothing in it.
    if (how === "confirmed") return;
    await bill(f, "2027-01-01", [["rent", 1500000]]);
    const next = await report(f, 15800, "2026-12-20");
    await confirm(f, next);
    assert.deepEqual(await lines(f.owner.session), [...kept, ...kept]);
  });
}

test("PLT-55 bell: a corrected report keeps its one line, with the new amount and the payment it is now", async () => {
  const f = await home(), payment = await report(f);
  const changed = await changeTenantReport(f.payer, { paymentId: payment, requestId: randomUUID(), kind: "edit", amountMajor: 9000, paidOn: "2026-11-30", last5: "54321" });
  assert.equal(changed.state, "changed");
  assert.deepEqual(await lines(f.owner.session), [[WAITING, "12 月租金，NT$9,000"]]);
  const [row] = await rows(f.owner.session, "owner_payment_reported");
  const now = await one("SELECT id FROM payments WHERE replaces_payment_id=$1", [payment]);
  assert.equal(await tap(f.owner.session, row.recipient_id), `/o?payment=${now}`);
  await confirm(f, now);
  assert.deepEqual(await lines(f.owner.session), [[FINISHED, "12 月租金，NT$9,000"]]);
});

test("PLT-55 bell: only the owner who still collects this rent sees the line", async () => {
  const f = await home(), other = await syntheticOwner(db, ORG_ID, "Another synthetic owner");
  await db.query("UPDATE property_owners SET ownership_bp=5000 WHERE property_id=$1", [f.property]);
  await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary,effective_from) VALUES($1,$2,$3,5000,false,current_date-365)", [ORG_ID, f.property, other.contact]);
  await report(f);
  const [row] = await rows(f.owner.session, "owner_payment_reported");
  for (const session of [other.session, f.payer, f.manager]) {
    assert.deepEqual(await rows(session, "owner_payment_reported"), []);
    assert.equal(await centerSessionOpen(session, row.recipient_id), null);
  }
  await db.query("UPDATE leases SET payee_bank_account_id=NULL WHERE id=$1", [f.lease]);
  assert.deepEqual(await rows(f.owner.session, "owner_payment_reported"), []);
  assert.equal(await centerSessionOpen(f.owner.session, row.recipient_id), null);
});

test("PLT-74-AC7: staff who may invite an owner see that the owner has joined, also while the owner's page is off", async () => {
  await setOwnerPaymentFlags(db, false, PAGE);
  const owner = await syntheticOwner(db, ORG_ID, "王小明");
  const invitation = await one("INSERT INTO invitations(org_id,kind,contact_id,code_hash,invited_by) VALUES($1,'owner',$2,$3,$4) RETURNING id", [ORG_ID, owner.contact, randomUUID(), USERS.admin]);
  const accept = () => db.query("UPDATE invitations SET status='accepted',accepted_by=$2,accepted_at=now() WHERE id=$1", [invitation, owner.session.userId]);
  await accept(); await accept();
  for (const [user, role] of [[USERS.admin, "admin"], [USERS.manager, "manager"]] as const) {
    const staff = { ...await decisionSession(db, user, "staff", role), locale: "zh-TW" as const };
    const [row, ...more] = await rows(staff, "owner_joined");
    assert.deepEqual([row.title, more.length], ["王小明已加入", 0]);
    assert.equal((await tap(staff, row.recipient_id)).split("?")[0], `/m/owners/${owner.contact}`);
  }
  const invited = (await db.query<{ id: string }>("SELECT r.principal_id::text AS id FROM app.b120_handoff_recipients r JOIN app.b120_handoff_events e ON e.id=r.event_id WHERE e.kind='owner_joined'")).rows.map(row => row.id);
  const allowed = (await db.query<{ id: string }>("SELECT user_id::text AS id FROM org_members WHERE org_id=$1 AND status='active' AND 'leases.edit'=ANY(app.b017_effective(org_id,user_id))", [ORG_ID])).rows.map(row => row.id);
  assert.deepEqual(invited.sort(), allowed.sort());
  assert.deepEqual(await rows(owner.session, "owner_joined"), []);
  assert.equal(await messages("owner_joined"), 0);
  assert.equal(await written("tenant_joined"), 0);
});

test("PLT-55 / PLT-74-AC7: after the undo nothing of this is written or shown, and it can be applied again", async () => {
  const f = await home();
  await report(f);
  const file = "20261231235775_owner_bell_lines.sql";
  // Spec-Change: VEN-33 and the LINE message about the owner's decision change the same functions later, so their undos come first.
  await db.query(readFileSync("scripts/rollback/20261231235825_owner_decided_line.sql", "utf8"));
  await db.query(readFileSync("scripts/rollback/20261231235815_ven33_vendor_line_connect.sql", "utf8"));
  await db.query(readFileSync(`scripts/rollback/${file}`, "utf8"));
  assert.deepEqual((await centerSessionPage(f.owner.session)).items, []);
  await report(await home());
  assert.equal(await written("owner_payment_reported"), 1);
  await db.query(readFileSync(`supabase/migrations/${file}`, "utf8"));
  assert.deepEqual(await lines(f.owner.session), [[WAITING, "12 月租金，NT$15,000"]]);
});
