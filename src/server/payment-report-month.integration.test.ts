// MGT-200: a payment keeps its real date and counts once, in the owner's first open report. Real writers, disposable database, synthetic data.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { decideBankMatch } from "./bank-matching";
import { buildStoredConsent } from "./consent";
import { approveMatch, closeMonth, confirmPayment, generateStatement, recordPayment, reversePayment } from "./domain";
import { tx } from "./db";
import { asApiRole } from "./esign/line-source-guard.test";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { lockOwnerMonths } from "./owner-open-month";
import { expenseReportMonth, previewPaymentMonth } from "./payment-report-month";
import { statementRoster } from "./queries";
import { calculateStatement } from "./statement-calculation";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
let db: Client, admin: Session;
const text = async (sql: string, values: unknown[] = []) => (await db.query<{ v: string }>(sql, values)).rows[0].v;
// Three months that have ended, whatever day the test runs on. The comments call them November, December and January.
let nov: string, dec: string, jan: string;

const login = async (userId: string) => {
  const sessionId = randomUUID();
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '1 hour')", [sessionId, userId, randomUUID()]);
  return sessionId;
};
const ownerContact = (name = "Synthetic owner") => text("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,$2,true) RETURNING id::text AS v", [ORG_ID, name]);
const owns = (property: string, contact: string, from: string, to: string | null = null) => db.query(
  "INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,effective_to) VALUES($1,$2,$3,$4,$5)", [ORG_ID, property, contact, from, to]);
async function fee(contact: string, percentBp: number, from: string) {
  const rule = await text("INSERT INTO fee_rules(org_id,name,purpose,kind,percent_bp,currency) VALUES($1,'Synthetic fee','management_fee','percent',$2,'TWD') RETURNING id::text AS v", [ORG_ID, percentBp]);
  await db.query("UPDATE management_agreements SET effective_to=$3 WHERE org_id=$1 AND owner_contact_id=$2 AND effective_to IS NULL", [ORG_ID, contact, from]);
  await db.query("INSERT INTO management_agreements(org_id,owner_contact_id,fee_rule_id,effective_from) VALUES($1,$2,$3,$4)", [ORG_ID, contact, rule, from]);
}
/** A property with one lease, and bills of rent 10,000 and electricity 500. */
async function home(owner: string | null = "new", from = "2020-01-01") {
  const userId = randomUUID(), consent = buildStoredConsent("signup");
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [userId, `${userId}@example.test`]);
  await db.query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)", [userId, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  const contact = await text("INSERT INTO contacts(org_id,user_id,is_tenant,display_name) VALUES($1,$2,true,'Synthetic tenant') RETURNING id::text AS v", [ORG_ID, userId]);
  const property = await text("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text AS v", [ORG_ID, `Late ${userId}`]);
  const unit = await text("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'A') RETURNING id::text AS v", [ORG_ID, property]);
  const id = await text("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported','2026-01-01','TWD',0) RETURNING id::text AS v", [ORG_ID, property, unit]);
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, id, contact]);
  let ownerId = "";
  if (owner) { ownerId = owner === "new" ? await ownerContact() : owner; await owns(property, ownerId, from); await fee(ownerId, 1000, "2020-01-01"); }
  const tenant: Session = { ...admin, userId, sessionId: await login(userId), kind: "tenant", role: null, consent };
  return { id, property, owner: ownerId, tenant };
}
async function bill(f: { id: string; property: string }, month: string) {
  const invoice = await text(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,status,period_start,period_end)
    VALUES($1,$2,$3,$4,'TWD',$5,'open',$5::date,($5::date+interval '1 month - 1 day')::date) RETURNING id::text AS v`, [ORG_ID, f.property, f.id, randomUUID(), `${month}-01`]);
  await db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor)
    VALUES($1,$2,1,'rent','Synthetic rent',1000000,1000000),($1,$2,2,'utility','Synthetic electricity',50000,50000)`, [ORG_ID, invoice]);
  return invoice;
}
const pay = (session: Session, leaseId: string, amountMajor: number, paidOn: string, requestId: string = randomUUID()) =>
  recordPayment(session, { leaseId, amountMajor, paidOn, last5: "12345", reference: "", requestId });
const stored = async (id: string) => (await db.query<{ day: string; month: string | null; status: string }>(
  "SELECT paid_on::text AS day, to_char(report_month,'YYYY-MM') AS month, status::text FROM payments WHERE id=$1", [id])).rows[0];
const report = (contact: string, month: string) => generateStatement(admin, { ownerContactId: contact, month });
const calc = (contact: string, month: string) => tx(admin.userId, (c) => calculateStatement(c, ORG_ID, contact, month), { orgId: ORG_ID, environment: "live" });
/** What a correction of that month's report would say. */
const amounts = async (contact: string, month: string) => { const c = await calc(contact, month);
  return [c.rent, c.companyUtility, c.fee, c.closing, ...c.payments.flatMap((p) => p.allocations.map((a) => `${p.id}:${a.attributed.rent}:${a.attributed.utility}`))].map(String); };
/** [rent, electricity] the report of a month counts now. */
const sums = async (contact: string, month: string) => { const c = await calc(contact, month); return [Number(c.rent) / 100, Number(c.companyUtility) / 100]; };
const issued = async (contact: string) => (await db.query(`SELECT to_char(period_start,'YYYY-MM') AS month, rent_received_minor::int/100 AS rent,
  other_income_minor::int/100 AS other, management_fee_minor::int/100 AS fee FROM owner_statements WHERE owner_contact_id=$1 ORDER BY 1`, [contact])).rows;

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  await db.query(`UPDATE organizations SET feature_flags = feature_flags || '{"brand_v2":true,"brand_v3":false,"billing_previews":false,"payment_results_v2":true,"notification_events_v2":false,"notification_center_v2":false}'::jsonb WHERE id=$1`, [ORG_ID]);
  await db.query("INSERT INTO platform_settings(key,value) VALUES('payment_results_v2',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [ORG_ID]);
  admin = { userId: USERS.admin, sessionId: await login(USERS.admin), email: "", name: "admin", kind: "staff", role: "admin", orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
  const back = (n: number) => text("SELECT to_char(date_trunc('month', clock_timestamp() AT TIME ZONE 'Asia/Taipei') - make_interval(months => $1), 'YYYY-MM') AS v", [n]);
  [nov, dec, jan] = [await back(3), await back(2), await back(1)];
});
test.beforeEach(async () => { await db.query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]); });
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

test("paid 30 November, recorded after November is closed: December's report shows it, November doesn't change, and three months count it once", async () => {
  const f = await home();
  await bill(f, nov);
  const first = await pay(admin, f.id, 4000, `${nov}-05`);
  assert.deepEqual([first.status === "confirmed" && first.reportMonth, (await stored(first.paymentId)).month], [null, null], "an open month: nothing is stored");
  await report(f.owner, nov);
  await closeMonth(admin, nov, "Synthetic");
  const before = await amounts(f.owner, nov), late = await pay(admin, f.id, 6000, `${nov}-28`);
  assert.equal(late.status === "confirmed" && late.reportMonth, dec);
  assert.deepEqual(await stored(late.paymentId), { day: `${nov}-28`, month: dec, status: "confirmed" });
  assert.deepEqual(await amounts(f.owner, nov), before, "a correction of November would find the same money");
  assert.deepEqual([await sums(f.owner, nov), await sums(f.owner, dec), await sums(f.owner, jan)], [[4000, 0], [6000, 0], [0, 0]]);
  assert.deepEqual((await calc(f.owner, dec)).payments.map((p) => p.paid_on), [`${nov}-28`], "the report keeps the real date");
  await report(f.owner, dec);
  await report(f.owner, jan);
  assert.deepEqual(await issued(f.owner), [{ month: nov, rent: 4000, other: 0, fee: 400 }, { month: dec, rent: 6000, other: 0, fee: 600 }, { month: jan, rent: 0, other: 0, fee: 0 }]);
});

test("an issued report is enough, two in a row are skipped, and the fee is the one of the month it counts in", async () => {
  const f = await home();
  await bill(f, nov);
  await report(f.owner, nov); await report(f.owner, dec);
  await fee(f.owner, 2000, `${jan}-01`);
  const late = await pay(admin, f.id, 10000, `${nov}-20`);
  assert.equal((await stored(late.paymentId)).month, jan);
  await report(f.owner, jan);
  assert.deepEqual((await issued(f.owner)).map((r) => [r.rent, r.fee]), [[0, 0], [0, 0], [10000, 2000]]);
});

test("a late payment pays what the issued reports left open, never the same rent twice", async () => {
  const f = await home();
  await bill(f, nov);
  await pay(admin, f.id, 10000, `${dec}-10`);
  await report(f.owner, nov); await report(f.owner, dec);
  const before = await amounts(f.owner, dec), late = await pay(admin, f.id, 500, `${nov}-28`);
  assert.equal((await stored(late.paymentId)).month, jan);
  assert.deepEqual([await sums(f.owner, dec), await sums(f.owner, jan)], [[10000, 0], [0, 500]]);
  assert.deepEqual(await amounts(f.owner, dec), before);
});

test("reported before the closing and confirmed after it; two late ones; one reversed later", async () => {
  const f = await home();
  await bill(f, nov);
  const reported = await pay(f.tenant, f.id, 3000, `${nov}-15`);
  assert.deepEqual(await stored(reported.paymentId), { day: `${nov}-15`, month: null, status: "submitted" });
  await report(f.owner, nov);
  await db.query("INSERT INTO month_closes(org_id,period_month,closed_by) VALUES($1,$2,$3)", [ORG_ID, `${nov}-01`, USERS.admin]);
  await confirmPayment(admin, reported.paymentId);
  const after = await pay(f.tenant, f.id, 2000, `${nov}-20`);
  await confirmPayment(admin, after.paymentId);
  assert.deepEqual([(await stored(reported.paymentId)).month, (await stored(after.paymentId)).month], [dec, dec]);
  assert.deepEqual([await sums(f.owner, nov), await sums(f.owner, dec)], [[0, 0], [5000, 0]]);
  // Closing or reporting December afterwards doesn't move them again.
  await report(f.owner, dec);
  assert.deepEqual([(await stored(reported.paymentId)).month, (await stored(after.paymentId)).month], [dec, dec]);
  await reversePayment(admin, after.paymentId, "Synthetic reversal");
  assert.deepEqual(await stored(after.paymentId), { day: `${nov}-20`, month: dec, status: "reversed" });
  assert.deepEqual([await sums(f.owner, nov), await sums(f.owner, dec), await sums(f.owner, jan)], [[0, 0], [3000, 0], [0, 0]]);
});

test("the owner of that day gets the money, not the one who has the property now", async () => {
  const f = await home(), next = await ownerContact("Synthetic next owner");
  await db.query("UPDATE property_owners SET effective_to=$3 WHERE org_id=$1 AND property_id=$2", [ORG_ID, f.property, `${dec}-01`]);
  await owns(f.property, next, `${dec}-01`); await fee(next, 1000, "2020-01-01");
  await bill(f, nov);
  await report(f.owner, nov); await closeMonth(admin, nov, "Synthetic");
  assert.equal((await statementRoster(admin, dec)).some((row) => row.owner_id === f.owner), false);
  const late = await pay(admin, f.id, 10000, `${nov}-28`);
  assert.equal((await stored(late.paymentId)).month, dec);
  assert.deepEqual([await sums(f.owner, dec), await sums(next, dec)], [[10000, 0], [0, 0]]);
  assert.equal((await statementRoster(admin, dec)).some((row) => row.owner_id === f.owner), true, "the former owner still has a report to get");
  // December's own rent and expense are the next owner's alone.
  await bill(f, dec); await pay(admin, f.id, 10000, `${dec}-10`);
  await db.query("INSERT INTO expenses(org_id,property_id,category,description,currency,amount_minor,incurred_on,paid_by,bill_to,status) VALUES($1,$2,'cleaning','Synthetic','TWD',30000,$3,'manager_firm','owner','approved')", [ORG_ID, f.property, `${dec}-12`]);
  await report(f.owner, dec); await report(next, dec);
  const lastly = async (contact: string) => { const row = (await issued(contact)).at(-1)!; return [row.month, row.rent, Number(await text("SELECT expenses_minor::text AS v FROM owner_statements WHERE owner_contact_id=$1 ORDER BY period_start DESC LIMIT 1", [contact])) / 100]; };
  assert.deepEqual([await lastly(f.owner), await lastly(next)], [[dec, 10000, 0], [dec, 9500, 300]]);
});

test("nobody had the property that day: the first owner after it; an archived owner gets no report, and nobody else gets the money", async () => {
  const on = async (property: string, day: string) => (await db.query<{ id: string }>("SELECT id::text FROM app.property_owners_on($1,$2,$3) AS id ORDER BY 1", [ORG_ID, property, day])).rows.map((r) => r.id);
  const f = await home("new", `${dec}-20`), next = await ownerContact("Synthetic next owner");
  await db.query("UPDATE property_owners SET effective_to=$3 WHERE org_id=$1 AND property_id=$2", [ORG_ID, f.property, `${dec}-22`]);
  await owns(f.property, next, `${dec}-22`);
  assert.deepEqual([await on(f.property, `${nov}-28`), await on(f.property, `${dec}-21`), await on(f.property, `${dec}-22`)], [[f.owner], [f.owner], [next]]);
  const both = await ownerContact("Synthetic second owner"); await owns(f.property, both, `${dec}-20`);
  assert.deepEqual(await on(f.property, `${nov}-28`), [f.owner, both].sort(), "two owners from the same day");
  await db.query("UPDATE contacts SET archived_at=now() WHERE id = ANY($1::uuid[])", [[f.owner, both]]);
  assert.deepEqual([await on(f.property, `${nov}-28`), await on(f.property, `${dec}-22`)], [[], [next]]);
});

test("a late Taipower bill goes to the owner of its last day, once, also after the property changed hands", async () => {
  // Sold on the 1st, and sold in the middle of the month the bill counts in.
  for (const sold of [`${dec}-01`, `${dec}-15`]) {
    const f = await home(), next = await ownerContact("Synthetic next owner");
    await report(f.owner, nov);
    await db.query("UPDATE property_owners SET effective_to=$3 WHERE org_id=$1 AND property_id=$2", [ORG_ID, f.property, sold]);
    await owns(f.property, next, sold); await fee(next, 1000, "2020-01-01");
    const item = { orgId: ORG_ID, propertyId: f.property, currency: "TWD", day: `${nov}-28` };
    const month = await tx(admin.userId, (c) => expenseReportMonth(c, item, true), { orgId: ORG_ID, environment: "live" });
    assert.equal(month, `${dec}-01`);
    await db.query("INSERT INTO expenses(org_id,property_id,category,description,currency,amount_minor,incurred_on,paid_by,bill_to,status,report_month) VALUES($1,$2,'utility','Synthetic bill','TWD',300000,$3,'manager_firm','owner','posted',$4)", [ORG_ID, f.property, item.day, month]);
    const bills = async (contact: string, at: string) => (await calc(contact, at)).expenses.map((e) => Number(e.amount_minor) / 100);
    assert.deepEqual([await bills(f.owner, dec), await bills(next, dec), await bills(next, jan)], [[3000], [], []], `sold ${sold}`);
    assert.equal((await statementRoster(admin, dec)).some((row) => row.owner_id === f.owner), true, "the former owner has a report to get");
  }
});

test("an owner added by the import today, two owners, and no owner", async () => {
  const today = await text("SELECT current_date::text AS v"), imported = await home("new", today);
  await bill(imported, nov); await report(imported.owner, nov);
  assert.equal((await stored((await pay(admin, imported.id, 100, `${nov}-28`)).paymentId)).month, today.slice(0, 7), "their first report, not the month after November's (AC7)");
  assert.deepEqual([await sums(imported.owner, dec), await sums(imported.owner, today.slice(0, 7))], [[0, 0], [100, 0]]);

  const shared = await home(), second = await ownerContact("Synthetic second owner");
  await owns(shared.property, second, "2020-01-01"); await fee(second, 1000, "2020-01-01");
  await bill(shared, nov); await report(shared.owner, nov); await report(second, dec);
  assert.equal((await stored((await pay(admin, shared.id, 100, `${nov}-28`)).paymentId)).month, jan, "the first month open for both");
  assert.deepEqual([await sums(shared.owner, jan), await sums(second, jan)], [[100, 0], [100, 0]]);

  const nobody = await home(null);
  await bill(nobody, nov); await db.query("INSERT INTO month_closes(org_id,period_month,closed_by) VALUES($1,$2,$3)", [ORG_ID, `${nov}-01`, USERS.admin]);
  assert.equal((await stored((await pay(admin, nobody.id, 100, `${nov}-28`)).paymentId)).month, null);
});

test("a bank match fixes the month too, on both pages, with payment results on or off", async () => {
  // The newer bank page refuses the older one's writes, so each match runs with its own page on.
  const page = (newer: boolean) => db.query("UPDATE organizations SET feature_flags = feature_flags || jsonb_build_object('bank_matching',$2::boolean) WHERE id=$1", [ORG_ID, newer]);
  await db.query("INSERT INTO platform_settings(key,value) VALUES('bank_matching',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [ORG_ID]);
  const f = await home();
  await bill(f, nov); await report(f.owner, nov);
  const account = await text("INSERT INTO bank_accounts(org_id,property_id,nickname,currency) VALUES($1,$2,'Synthetic','TWD') RETURNING id::text AS v", [ORG_ID, f.property]);
  const file = await text("INSERT INTO files(org_id,storage_bucket,storage_path,file_name,mime_type,size_bytes,uploaded_by) VALUES($1,'bank-imports',$2,'synthetic.csv','text/csv',1,$3) RETURNING id::text AS v", [ORG_ID, randomUUID(), USERS.admin]);
  const imported = await text("INSERT INTO bank_statement_imports(org_id,bank_account_id,file_id,status,uploaded_by) VALUES($1,$2,$3,'completed',$4) RETURNING id::text AS v", [ORG_ID, account, file, USERS.admin]);
  let line = 0;
  const suggested = async () => {
    const amount = 700 - ++line; // Each its own: equal ones on one day would be asked about (MGT-226).
    const payment = (await pay(f.tenant, f.id, amount, `${nov}-15`)).paymentId;
    const bank = await text("INSERT INTO bank_transactions(org_id,bank_account_id,import_id,row_number,posted_on,amount_minor,currency,raw,status,dedupe_hash) VALUES($1,$2,$3,$4,$5,$7::bigint,'TWD','{}','suggested',$6) RETURNING id::text AS v", [ORG_ID, account, imported, line, `${nov}-15`, randomUUID(), amount * 100]);
    return { payment, bank, suggestion: await text("INSERT INTO bank_match_suggestions(org_id,bank_transaction_id,payment_id,score,reasons,status) VALUES($1,$2,$3,1,'{}','suggested') RETURNING id::text AS v", [ORG_ID, bank, payment]) };
  };
  try {
    for (const results of [true, false]) {
      await db.query("UPDATE organizations SET feature_flags = feature_flags || jsonb_build_object('payment_results_v2',$2::boolean) WHERE id=$1", [ORG_ID, results]);
      const older = await suggested(); await page(false);
      await approveMatch(admin, older.suggestion);
      const newer = await suggested(); await page(true);
      assert.equal(await decideBankMatch(admin, { bankId: newer.bank, suggestionId: newer.suggestion, decision: "match", reason: "confirmed_amount" }), true);
      for (const { payment } of [older, newer]) assert.deepEqual(await stored(payment), { day: `${nov}-15`, month: dec, status: "confirmed" }, `payment results ${results}`);
    }
  } finally { await db.query(`UPDATE organizations SET feature_flags = feature_flags || '{"payment_results_v2":true,"bank_matching":false}'::jsonb WHERE id=$1`, [ORG_ID]); }
});

test("a payment saved while the month is being closed counts in the next one, never in neither", async () => {
  const f = await home();
  await bill(f, nov);
  const closer = new Client({ connectionString: process.env.DATABASE_URL }); await closer.connect();
  try {
    await closer.query("BEGIN");
    await closer.query("SELECT set_config('request.jwt.claim.role','service_role',true)");
    await lockOwnerMonths(closer, ORG_ID);
    const saving = pay(admin, f.id, 800, `${nov}-28`);
    for (let i = 0; !(await db.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%lock_owner_months%'")).rowCount; i++) {
      assert.ok(i < 200, "the payment never waited for the closing"); await new Promise((resolve) => setTimeout(resolve, 25));
    }
    await closer.query("INSERT INTO month_closes(org_id,period_month,closed_by) VALUES($1,$2,$3)", [ORG_ID, `${nov}-01`, USERS.admin]);
    await closer.query("COMMIT");
    assert.equal((await stored((await saving).paymentId)).month, dec);
  } finally { await closer.end(); }
});

test("a repeat of a saved payment gives the month it was saved with", async () => {
  const f = await home(), request = randomUUID();
  await bill(f, nov); await report(f.owner, nov);
  const saved = await pay(admin, f.id, 100, `${nov}-28`, request);
  await report(f.owner, dec);
  assert.deepEqual(await pay(admin, f.id, 100, `${nov}-28`, request), saved);
  assert.equal(saved.status === "confirmed" && saved.reportMonth, dec);
});

test("asking for the month stores nothing, and only the company's staff can ask", async () => {
  const f = await home();
  await bill(f, nov); await report(f.owner, nov);
  const payment = { orgId: ORG_ID, propertyId: f.property, currency: "TWD", day: `${nov}-28` };
  const ask = (user: string, org = ORG_ID) => tx(user, async (c) => { await asApiRole(c, "authenticated"); return previewPaymentMonth(c, { ...payment, orgId: org }); }, undefined, { isolation: "repeatable read", readOnly: true });
  assert.deepEqual(await ask(USERS.admin), { month: dec, start: null });
  assert.equal(await tx(USERS.admin, (c) => previewPaymentMonth(c, { ...payment, day: `${dec}-02` })), null);
  await assert.rejects(ask(USERS.tenant)); await assert.rejects(ask(USERS.admin, ORG2_ID));
  const rights = (await db.query(`SELECT proname, prosecdef, has_function_privilege('anon',oid,'EXECUTE') AS anon, has_function_privilege('public',oid,'EXECUTE') AS everyone,
    has_function_privilege('authenticated',oid,'EXECUTE') AS staff FROM pg_proc WHERE proname IN ('payment_report_month','property_owners_on') ORDER BY 1`)).rows;
  assert.deepEqual(rights, [{ proname: "payment_report_month", prosecdef: true, anon: false, everyone: false, staff: true },
    { proname: "property_owners_on", prosecdef: false, anon: false, everyone: false, staff: true }]);
  // Nothing but a later month's first day fits, and only on a confirmed or reversed payment.
  const late = await pay(admin, f.id, 100, `${nov}-28`), reported = await pay(f.tenant, f.id, 100, `${dec}-02`);
  for (const [id, value] of [[late.paymentId, `${dec}-02`], [late.paymentId, "2020-01-01"], [reported.paymentId, `${dec}-01`]])
    await assert.rejects(db.query("UPDATE payments SET report_month=$2 WHERE id=$1", [id, value]), { code: "23514" });
});
