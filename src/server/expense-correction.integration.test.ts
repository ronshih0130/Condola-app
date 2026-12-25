// MGT-198-AC8 on a disposable clone, with the real writers: a wrong expense on an issued owner report is put right on the next one.
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { monthCloseReadiness } from "./b3-month-close";
import { closeMonth, generateStatement, recordPayment, reversePayment } from "./domain";
import { tx } from "./db";
import { createExpense, updateExpense, voidExpense } from "./expenses";
import { FlowError } from "./errors";
import { incomeReportCsv } from "./b3-income-report-csv";
import { incomeExpenseExportData, type IncomeReportInput } from "./b3-income-report";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { saveOwnerFee } from "./owner-fee";
import { recordStatementVersion } from "./owner-net-ledger";
import { readReportLeft } from "./report-left-over";
import { leftSum, reportLines } from "./report-left-over-rules";
import { calculateStatement } from "./statement-calculation";
import { resolveStatements } from "./statement-current";
import { statementLines } from "./statement-groups";
import type { ExpensePayer } from "./statement-corrections";
import { taipowerView } from "./taipower-bill";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";
import { confirmElectricityReview, reviewElectricity } from "./utility-correction";
import { confirmUtilityRun, prepareUtilityRun } from "./utility-posting";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined;
type Corrections = typeof import("./statement-corrections");
// Loaded in the first hook, so that on a version without them every case says what is missing.
let correctReportedExpense: Corrections["correctReportedExpense"], correctUnpaidBill: Corrections["correctUnpaidBill"], ownerReportMarks: Corrections["ownerReportMarks"], previewBillCorrection: Corrections["previewBillCorrection"], previewExpenseCorrection: Corrections["previewExpenseCorrection"], readExpenseCorrections: Corrections["readExpenseCorrections"], settleExpenseCorrections: Corrections["settleExpenseCorrections"], unpaidBillFor: Corrections["unpaidBillFor"];
let correctionRow: typeof import("./correction-notes").correctionRow, correctionText: typeof import("./expense-correction-view").correctionText;
let db: Client, admin: Session, accountant: Session;
// Five months that have ended, the oldest first. The names are only names.
let sep: string, oct: string, nov: string, dec: string, jan: string, after: string;
const text = async (sql: string, values: unknown[] = []) => (await db.query<{ v: string }>(sql, values)).rows[0]?.v;

test.before(async () => {
  const missing = () => assert.fail("an expense on an issued owner report can't be put right");
  ({ correctReportedExpense, correctUnpaidBill, ownerReportMarks, previewBillCorrection, previewExpenseCorrection, readExpenseCorrections, settleExpenseCorrections, unpaidBillFor } = await import("./statement-corrections").catch(missing));
  ({ correctionRow } = await import("./correction-notes").catch(missing));
  ({ correctionText } = await import("./expense-correction-view").catch(missing));
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  await db.query(`UPDATE organizations SET feature_flags = feature_flags || '{"brand_v2":true,"brand_v3":true,"billing_previews":false,"owner_net_ledger":true,"monthly_report_delivery":true,"notification_events_v2":false}'::jsonb WHERE id=$1`, [ORG_ID]);
  for (const key of ["owner_net_ledger", "monthly_report_delivery"]) await db.query("INSERT INTO platform_settings(key,value) VALUES($2,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text))) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value", [ORG_ID, key]);
  const session = async (userId: string, role: "admin" | "accountant"): Promise<Session> => {
    const sessionId = randomUUID();
    await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')", [sessionId, userId, randomUUID()]);
    return { userId, sessionId, email: "", name: role, kind: "staff", role, orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
  };
  [admin, accountant] = [await session(USERS.admin, "admin"), await session(USERS.accountant, "accountant")];
  const back = (n: number) => text("SELECT to_char(date_trunc('month', clock_timestamp() AT TIME ZONE 'Asia/Taipei') - make_interval(months => $1), 'YYYY-MM') AS v", [n]);
  [sep, oct, nov, dec, jan, after] = [await back(5), await back(4), await back(3), await back(2), await back(1), await back(0)];
});
test.beforeEach(async () => { await db.query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]); });
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

async function newOwner() {
  const id = await text("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic owner',true) RETURNING id::text AS v", [ORG_ID]);
  assert.deepEqual(await saveOwnerFee(admin, { ownerId: id, kind: "none" }), { ok: true });
  return id;
}
const brand3 = (on: boolean) => db.query("UPDATE organizations SET feature_flags = feature_flags || jsonb_build_object('brand_v3',$2::boolean) WHERE id=$1", [ORG_ID, on]);
/** 月結. Its checks of the whole company belong to 3.0 and have their own tests. */
async function close(month: string) {
  await brand3(false);
  try { await closeMonth(accountant, month, "Synthetic"); } finally { await brand3(true); }
}
/** 支出 of 收支報表 for one property: [the month's total, [the correction lines]]. */
async function income(property: string, month: string, more: IncomeReportInput = {}) {
  const { totals, rows } = await incomeExpenseExportData(admin, { month, property, ...more });
  return [Number(totals[0]?.expenseMinor ?? 0) / 100, rows.filter((r) => r.kind === "expenseCorrection").map((r) => Number(r.amountMinor) / 100).sort((a, b) => a - b)];
}
/** A property with a lease and a rent bill of 100,000 for each month, or `rent` and `utility` as asked. No fee, so the room for expenses is the rent that came in. */
async function home(owner?: string, from = "2020-01-01", to: string | null = null, { rent = 100000, utility = 0 } = {}) {
  const property = await text("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei') RETURNING id::text AS v", [ORG_ID, `Synthetic ${randomUUID().slice(0, 8)}`]);
  const unit = await text("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'A') RETURNING id::text AS v", [ORG_ID, property]);
  const tenant = await text("INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,'Synthetic tenant') RETURNING id::text AS v", [ORG_ID]);
  const lease = await text("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported','2025-01-01','TWD',0) RETURNING id::text AS v", [ORG_ID, property, unit]);
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, tenant]);
  for (const month of [sep, oct, nov, dec, jan]) {
    const invoice = await text(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,status,period_start,period_end)
      VALUES($1,$2,$3,$4,'TWD',$5,'open',$5::date,($5::date+interval '1 month - 1 day')::date) RETURNING id::text AS v`, [ORG_ID, property, lease, randomUUID(), `${month}-01`]);
    await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic rent',$3::bigint,$3::bigint)", [ORG_ID, invoice, rent * 100]);
    if (utility) await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,2,'utility','Synthetic electricity',$3::bigint,$3::bigint)", [ORG_ID, invoice, utility * 100]);
  }
  const id = owner ?? await newOwner();
  await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,effective_to) VALUES($1,$2,$3,$4,$5)", [ORG_ID, property, id, from, to]);
  return { owner: id, property, unit, lease };
}
type Home = Awaited<ReturnType<typeof home>>;
const pay = async (f: Home, major: number, month: string) => (await recordPayment(accountant, { leaseId: f.lease, amountMajor: major, paidOn: `${month}-05`, last5: "12345", reference: "", requestId: randomUUID() })).paymentId;
const spend = async (f: Home, major: number, month: string, more: { category?: string; day?: string } = {}) =>
  (await createExpense(accountant, { propertyId: f.property, unitId: f.unit, category: more.category ?? "repair", description: "Synthetic", amountText: String(major), incurredOn: `${month}-${more.day ?? "10"}`, requestId: randomUUID() })).expenseId;
const issue = async (owner: string, month: string) => (await generateStatement(accountant, { ownerContactId: owner, month })).statementId;
/** 更正屋主報表. When it deducts too much, staff read that first and nothing is stored; the second press issues it. Returned: what they read. */
async function reissue(statement: string) {
  const press = (seen?: string) => recordStatementVersion(accountant, { statementId: statement, requestId: randomUUID(), reason: "Synthetic", ...seen && { seen } });
  const stored = () => text(`SELECT ((SELECT count(*) FROM app.b014_statement_versions WHERE statement_id=$1) || '/' || (SELECT count(*) FROM app.expense_correction_differences WHERE org_id=$2)) AS v`, [statement, ORG_ID]);
  const before = await stored(), first = await press();
  if (first.state === "recorded") return [];
  assert.ok(first.state === "too_much", first.state);
  assert.equal(await stored(), before);
  assert.equal((await press("something else")).state, "too_much");
  assert.equal((await press(first.seen)).state, "recorded");
  return first.notes;
}
const preview = (expense: string, major: number, billTo: ExpensePayer = "owner") => previewExpenseCorrection(accountant, { expenseId: expense, amountMinor: major * 100, billTo });
/** 試算, then 確認更正. Returned: [deducted so far, should be, difference] of each report. */
async function fix(expense: string, major: number, billTo: ExpensePayer = "owner") {
  const seen = await preview(expense, major, billTo);
  if (seen.state !== "ready") return seen.state;
  const done = await correctReportedExpense(accountant, { expenseId: expense, amountMinor: major * 100, billTo, reason: "Synthetic: typed wrong", requestId: randomUUID(), token: seen.token });
  assert.equal(done.state, "recorded");
  return seen.reports.map((r) => [Number(r.deducted) / 100, Number(r.target) / 100, Number(r.difference) / 100]);
}
const calc = (owner: string, month: string) => tx(accountant.userId, (c) => calculateStatement(c, ORG_ID, owner, month), { orgId: ORG_ID, environment: "live" });
/** Of the report as it would be made or corrected now: [expenses in all, [correction due, applied] …]. */
const says = async (owner: string, month: string) => {
  const c = await calc(owner, month);
  return [Number(c.expenseTotal) / 100, (c.corrections ?? []).map((x) => [Number(x.assessed) / 100, Number(x.applied) / 100])];
};
/** The stored figures of a report's current version. */
const figures = async (statement: string) => (await db.query<{ expenses: string; closing: string }>(`SELECT d.detail#>>'{snapshot,expenses_minor}' AS expenses, d.detail#>>'{snapshot,closing_minor}' AS closing
  FROM app.owner_statement_details d LEFT JOIN app.b014_statement_versions v ON v.id=d.version_id WHERE d.statement_id=$1 ORDER BY v.version_no DESC NULLS LAST LIMIT 1`, [statement])).rows
  .map((r) => [Number(r.expenses) / 100, Number(r.closing) / 100])[0];
const differences = async (statement: string) => (await db.query<{ id: string }>("SELECT id::text FROM app.expense_correction_differences WHERE statement_id=$1 AND amount_minor<>0 ORDER BY seq", [statement])).rows.map((r) => r.id);
const refused = (key: string) => (error: unknown) => error instanceof FlowError && error.key === key;

test("AC8b: 60,000 for 6,000: the next report gives 54,000 back once; the expense and the issued report stay as they are", async () => {
  const f = await home();
  await pay(f, 80000, nov);
  const expense = await spend(f, 60000, nov), report = await issue(f.owner, nov);
  const before = [await figures(report), await text("SELECT row_to_json(e)::text AS v FROM expenses e WHERE id=$1", [expense])];
  assert.deepEqual(await fix(expense, 6000), [[60000, 6000, -54000]]);
  assert.deepEqual([await figures(report), await text("SELECT row_to_json(e)::text AS v FROM expenses e WHERE id=$1", [expense])], before);
  assert.deepEqual(await says(f.owner, dec), [-54000, [[-54000, -54000]]]);
  const next = await issue(f.owner, dec);
  assert.deepEqual(await figures(next), [-54000, 74000], "80,000 less 6,000 in the end");
  assert.deepEqual(await says(f.owner, jan), [0, []], "once");
  assert.deepEqual(await figures(await issue(f.owner, jan)), [0, 74000]);
  // December corrected for another reason keeps the line.
  await reissue(next);
  assert.deepEqual(await figures(next), [-54000, 74000]);
});

test("AC8b: only 4,000 were deducted: nothing goes back; the correction still stands on the next report, without an amount", async () => {
  const f = await home();
  await pay(f, 4000, nov);
  const expense = await spend(f, 60000, nov);
  await issue(f.owner, nov);
  const seen = await preview(expense, 6000);
  assert.deepEqual(seen.state === "ready" && seen.reports[0].costs.map((c) => [Number(c.deducted) / 100, Number(c.open) / 100]), [[4000, 2000]]);
  assert.deepEqual(await fix(expense, 6000), [[4000, 4000, 0]]);
  assert.deepEqual(await says(f.owner, dec), [0, [[0, 0]]]);
  await issue(f.owner, dec);
  assert.deepEqual(await says(f.owner, jan), [0, []]);
});

test("AC8c, AC8d: 600 for 6,000: the next report takes what it has room for; corrected back, exactly that goes back", async () => {
  const f = await home();
  await pay(f, 50000, nov);
  await pay(f, 1000, dec);
  const expense = await spend(f, 600, nov);
  await issue(f.owner, nov);
  assert.deepEqual(await fix(expense, 6000), [[600, 6000, 5400]]);
  assert.deepEqual(await says(f.owner, dec), [1000, [[5400, 1000]]]);
  await issue(f.owner, dec);
  assert.deepEqual(await says(f.owner, jan), [0, []], "what December couldn't take isn't deducted by itself");
  assert.deepEqual(await fix(expense, 600), [[1600, 600, -1000]]);
  assert.deepEqual(await says(f.owner, jan), [-1000, [[-1000, -1000]]]);
});

test("AC8d: corrected twice before the next report: both wait, and together they are the last answer", async () => {
  const f = await home();
  await pay(f, 50000, nov);
  const expense = await spend(f, 6000, nov);
  await issue(f.owner, nov);
  assert.deepEqual(await fix(expense, 9000), [[6000, 9000, 3000]]);
  const seen = await preview(expense, 5000);
  assert.deepEqual(seen.state === "ready" && [Number(seen.reports[0].waiting) / 100, Number(seen.reports[0].difference) / 100], [3000, -4000]);
  await fix(expense, 5000);
  assert.deepEqual(await says(f.owner, dec), [-1000, [[3000, 3000], [-4000, -4000]]], "set off against each other, without any rent in December");
  // Whatever ids they got, the sentence goes from the amount that was read to the last one.
  for (let more = 0; more < 4; more++) await fix(expense, more % 2 ? 5000 : 4500 + more);
  assert.deepEqual(await reads(await issue(f.owner, dec)), [-1000, `更正 ${inMonth(nov)} 月的支出：[place]，Synthetic，原為 NT$6,000，應為 NT$5,000。`]);
});

test("AC8e: who bears it: to the company, all goes back; to the owner after all, it is charged with the limit of its own month", async () => {
  const f = await home();
  await pay(f, 5000, nov);
  await pay(f, 50000, dec);
  const expense = await spend(f, 3000, nov);
  await issue(f.owner, nov);
  assert.deepEqual(await fix(expense, 3000, "manager"), [[3000, 0, -3000]]);
  assert.deepEqual(await says(f.owner, dec), [-3000, [[-3000, -3000]]]);
  await issue(f.owner, dec);
  assert.deepEqual(await fix(expense, 3000), [[0, 3000, 3000]]);
});

test("to the company, read by the owner, and back: the sentence says so; moved back before anybody read it, it says nothing", async () => {
  // [room in November, deducted there].
  for (const [room, taken] of [[50000, 6000], [4000, 4000]]) {
    const f = await home();
    await pay(f, room, nov);
    await pay(f, 50000, jan);
    const expense = await spend(f, 6000, nov);
    await issue(f.owner, nov);
    assert.deepEqual(await fix(expense, 6000, "manager"), [[taken, 0, -taken]]);
    const away = await issue(f.owner, dec), said = await reads(away);
    assert.equal(said?.[0], -taken);
    assert.match(String(said?.[1]), new RegExp(`^更正 ${inMonth(nov)} 月的支出：\\[place\\]，Synthetic NT\\$6,000，由.+負擔，不應扣除。`));
    const seen = await preview(expense, 6000);
    assert.equal(seen.state === "ready" && Number(seen.reports[0].costs[0].open) / 100, 6000 - taken, "what stays open for staff");
    assert.deepEqual(await fix(expense, 6000), [[0, taken, taken]]);
    const back = `更正 ${inMonth(nov)} 月的支出：[place]，Synthetic NT$6,000，改回由你負擔。`;
    const why = taken === 6000 ? "" : `${inMonth(nov)} 月的支出合計已扣 NT$0（已減去之前加回的 NT$4,000），應扣 NT$4,000。`;
    assert.deepEqual(await reads(await issue(f.owner, jan)), [taken, back + why]);
    assert.deepEqual(await Promise.all([dec, jan].map((month) => income(f.property, month))), [[0, []], [0, []]], "收支報表 counts it all along");
  }
  // Both before the next report: nothing to read. And the company's own expense that becomes the owner's, with another amount at once.
  const f = await home();
  await pay(f, 50000, nov);
  await pay(f, 50000, dec);
  const same = await spend(f, 6000, nov), own = await spend(f, 700, nov);
  await db.query("UPDATE expenses SET bill_to='manager' WHERE id=$1", [own]);
  await issue(f.owner, nov);
  await fix(same, 6000, "manager");
  await fix(same, 6000);
  assert.deepEqual(await fix(own, 900), [[6000, 6900, 900]]);
  assert.deepEqual(await reads(await issue(f.owner, dec)), [900, `更正 ${inMonth(nov)} 月的支出：[place]，Synthetic NT$900，由你負擔，之前沒有扣除。`]);
  assert.deepEqual(await lines(own), [[dec, 200]]);
});

test("given back by hand, all of it or a part, then the owner bears it again on a later report: the sentence says 退還", async () => {
  for (const part of [false, true]) {
    // The owner's last report is November's, or December's when a part goes back on it.
    const f = await home(undefined, "2020-01-01", `${part ? jan : dec}-01`);
    await pay(f, 4000, nov);
    const expense = await spend(f, 6000, nov), report = await issue(f.owner, nov);
    if (part) {
      assert.deepEqual(await fix(expense, 1000), [[4000, 1000, -3000]]);
      assert.equal((await reads(await issue(f.owner, dec)))?.[0], -3000);
    }
    const left = part ? 1000 : 4000, seen = await preview(expense, 6000, "manager");
    assert.equal(seen.state === "ready" && seen.reports[0].next, null);
    await fix(expense, 6000, "manager");
    const open = (await differences(report)).slice(-1);
    assert.equal((await settleExpenseCorrections(accountant, { differenceIds: open, amountMinor: -left * 100, settledOn: `${jan}-02`, note: "Synthetic", requestId: randomUUID() })).state, "recorded");
    // They have a home with the company again.
    const g = await home(f.owner, `${jan}-01`);
    await pay(g, 50000, jan);
    assert.deepEqual(await fix(expense, 6000), [[0, 4000, 4000]]);
    assert.deepEqual(await reads(await issue(f.owner, jan)), [4000,
      `更正 ${inMonth(nov)} 月的支出：[place]，Synthetic NT$6,000，改回由你負擔。${inMonth(nov)} 月的支出合計已扣 NT$0（已減去之前退還的 NT$4,000），應扣 NT$4,000。`]);
  }
});

test("a wrong category: corrected to 0 and entered again in the right one, the owner pays what is right, both ways", async () => {
  // Each month 1,000 rent and 500 for electricity came in. [typed as, right, November deducted, December: gives back, takes].
  const cases: [string, string, number, number, number][] = [
    ["repair", "utility", 1000, -1000, 1200], // a bill of 1,200 could only use the rent; as a utility it may use the electricity money too
    ["utility", "repair", 1200, -1200, 1000], // as a repair it may use the rent only, so 200 stay open
  ];
  for (const [typed, correct, deducted, back, taken] of cases) {
    const f = await home(undefined, "2020-01-01", null, { rent: 1000, utility: 500 });
    await pay(f, 1500, nov);
    await pay(f, 1500, dec);
    const wrong = await spend(f, 1200, nov, { category: typed }), report = await issue(f.owner, nov);
    assert.equal((await figures(report))[0], deducted, typed);
    assert.deepEqual(await fix(wrong, 0), [[deducted, 0, back]]);
    const again = await spend(f, 1200, nov, { category: correct });
    assert.equal(await text("SELECT to_char(report_month,'YYYY-MM') AS v FROM expenses WHERE id=$1", [again]), dec, "it keeps its date and counts in the open report");
    assert.deepEqual(await says(f.owner, dec), [back + taken, [[back, back]]]);
    const next = await issue(f.owner, dec);
    assert.deepEqual([(await figures(report))[0], (await figures(next))[0]], [deducted, back + taken]);
    assert.equal((await figures(report))[0] + (await figures(next))[0], taken, "both reports together");
    assert.deepEqual(await says(f.owner, jan), [0, []]);
  }
});

test("AC8f: also after the month is closed; the locked fields, 作廢 and an unchanged answer are refused; a report that isn't issued has nothing to correct", async () => {
  const f = await home();
  await pay(f, 50000, nov);
  const expense = await spend(f, 3000, nov), draft = { propertyId: f.property, unitId: f.unit, category: "repair", amountText: "3000", incurredOn: `${nov}-10` };
  assert.equal((await preview(expense, 2000)).state, "not_reported");
  await issue(f.owner, nov);
  await close(nov);
  assert.equal((await preview(expense, 3000)).state, "unchanged");
  assert.deepEqual(await fix(expense, 2000), [[3000, 2000, -1000]]);
  assert.equal((await preview(expense, 2000)).state, "unchanged", "against the last correction, not the first amount");
  await db.query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]);
  await assert.rejects(updateExpense(accountant, expense, { ...draft, amountText: "2000" }), refused("errors.expenseLocked"));
  await assert.rejects(voidExpense(accountant, expense, "Synthetic"), refused("errors.expenseLocked"));
});

test("AC8f: a report issued between 試算 and 確認更正 stops the correction; the same press twice is one correction", async () => {
  const f = await home();
  await pay(f, 50000, nov);
  const expense = await spend(f, 3000, nov);
  await issue(f.owner, nov);
  await fix(expense, 2500);
  const seen = await preview(expense, 2000);
  assert.equal(seen.state, "ready");
  const input = { expenseId: expense, amountMinor: 200000, billTo: "owner" as const, reason: "Synthetic", requestId: randomUUID(), token: seen.state === "ready" ? seen.token : "" };
  await issue(f.owner, dec);
  const count = () => text("SELECT count(*)::text AS v FROM app.expense_corrections WHERE expense_id=$1", [expense]);
  assert.equal((await correctReportedExpense(accountant, input)).state, "changed", "the waiting line stands on December's report now");
  assert.equal(await count(), "1");
  const again = await preview(expense, 2000), press = { ...input, token: again.state === "ready" ? again.token : "" };
  const both = await Promise.all([correctReportedExpense(accountant, press), correctReportedExpense(accountant, press)]);
  assert.deepEqual(both.map((x) => x.state), ["recorded", "recorded"]);
  assert.equal(await count(), "2");
  assert.equal((await correctReportedExpense(accountant, { ...press, reason: "Synthetic, another one" })).state, "invalid");
});

test("two people correct at once: one is stored, the other calculates again", async () => {
  const f = await home();
  await pay(f, 50000, nov);
  const expense = await spend(f, 9000, nov);
  await issue(f.owner, nov);
  const press = async (session: Session, major: number) => {
    const seen = await previewExpenseCorrection(session, { expenseId: expense, amountMinor: major * 100, billTo: "owner" });
    return () => correctReportedExpense(session, { expenseId: expense, amountMinor: major * 100, billTo: "owner", reason: "Synthetic", requestId: randomUUID(), token: seen.state === "ready" ? seen.token : "" });
  };
  const [one, two] = [await press(accountant, 1000), await press(admin, 2000)];
  assert.deepEqual((await Promise.all([one(), two()])).map((x) => x.state).sort(), ["changed", "recorded"]);
  const [total] = await says(f.owner, dec);
  assert.ok(total === -8000 || total === -7000, String(total));
});

test("a correction and the next report at once: that report has the line, or the correction is refused because it came too late", async () => {
  for (let round = 0; round < 6; round++) {
    const f = await home();
    await pay(f, 50000, nov);
    const expense = await spend(f, 9000, nov);
    await issue(f.owner, nov);
    const seen = await preview(expense, 1000);
    const [done, next] = await Promise.all([
      correctReportedExpense(accountant, { expenseId: expense, amountMinor: 100000, billTo: "owner", reason: "Synthetic", requestId: randomUUID(), token: seen.state === "ready" ? seen.token : "" }),
      issue(f.owner, dec)]);
    assert.ok(done.state === "recorded" || done.state === "changed", done.state);
    // 試算 had named the month of the report that is out now, so nothing may be written.
    assert.deepEqual([(await figures(next))[0], (await says(f.owner, jan))[0]], [done.state === "recorded" ? -8000 : 0, 0]);
  }
});

/** 記錄已退還 or 記錄已收取 for every difference of a report, or for the ones named. */
const settleAll = async (report: string, major: number, requestId: string = randomUUID(), note = "Synthetic: transferred", differenceIds?: string[]) =>
  (await settleExpenseCorrections(accountant, { differenceIds: differenceIds ?? await differences(report), amountMinor: major * 100, settledOn: `${dec}-01`, note, requestId }));

test("AC8i: no next report: settled by hand once, with the right amount, and no later report has the line", async () => {
  const f = await home(undefined, "2020-01-01", `${dec}-01`);
  await pay(f, 50000, nov);
  const expense = await spend(f, 9000, nov), report = await issue(f.owner, nov);
  await fix(expense, 1000);
  const settle = (major: number, requestId?: string, note?: string) => settleAll(report, major, requestId, note);
  assert.equal((await settle(-7000)).state, "changed");
  assert.equal((await settle(-8000, randomUUID(), " ")).state, "invalid");
  const press = randomUUID();
  assert.deepEqual((await Promise.all([settle(-8000, press), settle(-8000, press)])).map((x) => x.state).sort(), ["recorded", "recorded"]);
  assert.equal((await settle(-8000)).state, "changed", "once");
  // They have a home with the company again: the report that comes after all doesn't have the line.
  await home(f.owner, `${jan}-01`);
  assert.deepEqual(await says(f.owner, jan), [0, []]);
  assert.deepEqual(await fix(expense, 3000), [[1000, 3000, 2000]], "a later correction counts only its own difference");
});

test("AC8i: refused by the server and by the database: a difference whose next report is still to come, and one that stands on a report", async () => {
  const f = await home(undefined, "2020-01-01", `${jan}-01`);
  await pay(f, 50000, nov);
  const expense = await spend(f, 9000, nov), report = await issue(f.owner, nov);
  await fix(expense, 1000);
  const [first] = await differences(report), count = () => text("SELECT count(*)::text AS v FROM app.expense_correction_settlements z JOIN app.expense_correction_differences d ON d.id=z.difference_id WHERE d.statement_id=$1", [report]);
  const direct = (ids: string[], major: number) => tx(accountant.userId, (c) => c.query<{ v: string }>("SELECT app.settle_expense_corrections($1,$2::uuid[],$3,$4,'Synthetic',$5) AS v", [ORG_ID, ids, major * 100, `${dec}-01`, randomUUID()]), { orgId: ORG_ID, environment: "live" }).then((r) => r.rows[0].v);
  assert.deepEqual([(await settleAll(report, -8000)).state, await direct([first], -8000), await count()], ["changed", "changed", "0"], "December's report is still to come");
  const next = await issue(f.owner, dec);
  assert.equal((await reads(next))?.[0], -8000);
  assert.deepEqual([(await settleAll(report, -8000)).state, await direct([first], -8000), await count()], ["changed", "changed", "0"], "it stands on December's report");
  // Now without a next report. Charged again: only the new difference is settled, and never together with the one on the report.
  assert.deepEqual(await fix(expense, 3000), [[1000, 3000, 2000]]);
  const all = await differences(report), waiting = all.filter((id) => id !== first);
  assert.deepEqual([(await settleAll(report, -6000)).state, await direct(all, 2000), await count()], ["changed", "changed", "0"]);
  assert.deepEqual([(await settleAll(report, 2000, randomUUID(), "Synthetic", waiting)).state, await count()], ["recorded", "1"]);
  // A report that takes 5,000 of 9,000: the 4,000 left over can't be settled this way either.
  const g = await home(undefined, "2020-01-01", `${jan}-01`);
  await pay(g, 50000, nov); await pay(g, 5000, dec);
  const cost = await spend(g, 1000, nov), low = await issue(g.owner, nov);
  await fix(cost, 10000);
  assert.deepEqual(await figures(await issue(g.owner, dec)).then((x) => x[0]), 5000);
  assert.deepEqual([(await settleAll(low, 4000)).state, (await settleAll(low, 9000)).state], ["changed", "changed"]);
});

test("a category changed after the report: the correction uses the limit the report had, and doesn't call the report too old", async () => {
  // 1,000 of rent and 500 for utilities came in. Only a utility may use the 500.
  const reported = async (category: string) => {
    const f = await home(undefined, "2020-01-01", null, { rent: 1000, utility: 500 });
    await pay(f, 1500, nov);
    const expense = await spend(f, 1200, nov, { category });
    return { expense, report: await issue(f.owner, nov) };
  };
  // Written directly: the page and the server may refuse this change (MGT-218-AC6), but it was possible before.
  const change = (expense: string, category: string) => db.query("UPDATE expenses SET category=$2 WHERE id=$1", [expense, category]);
  const says3 = async (expense: string, major: number) => { const seen = await preview(expense, major); return seen.state === "ready" ? seen.reports.map((r) => [Number(r.deducted) / 100, Number(r.target) / 100, Number(r.difference) / 100]) : seen; };
  const repair = await reported("repair");
  await change(repair.expense, "utility");
  assert.deepEqual([await says3(repair.expense, 500), await says3(repair.expense, 1400)], [[[1000, 500, -500]], [[1000, 1000, 0]]]);
  const utility = await reported("utility");
  await change(utility.expense, "repair");
  await change(utility.expense, "cleaning");
  assert.deepEqual([await says3(utility.expense, 500), await says3(utility.expense, 1400)], [[[1200, 500, -700]], [[1200, 1400, 200]]]);
  // A new version is made with the category as it is then.
  await reissue(repair.report);
  assert.deepEqual(await says3(repair.expense, 1400), [[1200, 1400, 200]]);
  assert.deepEqual(await fix(repair.expense, 500), [[1200, 500, -700]]);
});

test("AC8j, AC8k: a new version of the old report keeps the amount as issued; with more room it takes too much, and that goes back", async () => {
  const f = await home();
  await pay(f, 4000, nov);
  const expense = await spend(f, 60000, nov), report = await issue(f.owner, nov);
  await fix(expense, 6000);
  assert.deepEqual(await reissue(report), []);
  assert.deepEqual([await figures(report), await says(f.owner, dec)], [[4000, 0], [0, [[0, 0]]]], "nothing changed, nothing is added");
  // A payment that was missing in November.
  const late = await pay(f, 5000, nov);
  await db.query("UPDATE payments SET report_month=NULL WHERE id=$1", [late]);
  assert.deepEqual(await reissue(report), [`這份更正後的報表會多扣 NT$3,000，因為「Synthetic」先前已更正。多扣的金額會加回 ${inMonth(dec)} 月的報表。`]);
  assert.deepEqual(await figures(report), [9000, 0], "still the 60,000 as issued, up to the new limit");
  assert.deepEqual(await says(f.owner, dec), [-3000, [[0, 0], [-3000, -3000]]]);
  await issue(f.owner, dec);
  await reissue(report);
  assert.deepEqual(await says(f.owner, jan), [0, []], "a further version finds nothing more");
});

test("AC8k: a new version with less room deducts less by itself, so what was given back for it is charged by nobody", async () => {
  const f = await home();
  const paid = await pay(f, 8000, nov), expense = await spend(f, 6000, nov), report = await issue(f.owner, nov);
  await fix(expense, 1000);
  await issue(f.owner, dec);
  await reversePayment(accountant, paid, "Synthetic: bounced");
  await reissue(report);
  assert.deepEqual(await figures(report), [0, 0]);
  assert.deepEqual(await says(f.owner, jan), [0, []], "too little is only shown to staff");
});

test("the former owner of a sold property gets the line on a report of another home, and never the new owner", async () => {
  const seller = await home(undefined, "2020-01-01", `${dec}-01`), other = await home(seller.owner), buyer = await newOwner();
  await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,$4)", [ORG_ID, seller.property, buyer, `${dec}-01`]);
  await pay(seller, 50000, nov);
  const expense = await spend(seller, 9000, nov);
  await issue(seller.owner, nov);
  await fix(expense, 1000);
  assert.deepEqual(await says(buyer, dec), [0, []]);
  assert.deepEqual(await says(other.owner, dec), [-8000, [[-8000, -8000]]]);
  const next = await issue(seller.owner, dec);
  assert.deepEqual((await db.query("SELECT property_id FROM owner_statement_lines WHERE statement_id=$1 AND line_type='expense'", [next])).rows, [{ property_id: null }],
    "with the sold home on it the owner couldn't open this report");
});

test("the company's books get the difference once, in a month that is open, and stay balanced", async () => {
  const f = await home();
  await pay(f, 50000, nov);
  const expense = await spend(f, 9000, nov);
  await issue(f.owner, nov);
  await fix(expense, 1000);
  const { rows } = await db.query(`SELECT to_char(t.effective_date,'YYYY-MM') AS month, e.account, e.amount_minor::int/100 AS amount FROM ledger_transactions t
    JOIN ledger_entries e ON e.transaction_id=t.id WHERE t.source_table='expense_corrections' AND t.source_id::text IN (SELECT id::text FROM app.expense_corrections WHERE expense_id=$1) ORDER BY e.amount_minor`, [expense]);
  assert.deepEqual(rows, [{ month: dec, account: "expense", amount: -8000 }, { month: dec, account: "owner_payable", amount: 8000 }]);
});

test("a report from before its amounts were kept is refused, and nothing is written", async () => {
  const f = await home();
  await pay(f, 50000, nov);
  const expense = await spend(f, 9000, nov), report = await text(`INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,issued_by,issued_at,rent_received_minor,expenses_minor)
    VALUES($1,$2,'TWD',$3::date,($3::date+interval '1 month - 1 day')::date,'issued',$4,now(),900000,900000) RETURNING id::text AS v`, [ORG_ID, f.owner, `${nov}-01`, USERS.admin]);
  await db.query("INSERT INTO owner_statement_lines(org_id,statement_id,line_type,description,amount_minor,property_id,expense_id) VALUES($1,$2,'expense','Synthetic',900000,$3,$4)", [ORG_ID, report, f.property, expense]);
  // AC8n: the pages know it before anybody types an amount, and 試算 and 確認更正 say it too.
  assert.deepEqual((await readExpenseCorrections(accountant, [expense])).get(expense)?.older, [nov]);
  assert.deepEqual(await preview(expense, 1000), { state: "no_amounts", month: nov });
  assert.deepEqual(await correctReportedExpense(accountant, { expenseId: expense, amountMinor: 100000, billTo: "owner", reason: "Synthetic", requestId: randomUUID(), token: "" }), { state: "no_amounts", month: nov });
  const { runId } = await registered(f);
  assert.deepEqual((await unpaidBillFor(accountant, runId))?.older, [nov]);
  assert.deepEqual(await previewBillCorrection(accountant, { runId, expenseId: randomUUID(), amountMinor: 600000 }), { state: "no_amounts", month: nov });
  // 確認更正 called directly, without the page or 試算: refused on the server for the expense and for the bill.
  const stored = async () => [await bills(runId), await entries(f), await text("SELECT count(*)::text AS v FROM app.expense_corrections c JOIN expenses e ON e.id=c.expense_id WHERE e.property_id=$1", [f.property]),
    await text("SELECT amount_minor::text||bill_to::text||xmin::text AS v FROM expenses WHERE id=$1", [expense]), await text("SELECT expenses_minor::text||xmin::text AS v FROM owner_statements WHERE id=$1", [report])];
  const before = await stored(), direct = { reason: "Synthetic", requestId: randomUUID(), token: "0".repeat(64) };
  for (const billTo of ["owner", "manager"] as const) assert.deepEqual(await correctReportedExpense(accountant, { expenseId: expense, amountMinor: 100000, billTo, ...direct }), { state: "no_amounts", month: nov });
  assert.deepEqual(await correctUnpaidBill(accountant, { runId, expenseId: randomUUID(), amountMinor: 600000, ...direct }), { state: "no_amounts", month: nov });
  // The database refuses such a report by itself too, and keeps nothing of the correction.
  await assert.rejects(tx(accountant.userId, (c) => c.query("SELECT * FROM app.record_expense_correction($1,$2,100000,'owner','Synthetic',$3,$4::jsonb)",
    [ORG_ID, expense, randomUUID(), JSON.stringify([{ reportId: report, versionId: null, target: "100000", difference: "-800000", freed: [] }])]), { orgId: ORG_ID, environment: "live" }),
  (error: { cause?: { code?: string } }) => error.cause?.code === "22023");
  assert.deepEqual([before[0], before[2]], [[], "0"]);
  assert.deepEqual(await stored(), before);
});

test("AC8, random orders of issue, correct, new version, reversal and settling: never more is deducted than is right", async () => {
  // Fixed, so a failure can be repeated. EXPENSE_CORRECTION_SEED=random looks for new orders.
  const seed = process.env.EXPENSE_CORRECTION_SEED === "random" ? randomInt(1e9) : Number(process.env.EXPENSE_CORRECTION_SEED ?? 20261223);
  let state = seed;
  const roll = (n: number) => { state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff; return (state >>> 8) % n; };
  const months = [sep, oct, nov, dec, jan], amounts = [0, 500, 1000, 3000, 6000, 20000];
  const settled = { recorded: 0, changed: 0 };
  for (let run = 0; run < 14; run++) {
    // Every second owner leaves after the last month: from then on what waits can only be settled by hand.
    const leaves = run % 2 === 1, f = await home(undefined, "2020-01-01", leaves ? `${after}-01` : null), log: string[] = [];
    const reversed = new Set<string>(), right = new Map<string, { month: string; major: number }>(), reports = new Map<string, string>(), payments: { id: string; month: string }[] = [];
    for (const month of months) {
      const room = [0, 800, 4000, 30000][roll(4)];
      if (room) payments.push({ id: await pay(f, room, month), month });
      for (let n = roll(3); n > 0; n--) { const major = amounts[1 + roll(5)]; right.set(await spend(f, major, month, { day: String(10 + roll(15)), category: roll(3) ? "repair" : "utility" }), { month, major }); }
      log.push(`${month}: room ${room}, expenses ${[...right.values()].filter((x) => x.month === month).map((x) => x.major)}`);
    }
    for (let step = 0; step < (leaves ? 24 : 14); step++) {
      const next = months[reports.size], made = [...reports], what = roll(6);
      if (next && (what < 2 || !made.length)) { reports.set(next, await issue(f.owner, next)); log.push(`issue ${next}`); }
      else if (what === 2) { const [month, id] = made[roll(made.length)]; await reissue(id); log.push(`new version ${month}`); }
      else if (what === 3) {
        const back = payments.filter((p) => reports.has(p.month));
        if (!back.length) continue;
        const [gone] = back.splice(roll(back.length), 1);
        payments.splice(payments.indexOf(gone), 1);
        await reversePayment(accountant, gone.id, "Synthetic");
        await reissue(reports.get(gone.month)!);
        // Also the months whose corrections stand on that report: it can take less of them now.
        for (const [month, id] of reports) if (month === gone.month || await text("SELECT 1::text AS v FROM app.expense_correction_differences d, LATERAL app.expense_correction_on_report(d.org_id,d.id) h WHERE d.statement_id=$1 AND h.statement_id=$2 LIMIT 1", [id, reports.get(gone.month)])) reversed.add(month);
        log.push(`reverse the payment of ${gone.month} and correct its report`);
      } else if (what === 4) {
        // Whatever is asked, only what waits for no report is recorded: neither a line that stands on one nor one whose report is still to come.
        const all = (await db.query<{ report: string; held: boolean; ids: string[]; amount: string }>(`SELECT d.statement_id::text AS report, h.statement_id IS NOT NULL AS held, array_agg(d.id::text) AS ids, sum(d.amount_minor)::text AS amount
          FROM app.expense_correction_differences d LEFT JOIN LATERAL app.expense_correction_on_report(d.org_id,d.id) h ON true WHERE d.statement_id=ANY($1::uuid[]) AND d.amount_minor<>0
            AND NOT EXISTS (SELECT 1 FROM app.expense_correction_settlements z WHERE z.difference_id=d.id) GROUP BY 1,2 HAVING sum(d.amount_minor)<>0`, [[...reports.values()]])).rows
          .map((x) => ({ ...x, month: made.find(([, id]) => id === x.report)![0] })).sort((x, y) => `${x.month} ${x.held}` < `${y.month} ${y.held}` ? -1 : 1);
        if (!all.length) continue;
        const { month, held, ids, amount } = all[roll(all.length)];
        const { state } = await settleExpenseCorrections(accountant, { differenceIds: ids, amountMinor: Number(amount), settledOn: `${month}-28`, note: "Synthetic", requestId: randomUUID() });
        log.push(`settle ${Number(amount) / 100} of ${month}, ${held ? "on a report" : "waiting"}: ${state}`);
        assert.equal(state, leaves && !next && !held ? "recorded" : "changed", `seed ${seed}, run ${run}: ${log.join("; ")}`);
        settled[state === "recorded" ? "recorded" : "changed"]++;
      } else {
        const known = [...right].filter(([, x]) => reports.has(x.month));
        if (!known.length) continue;
        const [expense, item] = known[roll(known.length)], major = amounts[roll(6)], answer = await fix(expense, major);
        if (answer !== "unchanged") item.major = major;
        log.push(`correct ${item.month} to ${major}: ${JSON.stringify(answer)}`);
      }
      const told = `seed ${seed}, run ${run}: ${log.join("; ")}`;
      // AC8m: the amount typed plus all its lines is the latest right amount, and no line stands in the expense's own month or before it.
      for (const [expense, item] of right) {
        const typed = Number(await text("SELECT amount_minor::text AS v FROM expenses WHERE id=$1", [expense])) / 100, all = await lines(expense);
        assert.equal(all.reduce((total, [, amount]) => total + Number(amount), typed), item.major, told);
        assert.ok(all.every(([month]) => String(month) > item.month), told);
      }
      for (const [month, id] of reports) {
        // Read from the tables, not from the code under test. A line that waits counts as deducted or given back.
        const net = Number(await text(`SELECT ((SELECT coalesce(sum(o.applied_minor),0) FROM app.owner_statement_offsets o WHERE o.statement_id=$1 AND o.expense_id IS NOT NULL
            AND o.version_id IS NOT DISTINCT FROM (SELECT v.id FROM app.b014_statement_versions v WHERE v.statement_id=$1 ORDER BY v.version_no DESC LIMIT 1))
          + (SELECT coalesce(sum(CASE WHEN h.statement_id IS NULL AND z.difference_id IS NULL THEN d.amount_minor ELSE coalesce(h.applied_minor,0)+coalesce(z.amount_minor,0) END),0)
              FROM app.expense_correction_differences d LEFT JOIN app.expense_correction_settlements z ON z.difference_id=d.id
              LEFT JOIN LATERAL app.expense_correction_on_report(d.org_id,d.id) h ON true WHERE d.statement_id=$1))::text AS v`, [id])) / 100;
        const due = [...right.values()].filter((x) => x.month === month).reduce((total, x) => total + x.major, 0);
        assert.ok(net <= due, `${month}: ${net} deducted, ${due} is right. ${told}`);
        assert.equal(Number((await ownerReportMarks(accountant, month)).open[id] ?? 0) / 100, due - net, `${month}: what is still open. ${told}`);
        // MGT-228: worked out cost by cost it is the same sum, and no line is below zero.
        const left = await readReportLeft(accountant, id), lines = left && left !== "unreadable" ? reportLines(left) : null;
        assert.ok(lines && lines.every((line) => Number(line.left) >= 0), `${month}: ${JSON.stringify(left)}. ${told}`);
        assert.equal(Number(leftSum(lines)) / 100, due - net, `${month}: the lines of what is still open. ${told}`);
        // A payment taken back leaves less room for what was given back before: that stays open for staff (AC8k).
        if (!reversed.has(month)) assert.ok(net >= 0, `${month}: ${net}, more given back than was deducted. ${told}`);
        const [, closing] = await figures(id);
        assert.ok(closing >= 0, `${month} closes at ${closing}. ${told}`);
      }
    }
  }
  assert.ok(settled.recorded > 0 && settled.changed > 0, `both answers were tried: ${JSON.stringify(settled)}, seed ${seed}`);
});

/** The lines of an expense in the income report, as stored: [month, amount]. */
const lines = async (expense: string) => (await db.query<{ month: string; amount: string }>("SELECT to_char(booked_month,'YYYY-MM') AS month, (amount_minor-was_minor)::text AS amount FROM app.expense_corrections WHERE expense_id=$1 ORDER BY seq", [expense])).rows
  .map((r) => [r.month, Number(r.amount) / 100]);

/** 更正之前的支出 of a report as staff or its owner read it: [amount, sentences], or null. */
async function reads(statement: string, reader = accountant) {
  const [document] = await tx(reader.userId, (c) => resolveStatements(c, reader, "detail", [statement]), { orgId: ORG_ID, environment: "live" });
  assert.ok(document && !document.unavailable);
  const row = correctionRow(document.lines, "TWD", "zh-TW");
  return row && [Number(row.amount) / 100, ...row.notes.map((note) => note.replace(/Synthetic [0-9a-f]{8}A/g, "[place]"))];
}
const inMonth = (month: string) => String(Number(month.slice(5)));

test("AC8h: the owner reads each correction on the report that takes it, also without an amount, and never a tenant's name or the reason", async () => {
  const f = await home();
  await pay(f, 10000, nov);
  // 8,000 typed for 3,000; of a repair of 5,000 only 2,000 was deducted, and it takes the room.
  const wrong = await spend(f, 8000, nov, { day: "05" }), repair = await spend(f, 5000, nov, { day: "20" });
  await db.query("UPDATE expenses SET description='Synthetic tenant repair' WHERE id=$1", [repair]);
  await issue(f.owner, nov);
  assert.deepEqual(await fix(wrong, 3000), [[10000, 8000, -2000]]);
  const expected = [-2000, `更正 ${inMonth(nov)} 月的支出：[place]，Synthetic，原為 NT$8,000，應為 NT$3,000。${inMonth(nov)} 月的支出合計已扣 NT$10,000，應扣 NT$8,000。其中包含「Synthetic tenant repair」先前未扣的 NT$3,000。`];
  // The preview has the rows the report is issued with.
  const before = correctionRow(statementLines(await calc(f.owner, dec)), "TWD", "zh-TW");
  const next = await issue(f.owner, dec);
  assert.deepEqual(await reads(next), expected);
  assert.deepEqual(before && [Number(before.amount) / 100, before.notes.length], [-2000, 1]);
  // As the owner, with tenants' names hidden.
  const user = USERS.owner, sessionId = randomUUID();
  await db.query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')", [sessionId, user, randomUUID()]);
  await db.query("UPDATE contacts SET user_id=NULL WHERE org_id=$1 AND user_id=$2", [ORG_ID, user]);
  await db.query("UPDATE contacts SET user_id=$2 WHERE id=$1", [f.owner, user]);
  await db.query("UPDATE organizations SET settings=settings||'{\"show_tenant_name\":false}'::jsonb WHERE id=$1", [ORG_ID]);
  const owner: Session = { ...accountant, userId: user, sessionId, kind: "owner", role: null, name: "owner" };
  try {
    assert.deepEqual(await reads(next, owner), [expected[0], String(expected[1]).replace("Synthetic tenant repair", "租客（已隱藏）")]);
  } finally { await db.query("UPDATE organizations SET settings=settings-'show_tenant_name' WHERE id=$1", [ORG_ID]); }
  const stored = await text("SELECT detail::text AS v FROM app.owner_statement_details WHERE statement_id=$1", [next]);
  assert.ok(!stored.includes("typed wrong"), "the reason stays with the company");

  // Nothing goes back: it still stands there, and a corrected version of that report keeps the sentence.
  const g = await home();
  await pay(g, 4000, nov);
  const big = await spend(g, 60000, nov);
  await issue(g.owner, nov);
  await fix(big, 6000);
  const without = [0, `更正 ${inMonth(nov)} 月的支出：[place]，Synthetic，原為 NT$60,000，應為 NT$6,000。${inMonth(nov)} 月的支出合計只扣了 NT$4,000，沒有多扣，所以這份報表的金額不變。`];
  const later = await issue(g.owner, dec);
  assert.deepEqual(await reads(later), without);
  await reissue(later);
  assert.deepEqual(await reads(later), without);
  assert.equal(await reads(await issue(g.owner, jan)), null);
});

test("AC8m: 收支報表 takes the whole difference as a line of its own; the original month and the owner's report don't change", async () => {
  const f = await home();
  await pay(f, 4000, nov);
  const expense = await spend(f, 60000, nov);
  await issue(f.owner, nov);
  assert.deepEqual(await fix(expense, 6000), [[4000, 4000, 0]]);
  assert.deepEqual([await income(f.property, nov), await income(f.property, dec), await income(f.property, jan)], [[60000, []], [-54000, [-54000]], [0, []]]);
  assert.deepEqual(await says(f.owner, dec), [0, [[0, 0]]], "the owner gets nothing back");
  // By owner and by another property: the line follows its expense.
  assert.deepEqual(await income(f.property, dec, { owner: f.owner }), [-54000, [-54000]]);
  const other = await home();
  assert.deepEqual([await income(other.property, dec), await income(f.property, dec, { owner: other.owner })], [[0, []], [0, []]]);
  // It is on December's report from here on, so the next correction stands on January's.
  await issue(f.owner, dec);
  await fix(expense, 7500);
  assert.deepEqual([await income(f.property, nov), await income(f.property, dec), await income(f.property, jan)], [[60000, []], [-54000, [-54000]], [1500, [1500]]]);
  // Only who pays: no line.
  await fix(expense, 7500, "manager");
  assert.deepEqual([await income(f.property, jan), (await lines(expense)).length], [[1500, [1500]], 3]);
});

test("AC8m: a closed month never gets the line, and it stays where it is when its month is closed later", async () => {
  const f = await home();
  await pay(f, 50000, nov);
  const expense = await spend(f, 9000, nov);
  await issue(f.owner, nov);
  // December closed without this owner's report: the owner's next report is still December's.
  await close(dec);
  const seen = await preview(expense, 1000);
  assert.equal(seen.state === "ready" && seen.reports[0].next, dec);
  await fix(expense, 1000);
  assert.deepEqual([await income(f.property, dec), await income(f.property, jan)], [[0, []], [-8000, [-8000]]]);
  await close(jan);
  assert.deepEqual([await income(f.property, dec), await income(f.property, jan)], [[0, []], [-8000, [-8000]]]);
});

test("AC8m: without a next report it stands in the month of 確認更正, or the first open one after it", async () => {
  const now = await text("SELECT to_char(clock_timestamp() AT TIME ZONE 'Asia/Taipei','YYYY-MM') AS v");
  const sold = async () => {
    const f = await home(undefined, "2020-01-01", `${dec}-01`);
    await pay(f, 50000, nov);
    const expense = await spend(f, 9000, nov);
    await issue(f.owner, nov);
    return { f, expense };
  };
  const one = await sold(), seen = await preview(one.expense, 1000);
  assert.equal(seen.state === "ready" && seen.reports[0].next, null);
  await fix(one.expense, 1000);
  assert.deepEqual(await lines(one.expense), [[now, -8000]]);
  // 記錄已退還 settles it with the owner; the expense doesn't change again.
  const report = await text("SELECT statement_id::text AS v FROM app.expense_correction_differences WHERE correction_id=(SELECT id FROM app.expense_corrections WHERE expense_id=$1)", [one.expense]);
  assert.equal((await settleExpenseCorrections(accountant, { differenceIds: await differences(report), amountMinor: -800000, settledOn: `${now}-01`, note: "Synthetic", requestId: randomUUID() })).state, "recorded");
  assert.deepEqual(await lines(one.expense), [[now, -8000]]);
  const two = await sold();
  await db.query("INSERT INTO month_closes(org_id,period_month,closed_by) VALUES($1,$2,$3)", [ORG_ID, `${now}-01`, USERS.admin]);
  await fix(two.expense, 1000);
  assert.deepEqual(await lines(two.expense), [[await text("SELECT to_char($1::date + interval '1 month','YYYY-MM') AS v", [`${now}-01`]), -8000]]);
});

test("three co-owners with other next reports: one line in the later month, or the first open one after it; closing the earlier month sees nothing wrong", async () => {
  const now = await text("SELECT to_char(clock_timestamp() AT TIME ZONE 'Asia/Taipei','YYYY-MM') AS v");
  const shared = async () => {
    const f = await home();
    const [second, former] = [await newOwner(), await newOwner()];
    for (const [owner, to] of [[second, null], [former, `${dec}-01`]]) await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,effective_to) VALUES($1,$2,$3,'2020-01-01',$4)", [ORG_ID, f.property, owner, to]);
    await pay(f, 50000, nov);
    const expense = await spend(f, 9000, nov);
    for (const owner of [f.owner, second, former]) await issue(owner, nov);
    await issue(second, dec);
    return { f, second, former, expense };
  };
  const one = await shared(), seen = await preview(one.expense, 1000);
  const next = seen.state === "ready" && Object.fromEntries(seen.reports.map((r) => [r.ownerContactId, r.next]));
  assert.deepEqual(next, { [one.f.owner]: dec, [one.second]: jan, [one.former]: null });
  const before = await monthCloseReadiness(admin, dec);
  assert.equal(typeof before?.statements, "number", "the checks could be read");
  await fix(one.expense, 1000);
  assert.deepEqual(await lines(one.expense), [[jan, -8000]], "the whole difference once, also without a next report for one of them");
  assert.deepEqual([await income(one.f.property, dec), await income(one.f.property, jan)], [[0, []], [-8000, [-8000]]]);
  const first = await issue(one.f.owner, dec);
  assert.equal((await reads(first))?.[0], -8000);
  // The first owner's report holds the correction, 收支報表 has it a month later: closing the first month finds nothing new.
  assert.deepEqual(await monthCloseReadiness(admin, dec), before);
  await close(dec);
  assert.deepEqual(await lines(one.expense), [[jan, -8000]]);
  assert.equal((await reads(await issue(one.second, jan)))?.[0], -8000);

  await db.query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]);
  const two = await shared();
  await close(jan);
  await fix(two.expense, 1000);
  assert.deepEqual(await lines(two.expense), [[now, -8000]]);

  // One of them got their report while the company bore it. Moved back to the owners, it reaches that report too.
  await db.query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]);
  const g = await home(), late = await newOwner();
  await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, g.property, late]);
  await pay(g, 50000, nov);
  const moved = await spend(g, 900, nov);
  await issue(g.owner, nov);
  await fix(moved, 900, "manager");
  assert.equal((await figures(await issue(late, nov)))[0], 0);
  const both = await preview(moved, 900);
  assert.deepEqual(both.state === "ready" && both.reports.map((r) => [r.ownerContactId, Number(r.difference) / 100]).sort(), [[g.owner, 900], [late, 900]].sort());
});

test("two owners with separate reports, and only the first one's report is out: a cost the company bore becomes the owners', and each of them is charged it once", async () => {
  // By the story: a cost belongs to the reports of its own month. An issued report stays as it is, so what it lacks goes on that owner's next
  // one; whoever has no report for that month yet simply has the cost on it.
  const right = { onTime: { first: [6000, 0], second: [6000, 0] }, moved: { first: [0, 6000], second: [6000, 0] } };
  const shared = async (room = 50000) => {
    const f = await home(), second = await newOwner();
    await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, f.property, second]);
    await pay(f, room, nov); await pay(f, 50000, dec);
    return { f, second };
  };
  const borne = async (f: Home, major: number) => { const id = await spend(f, major, nov); await db.query("UPDATE expenses SET bill_to='manager' WHERE id=$1", [id]); return id; };
  /** What each of them is charged in November and December: first as a preview, then on the issued report. */
  const charged = async (f: Home, second: string, firstNov?: string) => {
    const one = async (owner: string, made?: string) => {
      const amounts: number[] = [];
      for (const month of [nov, dec]) {
        const seen = made && month === nov ? null : (await says(owner, month))[0];
        const [stored] = await figures(made && month === nov ? made : await issue(owner, month));
        if (seen !== null) assert.equal(stored, seen, "the report as in its preview");
        amounts.push(stored);
      }
      return amounts;
    };
    return { second: await one(second), first: await one(f.owner, firstNov) };
  };
  const ordinary = await shared();
  await spend(ordinary.f, 6000, nov);
  assert.deepEqual(await charged(ordinary.f, ordinary.second), right.onTime, "entered as the owners' cost before any report");

  const repair = await shared(), cost = await borne(repair.f, 6000), firstNov = await issue(repair.f.owner, nov);
  assert.deepEqual(await fix(cost, 6000), [[0, 6000, 6000]], "only the first one's report is out");
  assert.equal(await fix(cost, 6000), "unchanged");
  assert.deepEqual(await charged(repair.f, repair.second, firstNov), right.moved, "a repair the company bore");
  // On both reports now, so a further correction reaches both.
  const both = await preview(cost, 1000);
  assert.deepEqual(both.state === "ready" && both.reports.map((r) => [r.ownerContactId, Number(r.difference) / 100]).sort(), [[repair.f.owner, -5000], [repair.second, -5000]].sort());

  const bill = await shared(), billNov = await issue(bill.f.owner, nov), { runId } = await registered(bill.f);
  const expenseId = randomUUID(), input = { runId, expenseId, amountMinor: 600000 }, seen = await previewBillCorrection(accountant, input);
  assert.ok(seen.state === "ready" && seen.reports.length === 1);
  assert.equal((await correctUnpaidBill(accountant, { ...input, reason: "Synthetic", requestId: randomUUID(), token: seen.token })).state, "recorded");
  assert.deepEqual(await charged(bill.f, bill.second, billNov), right.moved, "更正 on the registration of a Taipower bill");
  assert.equal(await inAll(bill.f.property), 6000, "收支報表 has the bill once");

  // Moved back to the company before the second one's report: they are charged nothing, and the first one is once more even.
  const undone = await shared(), again = await borne(undone.f, 6000), undoneNov = await issue(undone.f.owner, nov);
  await fix(again, 6000);
  await fix(again, 6000, "manager");
  assert.deepEqual(await charged(undone.f, undone.second, undoneNov), { first: [0, 0], second: [0, 0] });

  // Two costs of one day and room for 8,000 of 11,000: preview, issued report and report list agree on what is deducted and what is left.
  const tight = await shared(8000), [mine, theirs] = [await spend(tight.f, 5000, nov), await borne(tight.f, 6000)];
  await issue(tight.f.owner, nov);
  await fix(theirs, 6000);
  const split = (await calc(tight.second, nov)).expenses.map((x) => [x.id, Number(x.applied) / 100, Number(x.open) / 100]), report = await issue(tight.second, nov);
  const stored = (await db.query<{ id: string; applied: string; open: string }>("SELECT expense_id::text AS id, applied_minor::text AS applied, (assessed_minor-applied_minor)::text AS open FROM app.owner_statement_offsets WHERE statement_id=$1 AND expense_id IS NOT NULL", [report])).rows
    .map((x) => [x.id, Number(x.applied) / 100, Number(x.open) / 100]);
  assert.deepEqual([stored.sort(), split.map((x) => x[0]).sort(), split.reduce((n, x) => n + Number(x[1]), 0), Number((await ownerReportMarks(accountant, nov)).open[report]) / 100],
    [split.sort(), [mine, theirs].sort(), 8000, split.reduce((n, x) => n + Number(x[2]), 0)]);
  assert.equal(split.reduce((n, x) => n + Number(x[2]), 0), 3000);
});

test("AC8m: corrected to 0 and entered again in the right category: over all months 收支報表 has the right expense, once", async () => {
  for (const [typed, correct] of [["repair", "utility"], ["utility", "repair"]]) {
    const f = await home();
    await pay(f, 4000, nov);
    const wrong = await spend(f, 1200, nov, { category: typed });
    await issue(f.owner, nov);
    await fix(wrong, 700);
    await fix(wrong, 0);
    await spend(f, 1200, nov, { category: correct });
    const all = await Promise.all([sep, oct, nov, dec, jan].map((month) => income(f.property, month)));
    assert.deepEqual(all, [[0, []], [0, []], [1200, []], [0, [-700, -500]], [0, []]].map(([total, rows]) => [total, rows]), typed);
    assert.equal(all.reduce((total, [month]) => total + Number(month), 0), 1200);
  }
});

/** A second unit with rooms, one of them let, whose electricity for November is registered. */
async function registered(f: Home, billTotalMajor: number | null = 6000, taipowerPayer: "owner" | "company" = "owner") {
  const last = await text("SELECT ($1::date + interval '1 month - 1 day')::date::text AS v", [`${nov}-01`]);
  const unit = await text("INSERT INTO units(org_id,property_id,label,rental_mode,electricity_method) VALUES($1,$2,'1F','by_room','by_reading') RETURNING id::text AS v", [ORG_ID, f.property]), rooms: string[] = [];
  for (const label of ["A", "B"]) rooms.push(await text("INSERT INTO rooms(org_id,unit_id,label,electricity_method) VALUES($1,$2,$3,'by_reading') RETURNING id::text AS v", [ORG_ID, unit, label]));
  const lease = await text("INSERT INTO leases(org_id,property_id,unit_id,target_room_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$4,'active','imported','2025-01-01','2030-12-31','TWD',1000000) RETURNING id::text AS v", [ORG_ID, f.property, unit, rooms[0]]);
  const tenant = await text("INSERT INTO contacts(org_id,is_tenant,display_name) VALUES($1,true,'Synthetic tenant') RETURNING id::text AS v", [ORG_ID]);
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, tenant]);
  const { runId } = await prepareUtilityRun(admin, { unitId: unit, periodStart: `${nov}-01`, periodEnd: last, rateMajor: 5, totalKwh: null, billTotalMajor, overrideReason: "", taipowerPayer,
    readings: [{ spaceId: rooms[0], kwh: 900 }, { spaceId: rooms[1], kwh: 100 }] });
  await confirmUtilityRun(admin, runId);
  return { runId, last };
}
const entries = async (f: Home) => Number(await text("SELECT coalesce(sum(amount_minor),0)::text AS v FROM ledger_entries WHERE property_id=$1 AND account='expense'", [f.property])) / 100;
const bills = async (runId: string) => (await db.query<{ id: string; bill_to: string }>("SELECT id::text, bill_to::text FROM expenses WHERE utility_run_id=$1 AND status<>'void'", [runId])).rows;

/** What 收支報表 counts as expenses of a home over all months together. */
const inAll = async (property: string) => { let sum = 0; for (const month of [sep, oct, nov, dec, jan]) sum += (await income(property, month))[0] as number; return sum; };

test("AC8e: a registration left the Taipower bill to the owner, but the company paid it, and the report of its month is out: entered once, on the next report", async () => {
  const f = await home();
  await pay(f, 4000, nov);
  await pay(f, 50000, dec);
  await issue(f.owner, nov);
  const { runId, last } = await registered(f);
  assert.deepEqual(await unpaidBillFor(accountant, runId).then((b) => b && [b.unit, b.amount, b.from, b.to]), ["1F", 600000, `${nov}-01`, last]);
  const expenseId = randomUUID(), input = { runId, expenseId, amountMinor: 600000 }, seen = await previewBillCorrection(accountant, input);
  assert.ok(seen.state === "ready");
  assert.deepEqual([seen.was, seen.counts, seen.reports.map((r) => [r.month, r.next, Number(r.difference) / 100, Number(r.costs[0].open) / 100])], [null, undefined, [[nov, dec, 4000, 2000]]], "by the limit of November");
  assert.deepEqual([await bills(runId), await entries(f)], [[], 0], "試算 writes nothing");
  const press = { ...input, reason: "Synthetic", requestId: randomUUID(), token: seen.token };
  assert.equal((await correctUnpaidBill(accountant, { ...press, token: "", requestId: randomUUID() })).state, "changed");
  assert.deepEqual([await bills(runId), await entries(f)], [[], 0], "a refusal leaves no bill behind");
  assert.deepEqual((await Promise.all([correctUnpaidBill(accountant, press), correctUnpaidBill(accountant, press)])).map((x) => x.state), ["recorded", "recorded"]);
  assert.equal((await bills(runId)).length, 1);
  assert.deepEqual([await entries(f), await says(f.owner, dec)], [6000, [4000, [[4000, 4000]]]]);
  assert.deepEqual([await income(f.property, nov), await income(f.property, dec)], [[0, []], [6000, [6000]]], "收支報表 has it once, from 0, in an open month");
  assert.equal(await inAll(f.property), 6000, "all months together have the bill once");
  const { rows } = await incomeExpenseExportData(admin, { month: dec, property: f.property });
  assert.deepEqual(rows.filter((r) => r.sourceId === expenseId).map((r) => [r.kind, r.item]), [["expenseCorrection", "台電帳單"]]);
  assert.equal(await unpaidBillFor(accountant, runId), null);
  const shown = async () => { const e = (await taipowerView(accountant, f.property, runId))!.effect!; return [e.payer, e.billMinor, e.expenseId]; };
  assert.deepEqual(await shown(), ["company", 600000, expenseId]);
  assert.match(String((await reads(await issue(f.owner, dec)))?.[1]), /台電帳單/);
  // The owner had paid after all: the way back is the ordinary 更正 of this expense.
  await fix(expenseId, 6000, "manager");
  assert.deepEqual([await shown(), await says(f.owner, jan)], [["owner", null, expenseId], [-4000, [[-4000, -4000]]]]);
  assert.deepEqual([await income(f.property, dec), await income(f.property, jan), await entries(f)], [[6000, [6000]], [-6000, [-6000]], 0]);
  assert.equal(await inAll(f.property), 0, "all months together: the owner paid it");
  const overview = (await readExpenseCorrections(accountant, [expenseId])).get(expenseId)!;
  assert.match(correctionText({ amount: "600000", owner: false, bill: true, currency: "TWD" }, overview, "zh-TW").line ?? "", new RegExp(`^已改由屋主繳（.+），這次更正列在 ${inMonth(jan)} 月的屋主報表。$`));
});

test("a Taipower bill typed as 60,000 instead of 6,000: 收支報表, its CSV and the owner's report", async () => {
  const f = await home();
  await pay(f, 80000, nov);
  const { runId } = await registered(f, 60000, "company"), [{ id: expense }] = await bills(runId);
  const report = await issue(f.owner, nov);
  assert.equal((await figures(report))[0], 60000);
  assert.deepEqual(await fix(expense, 6000), [[60000, 6000, -54000]]);
  // The difference is the line, not the new amount: 60,000 stays in November, so both months together have 6,000.
  assert.deepEqual([await income(f.property, nov), await income(f.property, dec)], [[60000, []], [-54000, [-54000]]]);
  assert.equal(await inAll(f.property), 6000, "all months together have the bill once");
  const csv = async (month: string) => incomeReportCsv(await incomeExpenseExportData(admin, { month, property: f.property }), "zh-TW").split(/\r?\n/).filter((line) => line.includes("台電帳單"));
  const [was, now] = [await csv(nov), await csv(dec)];
  assert.deepEqual([was.length, now.length], [1, 1]);
  assert.match(was[0], /"台電帳單".*"60000/);
  assert.match(now[0], /"更正：台電帳單".*"-54000/);
  const next = await issue(f.owner, dec);
  assert.equal((await figures(next))[0], -54000);
  const said = await reads(next);
  assert.equal(said?.[0], -54000);
  assert.match(String(said?.[1]), /台電帳單（.+）：原為 NT\$60,000，應為 NT\$6,000。$/);
  assert.equal(await entries(f), 6000, "the company's books agree");
});

test("AC8e: before the report of its month, the bill is simply entered as the owner's; a report that comes first stops it, and so does a colleague", async () => {
  const f = await home();
  await pay(f, 50000, nov);
  const { runId } = await registered(f, null), input = { runId, expenseId: randomUUID(), amountMinor: 600000 };
  assert.equal((await unpaidBillFor(accountant, runId))?.amount, null, "nobody had typed the bill");
  const seen = await previewBillCorrection(accountant, input);
  assert.ok(seen.state === "ready");
  assert.deepEqual([seen.reports, seen.counts], [[], { own: nov, in: nov }]);
  const press = (who: Session, more = {}) => correctUnpaidBill(who, { ...input, reason: "Synthetic", requestId: randomUUID(), token: seen.token, ...more });
  const other = { expenseId: randomUUID() }, theirs = await previewBillCorrection(admin, { ...input, ...other });
  const both = await Promise.all([press(accountant), press(admin, { ...other, token: theirs.state === "ready" ? theirs.token : "" })]);
  assert.deepEqual(both.map((x) => x.state).sort(), ["changed", "recorded"]);
  assert.deepEqual([(await bills(runId)).map((b) => b.bill_to), await entries(f), await says(f.owner, nov)], [["owner"], 6000, [6000, []]]);

  const g = await home();
  await pay(g, 50000, nov);
  const late = await registered(g), bill = { runId: late.runId, expenseId: randomUUID(), amountMinor: 600000 }, before = await previewBillCorrection(accountant, bill);
  await issue(g.owner, nov);
  assert.equal((await correctUnpaidBill(accountant, { ...bill, reason: "Synthetic", requestId: randomUUID(), token: before.state === "ready" ? before.token : "" })).state, "changed");
  assert.deepEqual([await bills(late.runId), await entries(g)], [[], 0]);
});

test("what staff see: the open 2,000 on the report's row, 待退還 until it is recorded, and the words on the expense", async () => {
  const low = await home();
  await pay(low, 4000, nov);
  const expense = await spend(low, 60000, nov), report = await issue(low.owner, nov);
  const open = async (id: string, month = nov) => Number((await ownerReportMarks(accountant, month)).open[id] ?? 0) / 100;
  assert.equal(await open(report), 56000);
  await fix(expense, 6000);
  assert.equal(await open(report), 2000);
  const next = await issue(low.owner, dec);
  assert.deepEqual([await open(report), await open(next, dec)], [2000, 0]);

  // MGT-197-AC8: what is left of the management fee is in the same mark.
  const charged = await home();
  assert.deepEqual(await saveOwnerFee(admin, { ownerId: charged.owner, kind: "fixed", amount: "1000" }), { ok: true });
  await pay(charged, 400, nov);
  assert.equal(await open(await issue(charged.owner, nov)), 600);

  const gone = await home(undefined, "2020-01-01", `${dec}-01`);
  await pay(gone, 50000, nov);
  const wrong = await spend(gone, 9000, nov), last = await issue(gone.owner, nov);
  const settle = async () => (await ownerReportMarks(accountant, jan)).settle.filter((m) => m.expenseId === wrong).map((m) => [m.owner, Number(m.amount) / 100]);
  const words = async () => correctionText({ amount: "900000", owner: true, bill: false, currency: "TWD" }, (await readExpenseCorrections(accountant, [wrong])).get(wrong), "zh-TW");
  assert.deepEqual([await settle(), (await words()).reported], [[], `此筆支出已列入 ${inMonth(nov)} 月的屋主報表。金額或負擔的人有誤時，請按「更正」，不會改動那份報表。`]);
  await fix(wrong, 1000);
  await fix(wrong, 2000);
  assert.deepEqual(await settle(), [["Synthetic owner", -7000]], "one direction and one amount, whatever month the list shows");
  const said = await words();
  assert.deepEqual(said.settle.map((s) => [s.button, s.amount, s.ids]), [["記錄已退還", "-700000", await differences(last)]]);
  assert.equal(said.history.length, 2);
  assert.equal((await settleExpenseCorrections(accountant, { differenceIds: said.settle[0].ids, amountMinor: Number(said.settle[0].amount), settledOn: `${jan}-09`, note: "Synthetic transfer", requestId: randomUUID() })).state, "recorded");
  const after = await words();
  assert.deepEqual([await settle(), after.settle, after.settled.length], [[], [], 1]);
  assert.match(after.settled[0], /^已退還 NT\$7,000。.+記錄。Synthetic transfer$/);
  await brand3(false);
  try { assert.deepEqual(await ownerReportMarks(accountant, jan), { settle: [], open: {} }, "2.0 shows none of it"); } finally { await brand3(true); }
});

test("MGT-220: a month whose Taipower bill was corrected is registered again: the tenants' part can change, the corrected bill can't", async () => {
  const f = await home();
  await pay(f, 50000, nov);
  const { runId, last } = await registered(f, 6000, "company"), [bill] = await bills(runId);
  await issue(f.owner, nov);
  await fix(bill.id, 5000);
  const { unit_id: unit, rooms } = (await db.query<{ unit_id: string; rooms: string[] }>("SELECT unit_id::text, ARRAY(SELECT id::text FROM rooms WHERE unit_id=r.unit_id ORDER BY label) AS rooms FROM utility_allocation_runs r WHERE id=$1", [runId])).rows[0];
  const again = (billTotalMajor: number) => reviewElectricity(admin, { unitId: unit, periodStart: `${nov}-01`, periodEnd: last, rateMajor: 5, totalKwh: null, billTotalMajor, overrideReason: "",
    readings: [{ spaceId: rooms[0], kwh: 800 }, { spaceId: rooms[1], kwh: 100 }] }, "correct");
  const stored = async () => [await bills(runId), await lines(bill.id), await says(f.owner, dec)], before = await stored();
  const panel = async () => { const { tenantsMinor, billMinor } = (await taipowerView(accountant, f.property, runId))!.effect!; return [tenantsMinor, billMinor]; };
  assert.deepEqual(await panel(), [450000, 500000]);
  for (const amount of [5000, 7000]) await assert.rejects(again(amount), refused("errors.expenseLocked"));
  const { review } = await again(6000);
  await confirmElectricityReview(admin, runId, review);
  assert.deepEqual(await stored(), before);
  assert.deepEqual(await panel(), [400000, 500000]);
});

test("更正 is for 3.0 only: a company without it is refused on the server; what was corrected before still counts", async () => {
  const f = await home();
  await pay(f, 50000, nov);
  const expense = await spend(f, 9000, nov), report = await issue(f.owner, nov);
  await fix(expense, 1000);
  const seen = await preview(expense, 500), count = () => text("SELECT count(*)::text AS v FROM app.expense_corrections WHERE expense_id=$1", [expense]);
  await brand3(false);
  try {
    await assert.rejects(preview(expense, 500), refused("errors.notFound"));
    await assert.rejects(correctReportedExpense(accountant, { expenseId: expense, amountMinor: 50000, billTo: "owner", reason: "Synthetic", requestId: randomUUID(), token: seen.state === "ready" ? seen.token : "" }), refused("errors.notFound"));
    await assert.rejects(settleExpenseCorrections(accountant, { differenceIds: await differences(report), amountMinor: -800000, settledOn: `${dec}-28`, note: "Synthetic", requestId: randomUUID() }), refused("errors.notFound"));
    assert.equal(await count(), "1");
    assert.deepEqual(await says(f.owner, dec), [-8000, [[-8000, -8000]]]);
  } finally { await brand3(true); }
});

test("the tables and functions are private: owner, search path, row security, no rights for others, and another company is refused", async () => {
  const tables = ["expense_corrections", "expense_correction_differences", "expense_correction_offsets", "expense_correction_settlements"];
  const { rows } = await db.query(`SELECT c.relname AS name, c.relrowsecurity AS secured, (SELECT count(*)::int FROM aclexplode(coalesce(c.relacl,acldefault('r',c.relowner))) a WHERE a.grantee<>c.relowner) AS others
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='app' AND c.relname=ANY($1) ORDER BY 1`, [tables]);
  assert.deepEqual(rows, [...tables].sort().map((name) => ({ name, secured: true, others: 0 })));
  const functions = (await db.query(`SELECT p.proname AS name, p.prosecdef AS definer, array_to_string(p.proconfig,' ') AS config,
      ARRAY(SELECT CASE a.grantee WHEN 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END FROM aclexplode(p.proacl) a WHERE a.grantee<>p.proowner) AS runs
    FROM pg_proc p WHERE p.pronamespace='app'::regnamespace AND p.proname ~ 'expense_correction|owner_report_marks' ORDER BY 1`)).rows;
  const open = ["expense_correction_bill_month", "expense_correction_facts", "expense_correction_latest", "expense_corrections_after_version", "expense_corrections_booked", "expense_corrections_overview", "record_expense_correction", "record_expense_correction_return", "settle_expense_corrections", "owner_report_marks"];
  assert.deepEqual(functions.map((x) => x.name), [...open, "expense_correction_admit", "expense_correction_category", "expense_correction_due", "expense_correction_entered", "expense_correction_held", "expense_correction_month", "expense_correction_next", "expense_correction_older", "expense_correction_on_report", "expense_correction_own_month", "expense_correction_report", "expense_correction_store"].sort());
  for (const x of functions) assert.deepEqual([x.definer, x.config, x.runs], [true, "search_path=pg_catalog, pg_temp", open.includes(x.name) ? ["authenticated"] : []], x.name);
  await assert.rejects(tx(accountant.userId, (c) => c.query("SELECT app.expense_correction_facts($1,$2,true,NULL)", [ORG2_ID, randomUUID()]), { orgId: ORG_ID, environment: "live" }));
  const f = await home();
  await pay(f, 5000, nov);
  const expense = await spend(f, 3000, nov);
  await issue(f.owner, nov);
  await fix(expense, 1000);
  for (const table of tables.slice(0, 2)) for (const sql of [`UPDATE app.${table} SET created_at=now()`, `DELETE FROM app.${table}`, `TRUNCATE app.${table} CASCADE`]) {
    await assert.rejects(db.query(sql), (error: { code?: string }) => error.code === "55000", sql);
  }
});
