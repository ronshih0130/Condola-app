// MGT-200-AC7: money dated before an owner's first report counts in the first report that can still change. Real writers, disposable database, synthetic data.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { buildStoredConsent } from "./consent";
import { closeMonth, generateStatement, recordPayment } from "./domain";
import { tx } from "./db";
import { asApiRole } from "./esign/line-source-guard.test";
import { approveExpense, createExpense, insertPostedRepairExpense, updateExpense, voidExpense } from "./expenses";
import { ORG_ID, USERS } from "./ids";
import { ownerFirstReportItems } from "./owner-first-report-items";
import { recordStatementVersion } from "./owner-net-ledger";
import { expenseMoneyMonth, leaseMoneyMonth } from "./payment-month-note";
import { expenseReportMonth } from "./payment-report-month";
import { statementRoster } from "./queries";
import { calculateStatement } from "./statement-calculation";
import { changeTaipowerPayer, recordTaipowerBill } from "./taipower-bill";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client, admin: Session;
const text = async (sql: string, values: unknown[] = []) => (await db.query<{ v: string }>(sql, values)).rows[0].v;
// Three months that have ended, whatever day the test runs on. The comments call them November, December and January.
let nov: string, dec: string, jan: string;

const ownerContact = () => text("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,$2,true) RETURNING id::text AS v", [ORG_ID, `Synthetic owner ${randomUUID()}`]);
const owns = (property: string, contact: string, from: string, to: string | null = null) => db.query(
  "INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,effective_to) VALUES($1,$2,$3,$4,$5)", [ORG_ID, property, contact, from, to]);
/** A property with one lease and November's rent of 10,000. */
async function home(owner?: string, from?: string) {
  const property = await text("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text AS v", [ORG_ID, `First ${randomUUID()}`]);
  const unit = await text("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'A') RETURNING id::text AS v", [ORG_ID, property]);
  const tenant = await text("INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,'Synthetic tenant') RETURNING id::text AS v", [ORG_ID]);
  const lease = await text("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported','2026-01-01','TWD',0) RETURNING id::text AS v", [ORG_ID, property, unit]);
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, tenant]);
  const invoice = await text(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,status,period_start,period_end)
    VALUES($1,$2,$3,$4,'TWD',$5,'open',$5::date,($5::date+interval '1 month - 1 day')::date) RETURNING id::text AS v`, [ORG_ID, property, lease, randomUUID(), `${nov}-01`]);
  await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',1000000,1000000)", [ORG_ID, invoice]);
  if (owner && from) await owns(property, owner, from);
  return { property, unit, lease };
}
const pay = (lease: string, amountMajor: number, paidOn: string) => recordPayment(admin, { leaseId: lease, amountMajor, paidOn, last5: "12345", reference: "", requestId: randomUUID() });
const spend = (propertyId: string, amount: string, incurredOn: string) => createExpense(admin, { propertyId, category: "repair", amountText: amount, incurredOn, description: "Synthetic repair" });
const row = async (table: "payments" | "expenses", id: string) => (await db.query<{ day: string; month: string | null }>(
  `SELECT ${table === "payments" ? "paid_on" : "incurred_on"}::text AS day, to_char(report_month,'YYYY-MM') AS month FROM ${table} WHERE id=$1`, [id])).rows[0];
/** [rent, expenses] the report of a month counts now, in dollars. */
const sums = async (contact: string, month: string) => {
  const c = await tx(admin.userId, (client) => calculateStatement(client, ORG_ID, contact, month), { orgId: ORG_ID, environment: "live" });
  return [Number(c.rent) / 100, c.expenses.reduce((n, e) => n + Number(e.amount_minor), 0) / 100];
};
const none = [0, 0];
const listed = async (contact: string, month: string) => (await statementRoster(admin, month)).some((r) => r.owner_id === contact);

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  await db.query(`UPDATE organizations SET feature_flags = feature_flags || '{"brand_v2":true,"brand_v3":false,"billing_previews":false,"payment_results_v2":true,"notification_events_v2":false,"notification_center_v2":false}'::jsonb WHERE id=$1`, [ORG_ID]);
  await db.query("INSERT INTO platform_settings(key,value) VALUES('payment_results_v2',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [ORG_ID]);
  const sessionId = randomUUID();
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, USERS.admin, randomUUID()]);
  admin = { userId: USERS.admin, sessionId, email: "", name: "admin", kind: "staff", role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
  const back = (n: number) => text("SELECT to_char(date_trunc('month', clock_timestamp() AT TIME ZONE 'Asia/Taipei') - make_interval(months => $1), 'YYYY-MM') AS v", [n]);
  [nov, dec, jan] = [await back(3), await back(2), await back(1)];
});
test.beforeEach(async () => { await db.query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]); });
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

test("imported 20 December, November still open: a payment, a typed expense and a Taipower bill of 28 November all count in December, once", async () => {
  const owner = await ownerContact(), f = await home(owner, `${dec}-20`);
  assert.deepEqual([await listed(owner, nov), await listed(owner, dec)], [false, true]);
  assert.deepEqual(await leaseMoneyMonth(admin, f.lease, `${nov}-28`), { month: dec, start: dec });
  assert.deepEqual(await expenseMoneyMonth(admin, f.property, `${nov}-28`), { month: dec, start: dec });
  const paid = await pay(f.lease, 4000, `${nov}-28`), spent = await spend(f.property, "300", `${nov}-28`);
  assert.deepEqual([paid.status === "confirmed" && paid.reportMonth, paid.status === "confirmed" && paid.reportStart], [dec, dec]);
  assert.deepEqual(await row("payments", paid.paymentId), { day: `${nov}-28`, month: dec });
  assert.deepEqual(await row("expenses", spent.expenseId), { day: `${nov}-28`, month: dec });
  assert.equal(await tx(admin.userId, (c) => expenseReportMonth(c, { orgId: ORG_ID, propertyId: f.property, currency: "TWD", day: `${nov}-28` }, true), { orgId: ORG_ID, environment: "live" }), `${dec}-01`, "the rule the Taipower bill asks");
  assert.deepEqual([await sums(owner, nov), await sums(owner, dec), await sums(owner, jan)], [none, [4000, 300], none]);
  // A real Taipower bill for November, entered after it: its last day is before the owner's first report too.
  await db.query("UPDATE organizations SET feature_flags = feature_flags || '{\"brand_v3\":true}'::jsonb WHERE id=$1", [ORG_ID]);
  try {
    await changeTaipowerPayer(admin, f.property, "company");
    assert.deepEqual(await recordTaipowerBill(admin, { unitId: f.unit, amountMajor: 600, from: `${nov}-01`, to: `${nov}-28` }), { reportMonth: `${dec}-01` });
  } finally { await db.query("UPDATE organizations SET feature_flags = feature_flags || '{\"brand_v3\":false}'::jsonb WHERE id=$1", [ORG_ID]); }
  assert.deepEqual([await sums(owner, nov), await sums(owner, dec)], [none, [4000, 900]]);
  // In the owner's first month, but before the day they were added: December's own money.
  await pay(f.lease, 1000, `${dec}-05`);
  assert.deepEqual(await sums(owner, dec), [5000, 900]);
});

test("the first month is closed or reported: the next one, and the note says both", async () => {
  const owner = await ownerContact(), f = await home(owner, `${dec}-20`);
  await generateStatement(admin, { ownerContactId: owner, month: dec });
  assert.deepEqual(await expenseMoneyMonth(admin, f.property, `${nov}-28`), { month: jan, start: dec });
  const spent = await spend(f.property, "300", `${nov}-28`), paid = await pay(f.lease, 4000, `${nov}-28`);
  assert.deepEqual([(await row("expenses", spent.expenseId)).month, (await row("payments", paid.paymentId)).month], [jan, jan]);
  assert.deepEqual(await sums(owner, jan), [4000, 300]);

  const second = await ownerContact(), g = await home(second, `${dec}-20`);
  await closeMonth(admin, nov, "Synthetic");
  assert.deepEqual(await row("expenses", (await spend(g.property, "300", `${nov}-28`)).expenseId), { day: `${nov}-28`, month: dec }, "a closed November no longer refuses it");
  await db.query("INSERT INTO month_closes(org_id,period_month,closed_by) VALUES($1,$2,$3)", [ORG_ID, `${dec}-01`, USERS.admin]);
  assert.deepEqual(await row("expenses", (await spend(g.property, "200", `${nov}-28`)).expenseId), { day: `${nov}-28`, month: jan });
  await assert.rejects(spend(g.property, "100", `${dec}-28`), /monthClosed/, "in the owner's own closed month nothing changes");
});

test("a change of owner: money from before it stays with the owner of that date", async () => {
  const [before, after] = [await ownerContact(), await ownerContact()], f = await home();
  await owns(f.property, before, "2020-01-01", `${dec}-20`);
  await owns(f.property, after, `${dec}-20`);
  assert.equal(await leaseMoneyMonth(admin, f.lease, `${nov}-28`), null);
  const paid = await pay(f.lease, 4000, `${nov}-28`), spent = await spend(f.property, "300", `${nov}-28`);
  assert.deepEqual([(await row("payments", paid.paymentId)).month, (await row("expenses", spent.expenseId)).month], [null, null]);
  assert.deepEqual([await sums(before, nov), await sums(after, dec)], [[4000, 300], none]);
});

test("two properties imported in different months: the first month is the owner's, not the property's", async () => {
  const owner = await ownerContact(), old = await home(owner, `${nov}-10`), added = await home(owner, `${jan}-20`);
  assert.equal(await leaseMoneyMonth(admin, old.lease, `${nov}-05`), null);
  const paid = await pay(added.lease, 4000, `${nov}-28`), spent = await spend(added.property, "300", `${nov}-28`);
  assert.deepEqual([(await row("payments", paid.paymentId)).month, (await row("expenses", spent.expenseId)).month], [null, null]);
  assert.deepEqual([await sums(owner, nov), await sums(owner, dec), await sums(owner, jan)], [[4000, 300], none, none]);
});

test("a cost dated in a month whose report is delivered counts in the next open one: typed, approved late, from a vendor, moved there", async () => {
  const owner = await ownerContact(), f = await home(owner, "2020-01-01");
  const fields = { propertyId: f.property, category: "repair", amountText: "500", description: "Synthetic repair" };
  const before = (await spend(f.property, "700", `${nov}-10`)).expenseId;
  const draft = await text(`INSERT INTO expenses(org_id,property_id,category,description,currency,amount_minor,incurred_on,paid_by,bill_to,status,created_by)
    VALUES($1,$2,'repair','Synthetic draft','TWD',20000,$3,'manager_firm','owner','draft',$4) RETURNING id::text AS v`, [ORG_ID, f.property, `${nov}-15`, USERS.admin]);
  const moved = (await spend(f.property, "500", `${dec}-05`)).expenseId;
  await generateStatement(admin, { ownerContactId: owner, month: nov });
  assert.deepEqual(await expenseMoneyMonth(admin, f.property, `${nov}-28`), { month: dec, start: null }, "the note under the date");

  const typed = (await spend(f.property, "300", `${nov}-28`)).expenseId;
  await approveExpense(admin, draft, { seenPayer: "owner" });
  const vendor = await tx(admin.userId, (c) => insertPostedRepairExpense(c, admin, { propertyId: f.property, unitId: f.unit, ticketId: null as unknown as string, vendorName: "Synthetic vendor",
    description: "Synthetic vendor cost", currency: "TWD", amountCents: 10000, incurredOn: `${nov}-20`, billTo: "owner" }), { orgId: ORG_ID, environment: "live" });
  await updateExpense(admin, moved, { ...fields, incurredOn: `${nov}-27` });
  assert.deepEqual(await Promise.all([typed, draft, vendor.expenseId, moved].map((id) => row("expenses", id))),
    [28, 15, 20, 27].map((day) => ({ day: `${nov}-${day}`, month: dec })), "each keeps its real date");
  const booked = await db.query<{ day: string }>("SELECT DISTINCT effective_date::text AS day FROM ledger_transactions t JOIN expenses e ON e.ledger_transaction_id = t.id WHERE e.id = ANY($1::uuid[])",
    [[typed, draft, vendor.expenseId, moved]]);
  assert.deepEqual(booked.rows, [{ day: `${dec}-01` }], "booked in the month they count in");
  assert.deepEqual(await row("expenses", before), { day: `${nov}-10`, month: null }, "what the report holds stays");
  assert.deepEqual([(await sums(owner, nov))[1], (await sums(owner, dec))[1]], [700, 300 + 200 + 100 + 500], "each once");

  // Back to a date in the open month: its own month again.
  await updateExpense(admin, moved, { ...fields, incurredOn: `${dec}-06` });
  assert.deepEqual(await row("expenses", moved), { day: `${dec}-06`, month: null });
  // A change that isn't about the money leaves the month alone, also when another report is out by then.
  await generateStatement(admin, { ownerContactId: owner, month: dec });
  await updateExpense(admin, typed, { ...fields, amountText: "300", incurredOn: `${nov}-28`, description: "Synthetic, edited" });
  assert.deepEqual(await row("expenses", typed), { day: `${nov}-28`, month: dec });
  await closeMonth(admin, nov, "Synthetic");
  await assert.rejects(spend(f.property, "100", `${nov}-28`), /monthClosed/, "a closed month still refuses a typed cost");
});

test("a vendor's cost from a closed month keeps its real date too and counts in the first month that is still open", async () => {
  const owner = await ownerContact(), f = await home(owner, "2020-01-01"), without = await home();
  const vendor = (home: { property: string; unit: string }) => tx(admin.userId, (c) => insertPostedRepairExpense(c, admin, { propertyId: home.property, unitId: home.unit,
    ticketId: null as unknown as string, vendorName: "Synthetic vendor", description: "Synthetic vendor cost", currency: "TWD", amountCents: 10000, incurredOn: `${nov}-20`, billTo: "owner" }), { orgId: ORG_ID, environment: "live" });
  await generateStatement(admin, { ownerContactId: owner, month: dec });
  await db.query("INSERT INTO month_closes(org_id,period_month,closed_by) VALUES($1,$2,$3)", [ORG_ID, `${nov}-01`, USERS.admin]);
  assert.deepEqual(await row("expenses", (await vendor(f)).expenseId), { day: `${nov}-20`, month: jan }, "November is closed, December delivered");
  assert.deepEqual(await sums(owner, jan), [0, 100]);
  assert.deepEqual(await row("expenses", (await vendor(without)).expenseId), { day: `${nov}-20`, month: dec }, "no owner yet: only the closed month moves it");
});

test("a cost that only the corrected report holds can't be moved or voided, so it is never deducted twice", async () => {
  const owner = await ownerContact(), f = await home(owner, "2020-01-01");
  await generateStatement(admin, { ownerContactId: owner, month: nov });
  // Saved before the rule: dated in the delivered month, with no later month.
  const old = await text(`INSERT INTO expenses(org_id,property_id,category,description,currency,amount_minor,incurred_on,paid_by,bill_to,status,created_by)
    VALUES($1,$2,'repair','Synthetic old cost','TWD',30000,$3,'manager_firm','owner','posted',$4) RETURNING id::text AS v`, [ORG_ID, f.property, `${nov}-28`, USERS.admin]);
  const fields = { propertyId: f.property, category: "repair", amountText: "300", description: "Synthetic old cost" };
  await db.query("INSERT INTO platform_settings(key,value) VALUES('owner_net_ledger',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [ORG_ID]);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags || '{"owner_net_ledger":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  try {
    const statement = await text("SELECT id::text AS v FROM owner_statements WHERE owner_contact_id=$1", [owner]);
    assert.equal((await recordStatementVersion(admin, { statementId: statement, requestId: randomUUID(), reason: "Synthetic correction" })).state, "recorded");
  } finally {
    await db.query("UPDATE organizations SET feature_flags=feature_flags-'owner_net_ledger' WHERE id=$1", [ORG_ID]);
  }
  await assert.rejects(updateExpense(admin, old, { ...fields, incurredOn: `${nov}-27` }), /expenseLocked/);
  await assert.rejects(voidExpense(admin, old, "Synthetic"), /expenseLocked/);
  await assert.rejects(db.query("UPDATE expenses SET amount_minor=1 WHERE id=$1", [old]), /on an issued statement/, "the database refuses it as well");
  await updateExpense(admin, old, { ...fields, incurredOn: `${nov}-28`, description: "Synthetic, renamed" });
  assert.deepEqual([(await sums(owner, nov))[1], (await sums(owner, dec))[1]], [300, 0]);
});

test("an expense moved to another date or property is placed again; a repair approved later follows the same rule", async () => {
  const owner = await ownerContact(), f = await home(owner, `${dec}-20`), g = await home(await ownerContact(), "2020-01-01");
  const fields = { propertyId: f.property, category: "repair", amountText: "300", description: "Synthetic repair" };
  const { expenseId } = await spend(f.property, "300", `${nov}-28`);
  await updateExpense(admin, expenseId, { ...fields, incurredOn: `${dec}-22` });
  assert.deepEqual(await row("expenses", expenseId), { day: `${dec}-22`, month: null });
  await updateExpense(admin, expenseId, { ...fields, incurredOn: `${nov}-27` });
  assert.deepEqual(await row("expenses", expenseId), { day: `${nov}-27`, month: dec });
  await updateExpense(admin, expenseId, { ...fields, propertyId: g.property, incurredOn: `${nov}-27` });
  assert.deepEqual(await row("expenses", expenseId), { day: `${nov}-27`, month: null });

  const draft = await text(`INSERT INTO expenses(org_id,property_id,category,description,currency,amount_minor,incurred_on,paid_by,bill_to,status,created_by)
    VALUES($1,$2,'repair','Synthetic draft','TWD',50000,$3,'manager_firm','owner','draft',$4) RETURNING id::text AS v`, [ORG_ID, f.property, `${nov}-15`, USERS.admin]);
  // Its approval places it again: December's report may be issued in between.
  await updateExpense(admin, draft, { ...fields, amountText: "500", incurredOn: `${nov}-16` });
  assert.deepEqual(await row("expenses", draft), { day: `${nov}-16`, month: dec });
  await generateStatement(admin, { ownerContactId: owner, month: dec });
  await updateExpense(admin, draft, { ...fields, amountText: "500", incurredOn: `${nov}-16`, description: "Synthetic, edited" });
  assert.deepEqual(await row("expenses", draft), { day: `${nov}-16`, month: jan }, "an edit names the month that is open now");
  await approveExpense(admin, draft, { seenPayer: "owner" });
  assert.deepEqual(await row("expenses", draft), { day: `${nov}-16`, month: jan });
  assert.deepEqual([await sums(owner, dec), await sums(owner, jan)], [none, [0, 500]]);
});

test("the owner reads the line under their own items only; an archived former owner's money goes to nobody else", async () => {
  const userId = randomUUID(), sessionId = randomUUID(), consent = buildStoredConsent("signup"), owner = await ownerContact(), f = await home(owner, `${dec}-20`);
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [userId, `${userId}@example.test`]);
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [userId, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, userId, randomUUID()]);
  await db.query("UPDATE contacts SET user_id=$2 WHERE id=$1", [owner, userId]);
  const early = await pay(f.lease, 4000, `${nov}-28`); await spend(f.property, "300", `${nov}-28`);
  await pay(f.lease, 1000, `${dec}-22`); await spend(f.property, "200", `${dec}-22`);
  await generateStatement(admin, { ownerContactId: owner, month: dec });
  const statement = await text("SELECT id::text AS v FROM owner_statements WHERE owner_contact_id=$1", [owner]);
  const mine: Session = { ...admin, userId, sessionId, kind: "owner", role: null, consent };
  assert.deepEqual((await ownerFirstReportItems(mine, statement)).sort((a, b) => Number(a.amount) - Number(b.amount)),
    [{ payment: null, text: "Synthetic repair", amount: "30000" }, { payment: early.paymentId, text: null, amount: "400000" }]);
  const other = await ownerContact(); await home(other, `${dec}-20`); await generateStatement(admin, { ownerContactId: other, month: dec });
  assert.deepEqual(await ownerFirstReportItems(mine, await text("SELECT id::text AS v FROM owner_statements WHERE owner_contact_id=$1", [other])), []);
  assert.deepEqual(await tx(userId, async (c) => { await asApiRole(c, "authenticated");
    return (await c.query("SELECT * FROM app.owner_first_report_items((SELECT id FROM owner_statements WHERE owner_contact_id=$1))", [other])).rows; }), []);

  const [before, after] = [await ownerContact(), await ownerContact()], g = await home();
  await owns(g.property, before, "2020-01-01", `${dec}-18`); await owns(g.property, after, `${dec}-20`);
  await db.query("UPDATE contacts SET archived_at=now() WHERE id=$1", [before]);
  const paid = await pay(g.lease, 4000, `${nov}-28`);
  assert.equal((await row("payments", paid.paymentId)).month, null);
  assert.deepEqual([await sums(after, dec), await sums(after, jan)], [none, none]);
});

test("only signed-in callers can ask, and nobody learns another company's or owner's months", async () => {
  const rights = (await db.query(`SELECT proname, prosecdef, has_function_privilege('anon',oid,'EXECUTE') AS anon, has_function_privilege('public',oid,'EXECUTE') AS everyone
    FROM pg_proc WHERE proname IN ('open_month_from','owned_in_month','owner_first_report_items','owner_report_start','preview_open_month') ORDER BY 1`)).rows;
  assert.deepEqual(rights, [["open_month_from", true], ["owned_in_month", false], ["owner_first_report_items", true], ["owner_report_start", false], ["preview_open_month", true]]
    .map(([proname, prosecdef]) => ({ proname, prosecdef, anon: false, everyone: false })));
  const owner = await ownerContact(); await home(owner, `${dec}-20`);
  const ask = (user: string, sql: string) => tx(user, async (c) => { await asApiRole(c, "authenticated"); return (await c.query<{ v: string | null }>(sql, [ORG_ID, owner, `${nov}-28`])).rows[0].v; });
  const start = "SELECT app.owner_report_start($1,$2,'TWD',$3)::text AS v";
  assert.equal(await ask(USERS.admin, start), `${dec}-01`);
  assert.equal(await ask(USERS.tenant, start), null, "row security leaves a tenant nothing to read");
  await assert.rejects(ask(USERS.tenant, "SELECT app.open_month_from($1,$2,'TWD',$3,$3)::text AS v"));
});

test("the report list and the rule ask the same question: every month the rule gives has the owner on its list", async () => {
  const owner = await ownerContact(), f = await home();
  // Two ownerships with a gap: gone in December, back in January.
  await owns(f.property, owner, `${nov}-05`, `${dec}-01`);
  const g = await home(owner, `${jan}-15`);
  for (const [property, day] of [[f.property, `${nov}-28`], [g.property, `${dec}-10`]] as const) {
    const month = (await expenseMoneyMonth(admin, property, day))?.month ?? day.slice(0, 7);
    assert.equal(await listed(owner, month), true, `${day} counts in ${month}`);
  }
  assert.equal(await listed(owner, dec), false);
});
