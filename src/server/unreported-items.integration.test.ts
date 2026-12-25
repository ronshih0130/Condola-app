// MGT-200-AC8: money already saved that is in no owner's report. Staff choose 「計入」 and it counts there once. Real writers, disposable database, synthetic data.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { closeMonth, generateStatement, recordPayment } from "./domain";
import { tx } from "./db";
import { asApiRole } from "./esign/line-source-guard.test";
import { approveExpense, createExpense } from "./expenses";
import { ORG_ID, USERS } from "./ids";
import { lockOwnerMonths } from "./owner-open-month";
import { recordStatementVersion } from "./owner-net-ledger";
import { calculateStatement } from "./statement-calculation";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { countUnreportedItem, listUnreportedItems } from "./unreported-items";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client, admin: Session, accountant: Session, manager: Session;
const text = async (sql: string, values: unknown[] = []) => (await db.query<{ v: string }>(sql, values)).rows[0].v;
// Three months that have ended, whatever day the test runs on. The comments call them November, December and January.
let nov: string, dec: string, jan: string;

const ownerContact = () => text("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,$2,true) RETURNING id::text AS v", [ORG_ID, `Synthetic owner ${randomUUID()}`]);
const owns = (property: string, contact: string, from: string, to: string | null = null) => db.query(
  "INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,effective_to,is_primary) VALUES($1,$2,$3,$4,$5,$6)", [ORG_ID, property, contact, from, to, !to]);
/** A property without an owner, one lease, and November's bill: a deposit line when asked, then rent of 10,000. */
async function home(deposit = 0) {
  const property = await text("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text AS v", [ORG_ID, `Unreported ${randomUUID()}`]);
  const unit = await text("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'A') RETURNING id::text AS v", [ORG_ID, property]);
  const tenant = await text("INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,'Synthetic tenant') RETURNING id::text AS v", [ORG_ID]);
  const lease = await text("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported','2026-01-01','TWD',0) RETURNING id::text AS v", [ORG_ID, property, unit]);
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, tenant]);
  const invoice = await text(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,status,period_start,period_end)
    VALUES($1,$2,$3,$4,'TWD',$5,'open',$5::date,($5::date+interval '1 month - 1 day')::date) RETURNING id::text AS v`, [ORG_ID, property, lease, randomUUID(), `${nov}-01`]);
  await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',1000000,1000000)", [ORG_ID, invoice]);
  if (deposit) await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,2,'deposit','Synthetic deposit',$3::bigint,$3::bigint)", [ORG_ID, invoice, deposit * 100]);
  return { property, unit, lease };
}
const pay = async (lease: string, amountMajor: number, paidOn: string) => {
  const paid = await recordPayment(admin, { leaseId: lease, amountMajor, paidOn, last5: "12345", reference: "", requestId: randomUUID() });
  return paid.paymentId;
};
const spend = async (propertyId: string, amount: string, incurredOn: string) => (await createExpense(admin, { propertyId, category: "repair", amountText: amount, incurredOn, description: "Synthetic repair" })).expenseId;
/** This property's items: [kind, id, amount, month]. */
const list = async (property: string, session = admin) => {
  const name = await text("SELECT name AS v FROM properties WHERE id=$1", [property]);
  return (await listUnreportedItems(session)).filter((i) => i.property === name).map((i) => [i.kind, i.id, Number(i.amount) / 100, i.month]);
};
const count = (kind: string, id: string, month: string, session = admin) => countUnreportedItem(session, { kind, id, month }, "Synthetic choice");
/** [rent, expenses] the report of a month counts now, in dollars. */
const sums = async (contact: string, month: string) => {
  const c = await tx(admin.userId, (client) => calculateStatement(client, ORG_ID, contact, month), { orgId: ORG_ID, environment: "live" });
  return [Number(c.rent) / 100, c.expenses.reduce((n, e) => n + Number(e.amount_minor), 0) / 100];
};
const issue = (contact: string, month: string) => generateStatement(admin, { ownerContactId: contact, month });

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  await db.query(`UPDATE organizations SET feature_flags = feature_flags || '{"brand_v2":true,"brand_v3":false,"billing_previews":false,"payment_results_v2":true,"notification_events_v2":false,"notification_center_v2":false}'::jsonb WHERE id=$1`, [ORG_ID]);
  await db.query("INSERT INTO platform_settings(key,value) VALUES('payment_results_v2',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [ORG_ID]);
  const login = async (role: "admin" | "accountant" | "manager"): Promise<Session> => {
    const sessionId = randomUUID();
    await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, USERS[role], randomUUID()]);
    return { userId: USERS[role], sessionId, email: "", name: role, kind: "staff", role, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
  };
  [admin, accountant, manager] = [await login("admin"), await login("accountant"), await login("manager")];
  const back = (n: number) => text("SELECT to_char(date_trunc('month', clock_timestamp() AT TIME ZONE 'Asia/Taipei') - make_interval(months => $1), 'YYYY-MM') AS v", [n]);
  [nov, dec, jan] = [await back(3), await back(2), await back(1)];
});
test.beforeEach(async () => { await db.query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]); });
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

test("money saved while the property had no owner: listed once the owner is added, and 「計入」 puts it in that owner's report exactly once", async () => {
  const f = await home();
  const paid = await pay(f.lease, 4000, `${nov}-28`), spent = await spend(f.property, "300", `${nov}-28`);
  assert.deepEqual(await list(f.property), [], "without an owner there is no report to be missing from");
  const owner = await ownerContact();
  await owns(f.property, owner, `${dec}-20`);
  const items = await list(f.property);
  assert.deepEqual(items.map((i) => i.join()).sort(), [["expense", spent, 300, dec], ["payment", paid, 4000, dec]].map((i) => i.join()).sort());
  assert.deepEqual(await sums(owner, dec), [0, 0], "nothing moves by itself");
  assert.deepEqual(await count("payment", paid, dec, accountant), { month: dec }, "whoever may make reports chooses");
  await count("expense", spent, dec);
  assert.deepEqual(await list(f.property), []);
  assert.deepEqual([await sums(owner, nov), await sums(owner, dec), await sums(owner, jan)], [[0, 0], [4000, 300], [0, 0]]);
  await assert.rejects(count("payment", paid, dec), /statementPreviewChanged/, "a second press changes nothing");
  const record = (await db.query("SELECT actor_user_id::text AS who, reason, changed_cols FROM audit_log WHERE table_name='payments' AND row_id=$1 AND action='update' ORDER BY id DESC LIMIT 1", [paid])).rows[0];
  assert.deepEqual([record.who, record.reason, [...record.changed_cols].sort()], [USERS.accountant, "Synthetic choice", ["bill_turn_on", "report_month"]]);
  await issue(owner, dec);
  assert.deepEqual(await list(f.property), [], "in the issued report");
  assert.deepEqual(await sums(owner, jan), [0, 0]);
});

test("the item's own month is closed: it still moves to the open month, and only that", async () => {
  const f = await home(), paid = await pay(f.lease, 4000, `${nov}-28`), spent = await spend(f.property, "300", `${nov}-28`);
  await closeMonth(admin, nov, "Synthetic");
  const owner = await ownerContact();
  // The owner had it in November already, but was added after November was closed.
  await owns(f.property, owner, `${nov}-01`);
  assert.deepEqual((await list(f.property)).map((i) => i[3]), [dec, dec]);
  await assert.rejects(db.query("UPDATE expenses SET amount_minor=1, report_month=$2 WHERE id=$1", [spent, `${dec}-01`]), /month is closed/);
  await assert.rejects(tx(admin.userId, (c) => c.query("UPDATE expenses SET report_month=$2 WHERE id=$1", [spent, `${jan}-01`]), { orgId: ORG_ID, environment: "live" }), /monthClosed/, "only to the month on the list");
  await count("expense", spent, dec);
  await count("payment", paid, dec);
  assert.deepEqual([await sums(owner, nov), await sums(owner, dec)], [[0, 0], [4000, 300]]);
});

test("a draft approved after its month's report was issued goes into the next open report by itself; what a report holds or will hold isn't listed", async () => {
  const f = await home(), owner = await ownerContact();
  await owns(f.property, owner, `${nov}-01`);
  const inReport = await pay(f.lease, 4000, `${nov}-10`), later = await spend(f.property, "50", `${dec}-05`);
  const draft = await text(`INSERT INTO expenses(org_id,property_id,category,description,currency,amount_minor,incurred_on,paid_by,bill_to,status)
    VALUES($1,$2,'repair','Synthetic draft','TWD',30000,$3,'manager_firm','owner','draft') RETURNING id::text AS v`, [ORG_ID, f.property, `${nov}-12`]);
  assert.deepEqual(await list(f.property), []);
  await issue(owner, nov);
  assert.deepEqual(await list(f.property), [], "a draft isn't money yet");
  await approveExpense(admin, draft, { seenPayer: "owner" });
  assert.equal(await text("SELECT to_char(report_month, 'YYYY-MM') AS v FROM expenses WHERE id=$1", [draft]), dec, "the approval chose the open month");
  assert.deepEqual(await list(f.property), [], "nothing left for staff to choose");
  await assert.rejects(count("expense", draft, dec), /statementPreviewChanged/, "it can't be counted a second time");
  assert.deepEqual([await sums(owner, nov), await sums(owner, dec)], [[4000, 0], [0, 350]]);
  assert.ok(inReport && later);
});

test("the month changed since staff looked: nothing is saved", async () => {
  const f = await home(), paid = await pay(f.lease, 4000, `${nov}-28`), owner = await ownerContact();
  await owns(f.property, owner, `${dec}-20`);
  await issue(owner, dec);
  await assert.rejects(count("payment", paid, dec), /statementPreviewChanged/);
  assert.deepEqual(await list(f.property), [["payment", paid, 4000, jan]]);
  await assert.rejects(count("payment", paid, jan, manager), /forbidden/, "a manager can see the list but doesn't make reports");
  assert.equal((await list(f.property, manager)).length, 1);
  await assert.rejects(countUnreportedItem({ ...manager, kind: "owner" } as Session, { kind: "payment", id: paid, month: jan }, ""), /forbidden/);
});

test("a deposit, and money no bill used yet, aren't listed", async () => {
  const f = await home(), owner = await ownerContact();
  const paid = await pay(f.lease, 4000, `${nov}-28`);
  await db.query("UPDATE payments SET is_deposit=true WHERE id=$1", [paid]);
  await owns(f.property, owner, `${dec}-20`);
  assert.deepEqual(await list(f.property), []);
  await db.query("UPDATE payments SET is_deposit=false WHERE id=$1", [paid]);
  assert.equal((await list(f.property)).length, 1);
  await db.query("DELETE FROM payment_allocations WHERE payment_id=$1", [paid]);
  assert.deepEqual(await list(f.property), []);
});

test("one bill paid in two parts, the second already reported: the first keeps its place on the bill, so no rent is counted twice or lost", async () => {
  const f = await home(6000), owner = await ownerContact();
  const first = await pay(f.lease, 8000, `${nov}-28`);
  await owns(f.property, owner, `${dec}-20`);
  await pay(f.lease, 8000, `${dec}-22`);
  await issue(owner, dec);
  const december = (await sums(owner, dec))[0];
  await count("payment", first, jan);
  const january = (await sums(owner, jan))[0];
  assert.equal(december + january, 10000, "the whole rent, and none of the deposit");
  assert.equal((await sums(owner, dec))[0], december, "the issued report still adds up the same");
});

test("saved under the old rule after its month was reported: it takes what that report left of the bill, not the same rent again", async () => {
  const f = await home(6000), owner = await ownerContact();
  await owns(f.property, owner, `${nov}-01`);
  await pay(f.lease, 8000, `${nov}-20`);
  await issue(owner, nov);
  const november = (await sums(owner, nov))[0];
  // Dated before the reported one, confirmed after the report. The code before MGT-200 stored no month.
  const late = await pay(f.lease, 8000, `${nov}-10`);
  await db.query("UPDATE payments SET report_month=NULL WHERE id=$1", [late]);
  assert.deepEqual(await list(f.property), [["payment", late, 10000 - november, dec]], "the list says what the report will gain");
  await count("payment", late, dec);
  assert.deepEqual([(await sums(owner, nov))[0], (await sums(owner, dec))[0]], [november, 10000 - november]);
});

test("the same when that report is from before details were kept", async () => {
  const f = await home(6000), owner = await ownerContact();
  await owns(f.property, owner, `${dec}-01`);
  await pay(f.lease, 8000, `${dec}-20`);
  const december = (await sums(owner, dec))[0];
  // Only the report's own row, like an old one: nothing says which payments it holds.
  await db.query(`INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,issued_at)
    VALUES($1,$2,'TWD',$3::date,($3::date+interval '1 month - 1 day')::date,'issued',clock_timestamp())`, [ORG_ID, owner, `${dec}-01`]);
  const late = await pay(f.lease, 8000, `${nov}-28`);
  await db.query("UPDATE payments SET report_month=NULL WHERE id=$1", [late]);
  assert.deepEqual(await list(f.property), [["payment", late, 10000 - december, jan]]);
  await count("payment", late, jan);
  assert.equal(await text("SELECT bill_turn_on::text AS v FROM payments WHERE id=$1", [late]), `${dec}-21`, "right after the reported one");
});

test("a payment that also covers a deposit: the list shows only what the owner's report gains; a deposit alone isn't listed", async () => {
  const f = await home(20000), paid = await pay(f.lease, 30000, `${nov}-28`), owner = await ownerContact();
  await owns(f.property, owner, `${dec}-20`);
  assert.deepEqual(await list(f.property), [["payment", paid, 10000, dec]]);
  await count("payment", paid, dec);
  assert.deepEqual(await sums(owner, dec), [10000, 0]);
  const g = await home(5000);
  await db.query("DELETE FROM invoice_lines WHERE charge_type='rent' AND invoice_id IN (SELECT id FROM invoices WHERE lease_id=$1)", [g.lease]);
  await pay(g.lease, 5000, `${nov}-28`);
  await owns(g.property, owner, `${dec}-20`);
  assert.deepEqual(await list(g.property), []);
});

test("a correction of the old month and 「計入」 at the same time: the item is in one report", async () => {
  const f = await home(), owner = await ownerContact();
  await owns(f.property, owner, `${nov}-01`);
  await issue(owner, nov);
  const draft = await text(`INSERT INTO expenses(org_id,property_id,category,description,currency,amount_minor,incurred_on,paid_by,bill_to,status)
    VALUES($1,$2,'repair','Synthetic draft','TWD',30000,$3,'manager_firm','owner','draft') RETURNING id::text AS v`, [ORG_ID, f.property, `${nov}-12`]);
  await approveExpense(admin, draft, { seenPayer: "owner" });
  const statement = await text("SELECT id::text AS v FROM owner_statements WHERE owner_contact_id=$1", [owner]);
  await db.query("INSERT INTO platform_settings(key,value) VALUES('owner_net_ledger',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [ORG_ID]);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags || '{"owner_net_ledger":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  let correction: Promise<{ state: string }> | undefined;
  // 「計入」 holds the owner months and has moved the expense, but isn't saved yet when the correction starts.
  await tx(admin.userId, async (c) => {
    await lockOwnerMonths(c, ORG_ID);
    await c.query("UPDATE expenses SET report_month=$2 WHERE id=$1", [draft, `${dec}-01`]);
    correction = recordStatementVersion(admin, { statementId: statement, requestId: randomUUID(), reason: "Synthetic correction" });
    await new Promise((done) => setTimeout(done, 700));
  }, { orgId: ORG_ID, environment: "live" });
  assert.equal((await correction!).state, "recorded");
  const held = await text(`SELECT count(*)::int AS v FROM app.owner_statement_details d WHERE d.statement_id=$1 AND d.detail->'lines' @> jsonb_build_array(jsonb_build_object('expense_id',$2::text))`, [statement, draft]);
  assert.equal(Number(held), 0, "the corrected November leaves it to December");
  assert.deepEqual(await sums(owner, dec), [0, 300]);
  await db.query("UPDATE organizations SET feature_flags=feature_flags-'owner_net_ledger' WHERE id=$1", [ORG_ID]);
});

test("two owners: the item is on the list until it is in a report, then counts in the month open for both", async () => {
  const f = await home(), [a, b] = [await ownerContact(), await ownerContact()];
  const paid = await pay(f.lease, 4000, `${nov}-28`);
  await owns(f.property, a, `${dec}-20`);
  await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,is_primary) VALUES($1,$2,$3,$4,false)", [ORG_ID, f.property, b, `${dec}-20`]);
  await issue(a, dec);
  assert.deepEqual(await list(f.property), [["payment", paid, 4000, jan]]);
  await count("payment", paid, jan);
  assert.deepEqual([await sums(a, jan), await sums(b, jan), await sums(b, dec)], [[4000, 0], [4000, 0], [0, 0]]);
});

test("the function answers this company's staff only", async () => {
  const ask = () => tx(USERS.owner, async (c) => { await asApiRole(c, "authenticated"); return c.query("SELECT * FROM app.unreported_owner_items($1::uuid)", [ORG_ID]); });
  await assert.rejects(ask(), (error: Error) => (error.cause as { code?: string } | undefined)?.code === "42501");
  const rights = await db.query("SELECT has_function_privilege(r,'app.unreported_owner_items(uuid,uuid)','EXECUTE') AS ok FROM unnest(ARRAY['anon','authenticated','service_role']) r");
  assert.deepEqual(rights.rows.map((r) => r.ok), [false, true, true]);
});
