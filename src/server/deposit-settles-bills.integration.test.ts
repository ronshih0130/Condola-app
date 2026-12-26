// MGT-157-AC9/AC13, MGT-168-AC10: a bill still owed after the lease ended, taken from the deposit in 退租結算. Made-up data on a disposable clone.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { receiptAction } from "./b011-receipts";
import { r3moAction } from "./b011-r3mo";
import { stopLeaseEndBill } from "./b124-lease-end";
import { incomeExpenseLines } from "./b3-income-report";
import { closeStatus, moneyMonthsSql, monthCloseReadiness, reconciles, unexplained } from "./b3-month-close";
import { moneyMonthBills, moneyMonthReports } from "./b3-money-month";
import { recordMoneyChoices } from "./b074-record-money";
import { invoiceRecordHistory } from "./b076-record-history";
import { query, svc, tx } from "./db";
import { DAILY_OPS_FLAG_SQL } from "./b057-daily-ops-flags";
import { addUnpaidBill, DEPOSIT_BILLS_FLAG, depositSettlementView, finalizeSettlement } from "./deposit-settlement";
import { decideOwnerPayment, ownerPendingPayments } from "./b062-owner-payments";
import { selectOwnerAccount, setOwnerPaymentFlags, syntheticOwner } from "./b062-owner-payments.test.fixture";
import { closeMonth, confirmPayment, dbCodeOf, recordPayment } from "./domain";
import { FlowError } from "./errors";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { ORG_ID, USERS } from "./ids";
import { generateFullBills } from "./j32-full-bill-generate";
import { recordDepositTopup } from "./mf3-deposit-topup";
import { openTopups } from "./open-topups";
import { calculateStatement } from "./statement-calculation";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { readEndedBills } from "./today-ended-bills";
import type { Session } from "./types";
import { confirmElectricityReview, reviewElectricity } from "./utility-correction";
import { confirmUtilityRun, prepareUtilityRun, voidUtilityRun } from "./utility-posting";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const originalUrl = process.env.DATABASE_URL!;
const staff: Session = { userId: USERS.admin, sessionId: randomUUID(), email: "admin@example.invalid", name: "Synthetic", kind: "staff", role: "admin", orgId: ORG_ID,
  liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client, last = "", end = "";
const insert = async (sql: string, values: unknown[]) => (await query<{ id: string }>(`${sql} RETURNING id::text`, values)).rows[0].id;
const one = async <T extends object>(sql: string, values: unknown[] = []) => (await query<T>(sql, values)).rows[0];
const NAME = "20261231235850_deposit_settles_bills.sql";

test.before(async () => {
  clone = await cloneTestDatabase(); process.env.DATABASE_URL = clone.url; db = new Client({ connectionString: clone.url }); await db.connect();
  await query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [staff.sessionId, staff.userId, randomUUID()]);
  await query(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"b135b_custodian_settings":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  for (const key of ["billing_previews", "monthly_rent_posting", "deposit_settlement", "deposit_settles_bills", "lease_end_invoices", "record_history"]) {
    await query(`INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [key, ORG_ID]);
    await query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, key]);
  }
  await query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]);
  await enableFullBillForTest(db, ORG_ID);
  ({ last, end } = await one<{ last: string; end: string }>(`SELECT to_char(d-interval '1 month','YYYY-MM') AS last, to_char(d-interval '1 day','YYYY-MM-DD') AS end FROM (SELECT date_trunc('month', clock_timestamp() AT TIME ZONE 'Asia/Taipei') AS d) x`));
});
test.after(async () => { try { await db?.end(); await clone?.cleanup(); } finally { process.env.DATABASE_URL = originalUrl; } });

type Home = { property: string; owner: string; lease: string; tenant: string };
async function home(depositMinor = 4_000_000, keeper: "company" | "owner" = "company", billed?: (x: Home) => Promise<unknown>): Promise<Home> {
  const property = await insert("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei')", [ORG_ID, `Synthetic ${randomUUID()}`]);
  await query("INSERT INTO app.b135_property_custodian_versions(org_id,property_id,custodian,recorded_by,request_id) VALUES($1,$2,$3,$4,$5)", [ORG_ID, property, keeper, USERS.admin, randomUUID()]);
  const unit = await insert("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'1F','whole_unit')", [ORG_ID, property]);
  const owner = await insert("INSERT INTO contacts(org_id,display_name,is_owner) VALUES($1,'Synthetic owner',true)", [ORG_ID]);
  await query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) VALUES($1,$2,$3,'2020-01-01')", [ORG_ID, property, owner]);
  const lease = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor,deposit_amount_minor) VALUES($1,$2,$3,$3,'active','imported',$5::date,'TWD',2000000,$4)`, [ORG_ID, property, unit, depositMinor, billed ? new Date(Date.now() + 172_800_000).toISOString().slice(0, 10) : "2026-01-01"]);
  const tenant = await insert("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic tenant',true)", [ORG_ID]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, tenant]);
  // The deposit can only be billed to a lease that was entered before it started.
  if (billed) { await billed({ property, owner, lease, tenant }); await query("UPDATE leases SET start_date='2026-01-01' WHERE id=$1", [lease]); }
  assert.equal((await receiptAction(staff, async () => ({ action: "record", form: { requestId: randomUUID(), leaseId: lease, amountMinor: String(depositMinor), receivedOn: "2026-01-01" } }))).status, "saved");
  return { property, owner, lease, tenant };
}
type Charge = [type: "rent" | "utility" | "deposit" | "add_on" | "late_fee", minor: number];
async function bill(x: Home, charges: Charge[], month = last) {
  const id = await insert(`INSERT INTO invoices(org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,due_date,period_start,status,source) VALUES($1,$2,$3,$4,$5,'TWD',$6::date,$6::date,'open','recurring')`, [ORG_ID, x.property, x.lease, x.tenant, randomUUID(), `${month}-01`]);
  for (const [n, [type, minor]] of charges.entries())
    await query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor) VALUES($1,$2,$3,$4::charge_type,$4::text,1,$5::bigint,$5::bigint)", [ORG_ID, id, n + 1, type, minor]);
  return id;
}
const leave = (x: Home, day = end) => query("UPDATE leases SET status='ended',moved_out_on=$2::date WHERE id=$1", [x.lease, day]);
const stored = (id: string) => one<{ status: string; paid: string; settled: string; balance: string }>("SELECT status::text,paid_minor::text AS paid,deposit_settled_minor::text AS settled,balance_minor::text AS balance FROM invoices WHERE id=$1", [id]);

type Line = { lineId: string; category: string; amountMinor: string; sourceInvoiceId?: string | null };
type Bill = { invoiceId: string; month: string; amountMinor: string; state: string; problem: string | null };
type Raw = { settlementId: string; revision: number; draft: { versionNo: number; snapshot: { lines: Line[]; totals: { depositMinor: string; totalMinor: string } } } | null; unpaidBills?: Bill[]; topups: unknown[] };
/** The gateway's own answer: what the page is built from. */
async function raw(x: Home, kind = "staff"): Promise<Raw> {
  return svc(staff.userId, async client => {
    await client.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env','live',true)", [ORG_ID]);
    return (await client.query<{ r: Raw }>("SELECT app.b011_view($1,$1,'live',$2,$3,$4) AS r", [ORG_ID, staff.sessionId, kind, x.lease])).rows[0].r;
  });
}
// Spec-Change: MGT-236-AC3: every deduction typed by hand below says what it is for before it is sent.
/** 退租結算 of one lease, step by step, as staff do it. */
async function settlement(x: Home) {
  const opened = await r3moAction(staff, async () => ({ action: "open", form: { requestId: randomUUID(), leaseId: x.lease } }));
  assert.ok(opened.ok, JSON.stringify(opened));
  const target = async () => { const v = await raw(x); return { leaseId: x.lease, settlementId: v.settlementId, requestId: randomUUID(), expectedRevision: String(v.revision) }; };
  const edit = async (form: object) => r3moAction(staff, async () => ({ action: "edit", form: { ...await target(), ...form } as never }));
  const figures = async () => { const { lines, totals } = (await raw(x)).draft!.snapshot; return { expectedReceiptSourceRevision: "1", expectedDepositMinor: totals.depositMinor,
    expectedTotalDeductionMinor: String(lines.reduce((sum, line) => sum + Number(line.amountMinor), 0)), expectedLineCount: lines.length }; };
  return {
    target, edit, figures,
    async take(invoiceId: string) { return addUnpaidBill(staff, { ...await target(), invoiceId }); },
    async send() { return finalizeSettlement(staff, { ...await target(), ...await figures() }); },
    async line(invoiceId: string) { return (await raw(x)).draft!.snapshot.lines.find(line => line.sourceInvoiceId === invoiceId)!; },
    async row(invoiceId: string) { return (await raw(x)).unpaidBills!.find(b => b.invoiceId === invoiceId); },
  };
}
const saved = (r: { ok: boolean }) => { assert.ok(r.ok, JSON.stringify(r)); return r; };
const report = (owner: string, month: string) => tx(staff.userId, async client => {
  const c = await calculateStatement(client, ORG_ID, owner, month);
  return Object.fromEntries(Object.entries(c).filter(([key]) => key !== "fingerprint").map(([key, value]) => [key, JSON.stringify(value, (k, v) => typeof v === "bigint" ? String(v) : k === "invoice_version" ? undefined : v)]));
}, { orgId: ORG_ID, environment: "live" });
const monthRow = async (x: Home, month = last) => {
  const r = await moneyMonthBills(staff, { month }); assert.ok(r.state === "ready", JSON.stringify(r));
  return { row: r.rows.find(row => row.leaseId === x.lease), result: r };
};
const totals = async () => { const c = await monthCloseReadiness(staff, last); assert.ok(c?.totals, JSON.stringify(c)); return c.totals.find(t => t.currency === "TWD")!; };

test("a bill taken from the deposit is settled when the settlement is sent, and not before", async () => {
  const x = await home(), rent = await bill(x, [["rent", 2_000_000]]); await leave(x);
  const s = await settlement(x);
  assert.deepEqual(await s.row(rent), { invoiceId: rent, month: last, dueOn: `${last}-01`, charge: "rent", amountMinor: "2000000", owed: true, state: "open", problem: null });
  saved(await s.take(rent));
  const line = await s.line(rent);
  assert.equal(line.category, "尚未繳清的租金"); assert.equal(line.amountMinor, "2000000");
  assert.equal((await s.row(rent))!.state, "added");
  assert.equal((await s.take(rent)).ok, false, "the same bill twice in one version");
  assert.deepEqual(await stored(rent), { status: "open", paid: "0", settled: "0", balance: "2000000" }, "a draft changes no bill");
  assert.equal((await monthRow(x)).row?.status, "overdue");
  saved(await s.send());
  assert.deepEqual(await stored(rent), { status: "paid", paid: "0", settled: "2000000", balance: "0" });
  assert.equal((await s.row(rent))!.state, "settled");
});

test("MGT-236-AC3b: the deduction says 尚未繳清的租金 only while rent alone is open on the bill, due or not; staff's own words stay", async () => {
  const pay = (x: Home, major: number) => recordPayment(staff, { leaseId: x.lease, amountMajor: major, paidOn: end, last5: "12345", reference: "", requestId: randomUUID() });
  const RENT = "尚未繳清的租金", BILL = "尚未繳清的帳單";
  const { next } = await one<{ next: string }>("SELECT to_char((clock_timestamp() AT TIME ZONE 'Asia/Taipei')+interval '1 month','YYYY-MM') AS next");
  const cases: [name: string, charges: Charge[], paid: number, month: string, category: string, amount: string][] = [
    ["only rent", [["rent", 2_000_000]], 0, last, RENT, "2000000"], ["rent that isn't due yet", [["rent", 2_000_000]], 0, next, RENT, "2000000"], ["rent paid in part", [["rent", 2_000_000]], 5000, last, RENT, "1500000"],
    ["rent and electricity", [["rent", 2_000_000], ["utility", 120_000]], 0, last, BILL, "2120000"], ["rent paid in part, and electricity", [["utility", 120_000], ["rent", 2_000_000]], 5000, last, BILL, "1620000"],
    ["only the electricity is left", [["rent", 2_000_000], ["utility", 120_000]], 20000, last, BILL, "120000"], ["a bill for electricity", [["utility", 120_000]], 0, last, BILL, "120000"],
    ["rent and a late fee", [["rent", 2_000_000], ["late_fee", 50_000]], 0, last, BILL, "2050000"],
  ];
  for (const [name, charges, paid, month, category, amount] of cases) {
    const x = await home(), id = await bill(x, charges, month); await leave(x); if (paid) await pay(x, paid);
    const s = await settlement(x); saved(await s.take(id)); const line = await s.line(id);
    assert.deepEqual([line.category, line.amountMinor], [category, amount], name);
  }
  // Electricity that was taken back with a credit isn't open any more.
  const x = await home(), id = await bill(x, [["rent", 2_000_000], ["utility", 120_000]]);
  await query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor) VALUES($1,$2,3,'credit','沖銷電費',1,-120000,-120000)", [ORG_ID, id]); await leave(x);
  const s = await settlement(x); saved(await s.take(id)); const line = await s.line(id); assert.deepEqual([line.category, line.amountMinor], [RENT, "2000000"], "electricity taken back");
  // The words are staff's to change; the line stays linked to its bill and settles it.
  saved(await s.edit({ op: "save_line", lineId: line.lineId, category: "十月租金", amountMinor: "2000000" })); saved(await s.send());
  assert.deepEqual(await stored(id), { status: "paid", paid: "0", settled: "2000000", balance: "0" });
  saved(await s.edit({ op: "begin_correction" })); assert.equal((await s.line(id)).category, "十月租金");
});

for (const keeper of ["company", "owner"] as const) test(`it isn't a payment anywhere (deposit with the ${keeper})`, async () => {
  const x = await home(4_000_000, keeper), rent = await bill(x, [["rent", 2_000_000]]); await leave(x);
  const money = async () => one(`SELECT (SELECT count(*) FROM payments WHERE org_id=$1)::int AS payments, (SELECT count(*) FROM payment_allocations WHERE org_id=$1)::int AS allocations,
    (SELECT count(*) FROM ledger_transactions WHERE org_id=$1)::int AS ledger, (SELECT count(*) FROM bank_transactions WHERE org_id=$1 AND status::text<>'unmatched')::int AS matched,
    (SELECT count(*) FROM app.deposit_receipts WHERE org_id=$1)::int AS receipts`, [ORG_ID]);
  const income = async () => { const r = await incomeExpenseLines(staff, { mode: "month", month: last, property: x.property }); assert.ok(r.state === "ready", JSON.stringify(r)); return r; };
  const before = { money: await money(), owner: await report(x.owner, last), income: await income(), month: (await monthRow(x)).result.totals, close: await totals() };
  const s = await settlement(x); saved(await s.take(rent)); saved(await s.send());
  assert.deepEqual(await money(), before.money, "a payment, allocation, ledger entry, bank match or receipt was written");
  assert.deepEqual(await report(x.owner, last), before.owner, "the owner's report changed");
  assert.deepEqual(await income(), before.income, "money received changed in 收支報表");
  const after = await monthRow(x);
  // What came from the deposit is neither received nor due any more, on 收款 as on 今天.
  const twd = (rows: typeof before.month) => rows.find(t => t.currency === "TWD") ?? { totalMinor: "0", confirmedMinor: "0" };
  assert.deepEqual([BigInt(twd(before.month).totalMinor) - BigInt(twd(after.result.totals).totalMinor), twd(after.result.totals).confirmedMinor], [BigInt(2_000_000), twd(before.month).confirmedMinor]);
  assert.deepEqual([after.row?.status, after.row?.confirmedMinor, after.row?.remainingMinor], ["settled", "0", "0"]);
  assert.equal((await readEndedBills(staff)).some(b => b.lease_id === x.lease), false);
  // 月結: billed − received − from the deposit = open.
  const close = await totals();
  assert.equal(BigInt(before.close.open) - BigInt(close.open), BigInt(2_000_000)); assert.equal(BigInt(close.deducted ?? 0) - BigInt(before.close.deducted ?? 0), BigInt(2_000_000));
  assert.equal(close.confirmed, before.close.confirmed); assert.equal(unexplained(close), BigInt(0)); 
  // The bills that hold up the close are the same ones as before: a settled bill is never one of them.
  assert.deepEqual(close.issues, before.close.issues); assert.equal(reconciles(close), reconciles(before.close));
});

/** A month before all other money here, so that one bill alone decides whether it can be closed. */
const monthBefore = async () => (await one<{ month: string }>(`SELECT to_char(min(period)-interval '1 month','YYYY-MM') AS month FROM (${moneyMonthsSql("$1")}) m`, [ORG_ID])).month;
const closing = async (month: string) => { const c = await monthCloseReadiness(staff, month); assert.ok(c); return { totals: c.totals, passed: closeStatus(c).passed.totals, enabled: closeStatus(c).enabled }; };
const closed = async () => (await query("SELECT 1 FROM month_closes WHERE org_id=$1", [ORG_ID])).rowCount;
/** The month shows these amounts and is really closed, and then opened again. */
async function closes(month: string, amounts: object) {
  assert.deepEqual(await closing(month), { totals: [amounts], passed: true, enabled: true });
  try { assert.equal(await closeMonth(staff, month, ""), true); assert.equal(await closed(), 1); }
  finally { await query("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]); }
}

test("月結: a month whose bill was partly paid and partly settled from the deposit can be closed; with a settled part that is off by one dollar it can't", async () => {
  const month = await monthBefore();
  const x = await home(), rent = await bill(x, [["rent", 300_000]], month); await leave(x);
  await recordPayment(staff, { leaseId: x.lease, amountMajor: 1000, paidOn: end, last5: "12345", reference: "", requestId: randomUUID() });
  const s = await settlement(x); saved(await s.take(rent)); saved(await s.send());
  assert.deepEqual(await stored(rent), { status: "paid", paid: "100000", settled: "200000", balance: "0" });
  const { number } = await one<{ number: string }>("SELECT invoice_number AS number FROM invoices WHERE id=$1", [rent]);
  const TWD = { currency: "TWD", billed: "300000", confirmed: "100000", deducted: "200000", open: "0", issues: [] as string[] };
  // The functions of the settlement refuse such a part: only the row itself is changed here.
  const part = async (minor: number) => {
    await query("ALTER TABLE invoices DISABLE TRIGGER ALL");
    try { await query("UPDATE invoices SET deposit_settled_minor=$2 WHERE id=$1", [rent, minor]); } finally { await query("ALTER TABLE invoices ENABLE TRIGGER ALL"); }
  };
  for (const wrong of [199_900, 200_100]) {
    await part(wrong);
    assert.deepEqual(await closing(month), { totals: [{ ...TWD, deducted: String(wrong), issues: [number] }], passed: false, enabled: false });
    await assert.rejects(closeMonth(staff, month, "")); assert.equal(await closed(), 0);
  }
  await part(200_000);
  await closes(month, TWD);
});

test("月結: a bill of which the deposit settled only a part stays open, and its month can be closed; the same after the deduction was taken out again", async () => {
  const month = await monthBefore(), x = await home(), rent = await bill(x, [["rent", 300_000]], month); await leave(x);
  const s = await settlement(x); saved(await s.take(rent)); const line = await s.line(rent);
  saved(await s.edit({ op: "save_line", lineId: line.lineId, category: line.category, amountMinor: "100000" })); saved(await s.send());
  assert.deepEqual(await stored(rent), { status: "open", paid: "0", settled: "100000", balance: "200000" });
  await closes(month, { currency: "TWD", billed: "300000", confirmed: "0", deducted: "100000", open: "200000", issues: [] });
  saved(await s.edit({ op: "begin_correction" })); saved(await s.edit({ op: "remove_line", lineId: (await s.line(rent)).lineId })); saved(await s.send());
  assert.deepEqual(await stored(rent), { status: "open", paid: "0", settled: "0", balance: "300000" });
  await closes(month, { currency: "TWD", billed: "300000", confirmed: "0", open: "300000", issues: [] });
});

test("the whole deduction settles the bill, also when the deposit is too small; the rest is owed in the settlement alone", async () => {
  const x = await home(2_000_000), rent = await bill(x, [["rent", 2_420_000]]); await leave(x);
  const s = await settlement(x); saved(await s.take(rent)); const sent = await s.send();
  assert.ok(sent.ok && "position" in sent, JSON.stringify(sent)); assert.equal(sent.position!.remainingTopupMinor, "420000");
  assert.deepEqual(await stored(rent), { status: "paid", paid: "0", settled: "2420000", balance: "0" });
  assert.equal((await one<{ balance_minor: string }>("SELECT balance_minor::text FROM app.f20_lease_due($1,$2)", [ORG_ID, x.lease]))?.balance_minor ?? "0", "0");
  assert.equal((await monthRow(x)).result.outstanding.currencies.some(c => c.amountMinor === "420000"), false);
});

const openOf = async (x: Home) => { const r = await openTopups(staff); assert.ok(r.state === "ready", JSON.stringify(r)); return r.rows.find(row => row.leaseId === x.lease)?.amountMinor ?? null; };
const topUp = async (x: Home, minor: number) => { const r = await recordDepositTopup(staff, { leaseId: x.lease, settlementId: (await raw(x)).settlementId, requestId: randomUUID(), amountMinor: String(minor), receivedOn: end }); assert.ok(r.ok, JSON.stringify(r)); };
/** 「未結餘額」 of 收款: every open bill of the company. */
const outstanding = async (month = last) => Number((await monthRow({ lease: "" } as Home, month)).result.outstanding.currencies.find(c => c.currency === "TWD")?.amountMinor ?? 0);

test("未結餘額 and the open settlements together are what the tenant really owes, at every step", async () => {
  const x = await home(600_000), others = await outstanding(), rent = await bill(x, [["rent", 900_000]]); await leave(x);
  const listed = async () => { const r = await openTopups(staff); assert.ok(r.state === "ready"); return r.rows.filter(row => row.leaseId === x.lease).length; };
  const now = async () => [await outstanding() - others, await openOf(x), await listed()];
  const s = await settlement(x); assert.deepEqual(await now(), [900_000, null, 0]);
  saved(await s.take(rent)); assert.deepEqual(await now(), [900_000, null, 0], "a draft changes nothing");
  saved(await s.send()); assert.deepEqual(await now(), [0, "300000", 1], "sent");
  await topUp(x, 100_000); assert.deepEqual(await now(), [0, "200000", 1], "1,000 received");
  const thisMonth = new Date(Date.parse(`${end}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 7);
  assert.equal(await outstanding(thisMonth) - others, 0); assert.equal(await openOf(x), "200000", "it belongs to no month");
  saved(await s.edit({ op: "begin_correction" })); const line = await s.line(rent); saved(await s.edit({ op: "save_line", lineId: line.lineId, category: line.category, amountMinor: "700000" }));
  assert.deepEqual(await now(), [0, "200000", 1], "a correction that isn't sent changes nothing");
  saved(await s.send()); assert.deepEqual(await now(), [200_000, null, 0], "should pay 1,000 and has paid 1,000: gone, never NT$0");
  // Paid too much on this lease: 0, and another lease's amount stays as it is.
  const y = await home(100_000), theirs = await bill(y, [["rent", 150_000]]); await leave(y); const t = await settlement(y); saved(await t.take(theirs)); saved(await t.send());
  await topUp(y, 50_000); assert.equal(await openOf(y), null);
  saved(await s.edit({ op: "begin_correction" })); saved(await s.edit({ op: "save_line", lineId: (await s.line(rent)).lineId, category: line.category, amountMinor: "650000" })); saved(await s.send());
  assert.deepEqual(await now(), [250_000, null, 0], "1,000 paid of 500");
  const z = await home(100_000), last2 = await bill(z, [["rent", 150_000]]); await leave(z); const u = await settlement(z); saved(await u.take(last2)); saved(await u.send());
  assert.equal(await openOf(z), "50000"); assert.equal(await openOf(x), null);
});

test("money for a settlement can't land on a bill: 記錄收到的錢 has no bill to put it on and refuses", async () => {
  const x = await home(600_000), rent = await bill(x, [["rent", 900_000]]); await leave(x);
  const s = await settlement(x); saved(await s.take(rent)); saved(await s.send());
  const choices = await recordMoneyChoices(staff); assert.ok(choices.state === "ready"); assert.equal(choices.choices.some(c => c.leaseId === x.lease), false);
  await assert.rejects(recordPayment(staff, { leaseId: x.lease, amountMajor: 3000, paidOn: end, last5: "12345", reference: "", requestId: randomUUID() }), /errors\.(amountTooHigh|noInvoice)/);
  assert.equal((await one<{ n: number }>("SELECT count(*)::int AS n FROM payments WHERE lease_id=$1", [x.lease])).n, 0);
  assert.equal(await openOf(x), "300000");
  const maintenance: Session = { ...staff, role: "maintenance" as never };
  assert.notEqual((await openTopups(maintenance)).state, "ready", "only those who may read the settlement");
});

test("a corrected settlement gives the balance back, also with a payment in between", async () => {
  const x = await home(), rent = await bill(x, [["rent", 300_000]]); await leave(x);
  const s = await settlement(x); saved(await s.take(rent)); saved(await s.send());
  saved(await s.edit({ op: "begin_correction" }));
  assert.equal((await stored(rent)).balance, "0", "a draft of a correction changes nothing");
  const line = await s.line(rent);
  saved(await s.edit({ op: "save_line", lineId: line.lineId, category: line.category, amountMinor: "100000" }));
  assert.equal((await stored(rent)).balance, "0");
  saved(await s.send());
  assert.deepEqual(await stored(rent), { status: "open", paid: "0", settled: "100000", balance: "200000" });
  assert.deepEqual([(await monthRow(x)).row?.status, (await monthRow(x)).row?.remainingMinor], ["overdue", "200000"]);
  // What is open again can be paid; a further correction that takes the line out leaves only the payment.
  await recordPayment(staff, { leaseId: x.lease, amountMajor: 2000, paidOn: end, last5: "12345", reference: "", requestId: randomUUID() });
  assert.deepEqual(await stored(rent), { status: "paid", paid: "200000", settled: "100000", balance: "0" });
  saved(await s.edit({ op: "begin_correction" }));
  saved(await s.edit({ op: "remove_line", lineId: (await s.line(rent)).lineId }));
  saved(await s.send());
  assert.deepEqual(await stored(rent), { status: "partially_paid", paid: "200000", settled: "0", balance: "100000" });
  const history = await invoiceRecordHistory(staff, rent); assert.ok(history.state === "ready", JSON.stringify(history));
  const steps = history.rows.flatMap(row => row.changes).filter(c => c.field === "invoices.status").map(c => [c.from, c.to]).reverse();
  assert.deepEqual(steps.slice(0, 2), [["open", "settled"], ["settled", "open"]], "the bill's own history doesn't say that it was paid");
});

test("a cancelled correction changes nothing, and a bill already settled isn't added up", async () => {
  const x = await home(), rent = await bill(x, [["rent", 300_000]]); await leave(x);
  const s = await settlement(x); saved(await s.take(rent)); saved(await s.send());
  saved(await s.edit({ op: "begin_correction" })); saved(await s.edit({ op: "cancel_correction" }));
  assert.equal((await stored(rent)).settled, "300000");
  saved(await s.edit({ op: "begin_correction" }));
  assert.equal((await s.take(rent)).ok, false, "taken once already");
  saved(await s.edit({ op: "save_line", category: "修繕", amountMinor: "5000", ownerPart: "company" })); saved(await s.send());
  assert.deepEqual(await stored(rent), { status: "paid", paid: "0", settled: "300000", balance: "0" });
});

test("a bill that changed after it was added stops the sending; the draft stays and names the line", async () => {
  for (const change of ["part paid", "paid", "stopped", "reported"] as const) {
    const x = await home(), rent = await bill(x, [["rent", 300_000]]); await leave(x);
    const s = await settlement(x); saved(await s.take(rent)); const line = await s.line(rent);
    if (change === "stopped") assert.deepEqual((await stopLeaseEndBill(staff, { leaseId: x.lease, month: last, kind: "written_off", reason: "synthetic", invoiceIds: [rent], requestId: randomUUID() })).ok, true);
    else if (change === "reported") await insert(`INSERT INTO payments(org_id,property_id,lease_id,amount_minor,currency,paid_on,method,status,source,submitted_by) VALUES($1,$5,$2,100000,'TWD',$3,'bank_transfer','submitted','tenant_portal',$4)`, [ORG_ID, x.lease, end, USERS.admin, x.property]);
    else await recordPayment(staff, { leaseId: x.lease, amountMajor: change === "paid" ? 3000 : 1000, paidOn: end, last5: "12345", reference: "", requestId: randomUUID() });
    const before = await stored(rent), draft = (await raw(x)).draft, r = await s.send();
    assert.deepEqual(r, { ok: false, reason: "bills", lines: [{ lineId: line.lineId, problem: change === "reported" ? "reported" : "changed" }] }, change);
    assert.deepEqual(await stored(rent), before, change); assert.deepEqual((await raw(x)).draft, draft, change);
    assert.equal((await s.row(rent))!.problem, change === "reported" ? "reported" : "changed", change);
    if (change === "part paid") {
      saved(await s.edit({ op: "save_line", lineId: line.lineId, category: line.category, amountMinor: "200000" })); saved(await s.send());
      assert.deepEqual(await stored(rent), { status: "paid", paid: "100000", settled: "200000", balance: "0" });
      assert.equal((await monthRow(x)).row?.status, "settled");
    }
  }
});

test("only what the tenant still owes after moving out is offered, and never a bill with the deposit on it", async () => {
  let deposit = "", both = "";
  const x = await home(4_000_000, "company", async h => { deposit = await bill(h, [["deposit", 400_000]]); both = await bill(h, [["deposit", 400_000], ["rent", 300_000]]); }), rent = await bill(x, [["rent", 300_000]]);
  const stopped = await bill(x, [["rent", 100_000]]);
  const s = await settlement(x);
  assert.deepEqual((await raw(x)).unpaidBills, [], "the tenant hasn't moved out");
  assert.equal((await s.take(rent)).ok, false);
  await leave(x);
  const stop = await stopLeaseEndBill(staff, { leaseId: x.lease, month: last, kind: "void", reason: "synthetic", invoiceIds: [stopped], requestId: randomUUID() }); assert.ok(stop.ok, JSON.stringify(stop));
  assert.deepEqual((await raw(x)).unpaidBills!.map(b => b.invoiceId), [rent]);
  for (const id of [deposit, both, stopped, randomUUID()]) assert.equal((await s.take(id)).ok, false);
  const other = await home(), theirs = await bill(other, [["rent", 300_000]]); await leave(other);
  assert.equal((await s.take(theirs)).ok, false, "another lease's bill");
});

test("a former and a next tenant in the same month: only the former tenant's own bill is offered and settled", async () => {
  const x = await home(), own = await bill(x, [["rent", 1_000_000]]); await leave(x, `${last}-15`);
  const contact = await insert("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic next tenant',true)", [ORG_ID]);
  const lease = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor,deposit_amount_minor)
    SELECT org_id,property_id,unit_id,target_unit_id,'active','imported',$2::date,'TWD',2000000,4000000 FROM leases WHERE id=$1`, [x.lease, `${last}-16`]);
  await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, lease, contact]);
  const next = { ...x, lease, tenant: contact }, theirs = await bill(next, [["rent", 1_000_000]]);
  const s = await settlement(x);
  assert.deepEqual((await raw(x)).unpaidBills!.map(b => b.invoiceId), [own], "the next tenant's bill of the same month is offered");
  const refused = await s.take(theirs); assert.ok(!refused.ok && refused.reason === "invalid", JSON.stringify(refused));
  saved(await s.take(own)); saved(await s.send());
  assert.deepEqual([(await stored(own)).settled, (await stored(theirs)).settled, (await stored(theirs)).balance], ["1000000", "0", "1000000"]);
  const { result } = await monthRow(x);
  assert.deepEqual([x.lease, lease].map(id => result.rows.find(row => row.leaseId === id)?.remainingMinor), ["0", "1000000"]);
});

test("a settlement sent earlier with the rent typed by hand changes nothing by itself; 更正 can link it", async () => {
  const x = await home(), rent = await bill(x, [["rent", 300_000]]); await leave(x);
  const s = await settlement(x); saved(await s.edit({ op: "save_line", category: "逾期未繳的租金", amountMinor: "300000", ownerPart: "company" })); saved(await s.send());
  assert.equal((await stored(rent)).balance, "300000"); assert.equal((await s.row(rent))!.state, "sent_locked");
  saved(await s.edit({ op: "begin_correction" })); const typed = (await raw(x)).draft!.snapshot.lines[0];
  saved(await s.edit({ op: "remove_line", lineId: typed.lineId })); saved(await s.take(rent)); saved(await s.send());
  assert.deepEqual(await stored(rent), { status: "paid", paid: "0", settled: "300000", balance: "0" });
});

test("moved out, the lease still running, November settled from the deposit: a payment reported without a bill stands under December for staff and for the tenant", async () => {
  const x = await home(), { now } = await one<{ now: string }>("SELECT to_char(clock_timestamp() AT TIME ZONE 'Asia/Taipei','YYYY-MM') AS now"), november = await bill(x, [["rent", 300_000]]), december = await bill(x, [["rent", 300_000]], now);
  await query("UPDATE leases SET moved_out_on=$2::date WHERE id=$1", [x.lease, end]);
  const user = randomUUID(); await query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [user, `${user}@example.invalid`]);
  await query("INSERT INTO profiles(id,display_name) VALUES($1,'Synthetic') ON CONFLICT(id) DO NOTHING", [user]); await query("UPDATE contacts SET user_id=$2 WHERE id=$1", [x.tenant, user]);
  const s = await settlement(x); saved(await s.take(november)); saved(await s.send()); assert.deepEqual([(await stored(november)).balance, (await stored(december)).balance], ["0", "300000"]);
  const report = await insert(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by) VALUES($1,$2,$3,$4,'TWD',300000,current_date,'bank_transfer','submitted','tenant_portal',$5)`, [ORG_ID, x.property, x.lease, x.tenant, user]);
  for (const month of [last, now]) {
    const staffSee = await moneyMonthReports(staff, { month, leaseIds: [x.lease] }); assert.ok(staffSee.state === "ready", JSON.stringify(staffSee));
    assert.deepEqual(staffSee.attached.map(r => [r.id, r.billRows]), month === now ? [[report, [{ leaseId: x.lease, month: now }]]] : [], month);
  }
  const tenantSees = await tx(user, async client => (await client.query<{ month: string }>("SELECT to_char(month,'YYYY-MM') AS month FROM app.tenant_lease_payments($1,$2) WHERE payment_id=$3", [ORG_ID, x.lease, report])).rows, { orgId: ORG_ID, environment: "live" });
  assert.deepEqual(tenantSees, [{ month: now }]);
});

/** Two real sessions in a fixed order: the first holds its work open until the second is seen waiting for a lock. */
async function waiting(work: Promise<unknown>, sessions = 1) {
  let done = false; void work.then(() => { done = true; }, () => { done = true; });
  for (;;) {
    if (done) return false;
    if ((await db.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND pid<>pg_backend_pid()")).rowCount! >= sessions) return true;
    await new Promise(resolve => setImmediate(resolve));
  }
}
test("a payment and the sending at the same moment: whichever is first, the bill is settled once", async () => {
  for (const first of ["payment", "settlement"] as const) {
    const x = await home(), rent = await bill(x, [["rent", 300_000]]); await leave(x);
    const s = await settlement(x); saved(await s.take(rent));
    const form = { ...await s.target(), ...await s.figures() }, pay = () => recordPayment(staff, { leaseId: x.lease, amountMajor: 3000, paidOn: end, last5: "12345", reference: "", requestId: randomUUID() });
    const a = new Client({ connectionString: clone!.url }); await a.connect();
    try {
      await a.query("BEGIN");
      let second: Promise<unknown>;
      if (first === "payment") {
        // The payment's own order: its bills are locked and paid, not yet committed.
        await a.query("SELECT id FROM invoices WHERE org_id=$1 AND lease_id=$2 AND status IN ('open','partially_paid') ORDER BY id FOR UPDATE", [ORG_ID, x.lease]);
        const payment = (await a.query(`INSERT INTO payments(org_id,property_id,lease_id,amount_minor,currency,paid_on,method,status,source,submitted_by,confirmed_by,confirmed_at) VALUES($1,$5,$2,300000,'TWD',$3,'bank_transfer','confirmed','manager_entry',$4,$4,now()) RETURNING id`, [ORG_ID, x.lease, end, USERS.admin, x.property])).rows[0].id;
        await a.query("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES($1,$2,$3,300000)", [ORG_ID, payment, rent]);
        second = finalizeSettlement(staff, form);
      } else {
        await a.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env','live',true),set_config('request.jwt.claim.sub',$2,true),set_config('request.jwt.claim.role','service_role',true)", [ORG_ID, staff.userId]);
        const r = (await a.query("SELECT app.b011_send($1,$1,'live',$2,$3,$4,$5,$6,$7,$8,$9,$10) AS r", [ORG_ID, staff.sessionId, form.requestId, form.leaseId, form.settlementId, form.expectedRevision, form.expectedDepositMinor, form.expectedTotalDeductionMinor, form.expectedLineCount, form.expectedReceiptSourceRevision])).rows[0].r;
        assert.equal(r.status, "saved"); second = pay();
      }
      const outcome = second.then(value => ({ value }), error => ({ error }));
      assert.equal(await waiting(outcome), true, "the second one waits for the first");
      await a.query("COMMIT");
      const result = await outcome;
      if (first === "payment") { assert.equal((result as { value: { ok: boolean; reason: string } }).value.reason, "bills"); assert.deepEqual(await stored(rent), { status: "paid", paid: "300000", settled: "0", balance: "0" }); }
      else { assert.ok("error" in result, "the payment found nothing left to pay"); assert.deepEqual(await stored(rent), { status: "paid", paid: "0", settled: "300000", balance: "0" }); }
    } finally { await a.end(); }
  }
});

// The lock order, with the real paths on both sides: staff send the settlement while somebody else works on the same bill or the same lease.
// A third session holds one lock and gives it back when both are seen waiting, or when one is done: nothing here waits by the clock.
const DEADLOCK = "40P01";
/** One side, with the database's own code when it was refused. */
function side<T>(start: (seen: (error: unknown) => never) => Promise<T>) {
  const codes: (string | undefined)[] = [], seen = (error: unknown): never => { codes.push(dbCodeOf(error)); throw error; };
  return { codes, end: start(seen).then(value => ({ value, error: undefined }), error => { codes.push(dbCodeOf(error)); return { value: undefined, error: error as unknown }; }) };
}
type Sent = Awaited<ReturnType<typeof finalizeSettlement>>;
/** Stops a side when all is written and nothing is committed: `written` says that it got there, `open` lets it go on. */
function pause() {
  let ready = () => {}, open = () => {}; const written = new Promise<void>(resolve => { ready = resolve; }), gate = new Promise<void>(resolve => { open = resolve; });
  return { written, open: () => open(), stop: () => { ready(); return gate; } };
}
const sending = (form: Parameters<typeof finalizeSettlement>[1], at?: ReturnType<typeof pause>) => side<Sent>(seen =>
  finalizeSettlement(staff, form, { transaction: (user, work, options) => svc(user, async c => { const r = await work(c); await at?.stop(); return r; }, options).catch(seen) }));
const formOf = async (s: Awaited<ReturnType<typeof settlement>>) => ({ ...await s.target(), ...await s.figures() });
async function holding<T>(sql: string, values: unknown[], work: (release: () => Promise<unknown>, holder: Client) => Promise<T>) {
  const other = new Client({ connectionString: clone!.url }); await other.connect();
  try { await other.query("BEGIN"); await other.query(sql, values); return await work(() => other.query("COMMIT"), other); } finally { await other.end(); }
}
const KEY = "SELECT pg_advisory_xact_lock(hashtextextended($1,0))";
/** Everyone who waits right now, and for whom. `locked`: leases and bills, where it has locked rows; a row is only locked under a stronger lock on its
 * table than a reader takes, so an empty list means none. "at the reports": it waits for the company's owner reports (app.lock_owner_months). */
const NAMED = (a: string) => `CASE WHEN ${a}.query LIKE '%app.b011_send(%' THEN 'sending' WHEN ${a}.query LIKE '%app.lock_owner_months(%' THEN 'at the reports' ELSE 'other' END`;
const standing = async () => (await db.query<{ who: string; locked: string[]; behind: string[] }>(`SELECT ${NAMED("a")} AS who,
    ARRAY(SELECT DISTINCT c.relname::text FROM pg_locks l JOIN pg_class c ON c.oid=l.relation WHERE l.pid=a.pid AND l.granted AND l.mode<>'AccessShareLock'
      AND l.relation IN ('public.leases'::regclass,'public.invoices'::regclass) ORDER BY 1) AS locked,
    ARRAY(SELECT ${NAMED("b")} FROM pg_stat_activity b WHERE b.pid=ANY(pg_blocking_pids(a.pid)) ORDER BY 1) AS behind
  FROM pg_stat_activity a WHERE a.datname=current_database() AND a.wait_event_type='Lock' AND a.pid<>pg_backend_pid() ORDER BY 1`)).rows;
/** What keeps the two apart: the sending queues at the company's reports first, as a payment and the voiding of electricity do (MGT-236)... */
const REPORTS_FIRST = ["app.b011_send(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,bigint,bigint,integer,bigint)", " PERFORM app.lock_owner_months(p_org); -- as a payment does, before anything else of the lease\n"] as const;
/** ...and it has the lease before the bills (MGT-157). */
const LEASE_FIRST = ["app.b011_lock_bills(uuid,uuid,uuid,uuid)", " PERFORM 1 FROM public.leases l WHERE l.org_id=p_org AND l.id=p_lease FOR KEY SHARE;\n"] as const;
/** The proof by removal: the same work while the database's functions lack these lines. */
async function without<T>(parts: (readonly [name: string, line: string])[], work: () => Promise<T>) {
  const whole: string[] = [];
  try {
    for (const [name, line] of parts) {
      const { def } = await one<{ def: string }>("SELECT pg_get_functiondef($1::regprocedure) AS def", [name]); assert.equal(def.split(line).length, 2, name);
      whole.push(def); await query(def.replace(line, ""));
    }
    return await work();
  } finally { for (const def of whole) await query(def); }
}

test("lock order: a payment recorded by hand on the same bill", async () => {
  for (const first of ["payment", "settlement"] as const) {
    const x = await home(), rent = await bill(x, [["rent", 300_000]]); await leave(x);
    const s = await settlement(x); saved(await s.take(rent)); const form = await formOf(s);
    const pay = () => side(() => recordPayment(staff, { leaseId: x.lease, amountMajor: 1000, paidOn: end, last5: "12345", reference: "", requestId: randomUUID() }));
    await holding(KEY, [`b087:${ORG_ID}:${x.lease}`], async release => {
      const paying = first === "payment" ? pay() : undefined, early = first === "payment" ? undefined : sending(form);
      assert.equal(await waiting((paying ?? early)!.end), true, `${first} waits`);
      const payment = paying ?? pay(), settled = early ?? sending(form);
      assert.equal(await waiting(Promise.race([payment.end, settled.end]), 2), true, "both wait");
      await release();
      const [paid, sent] = [await payment.end, await settled.end];
      assert.deepEqual([...payment.codes, ...settled.codes].filter(code => code === DEADLOCK), [], first);
      if (first === "payment") {
        assert.equal(paid.error, undefined); assert.equal((sent.value as { reason?: string }).reason, "bills");
        assert.deepEqual(await stored(rent), { status: "partially_paid", paid: "100000", settled: "0", balance: "200000" });
      } else {
        assert.ok(paid.error, "nothing left to pay"); saved(sent.value!);
        assert.deepEqual(await stored(rent), { status: "paid", paid: "0", settled: "300000", balance: "0" });
      }
    });
  }
});

type NextBill = { state: string; digest: string };
test("lock order: the issue of the lease's full bill", async () => {
  for (const first of ["full bill", "settlement", "full bill, holding the home"] as const) {
    const x = await home(), withElectricity = first === "full bill, holding the home";
    const earlier = (await one<{ m: string }>("SELECT to_char(($1||'-01')::date-interval '1 month','YYYY-MM') AS m", [last])).m, fee = await bill(x, [["add_on", 300_000]], earlier);
    if (withElectricity) {
      const unit = (await one<{ id: string }>("UPDATE units SET electricity_method='by_reading',rate_per_kwh=5 WHERE id=(SELECT unit_id FROM leases WHERE id=$1) RETURNING id::text", [x.lease])).id;
      await query("INSERT INTO app.property_taipower_payers(org_id,property_id,payer,set_by) VALUES($1,$2,'company',$3)", [ORG_ID, x.property, USERS.admin]);
      const { runId } = await prepareUtilityRun(staff, { unitId: unit, periodStart: `${last}-01`, periodEnd: end, rateMajor: 5, totalKwh: null, billTotalMajor: 1200, overrideReason: "", readings: [{ spaceId: unit, kwh: 240 }], taipowerPayer: "company" });
      await confirmUtilityRun(staff, runId);
    }
    await leave(x);
    const s = await settlement(x); saved(await s.take(fee));
    if (withElectricity) {
      const rows = ((await raw(x)) as unknown as { postLeaseElectricity?: { registrationId: string; byHand?: boolean }[] }).postLeaseElectricity; assert.equal(rows?.length, 1, JSON.stringify(rows)); assert.ok(!rows[0].byHand);
      const form = { ...await s.target(), registrationId: rows[0].registrationId }; saved(await r3moAction(staff, async () => ({ action: "addElectricity", form }), {}, "addElectricity") as { ok: boolean });
    }
    const form = await formOf(s);
    const plan = async () => (await one<{ p: NextBill }>("SELECT app.j32_full_bill_plan($1,$2,$3::date,(SELECT (clock_timestamp() AT TIME ZONE timezone)::date FROM organizations WHERE id=$1)) AS p", [ORG_ID, x.lease, `${last}-01`])).p;
    const issue = async (at?: ReturnType<typeof pause>) => { const p = await plan(); assert.equal(p.state, "ready", JSON.stringify(p));
      return side(async seen => (await generateFullBills(staff, { month: last, rows: [{ leaseId: x.lease, digest: p.digest }] }, { transaction: (user, work, options) => svc(user, async c => { const r = await work(c); await at?.stop(); return r; }, options).catch(seen) })).outcomes[0]); };
    let sent: Awaited<ReturnType<typeof sending>["end"]>, issued: { value?: { status: string; code?: string } }, codes: (string | undefined)[];
    if (withElectricity) {
      // The issue has the home and waits for the company's bill number; the sending has the lease and its bill and waits for the home.
      [sent, issued, codes] = await holding("SELECT pg_advisory_xact_lock(hashtext('invoice-seq'),hashtext($1))", [ORG_ID], async release => {
        const b = await issue(); assert.equal(await waiting(b.end), true, "the issue waits for the number");
        const a = sending(form); assert.equal(await waiting(Promise.race([a.end, b.end]), 2), true, "the sending waits for the home");
        await release(); return [await a.end, await b.end, [...a.codes, ...b.codes]] as const;
      });
      assert.equal(issued.value?.code, "rejected_conflict");
    } else {
      const at = pause();
      if (first === "full bill") {
        const b = await issue(at); await Promise.race([at.written, b.end]); const a = sending(form);
        try { assert.equal(await waiting(a.end), true, "the sending waits for the lease"); } finally { at.open(); }
        [sent, issued, codes] = [await a.end, await b.end, [...a.codes, ...b.codes]];
        assert.equal(issued.value?.status, "issued");
      } else {
        // Issuing doesn't wait for the lease: it says at once that something changed.
        const a = sending(form, at); await Promise.race([at.written, a.end]);
        try { const b = await issue(); issued = await b.end; codes = [...b.codes]; } finally { at.open(); }
        sent = await a.end; codes.push(...a.codes);
        assert.equal(issued.value?.code, "rejected_conflict");
      }
    }
    assert.deepEqual(codes.filter(code => code === DEADLOCK), [], first); saved(sent.value!);
    if (first !== "full bill") assert.equal((await (await issue()).end).value?.status, "issued", "staff press again");
    assert.deepEqual(await stored(fee), { status: "paid", paid: "0", settled: "300000", balance: "0" });
    // The month's bill holds the rent alone: it stays owed, and the electricity taken from the deposit isn't billed again.
    assert.deepEqual((await query("SELECT total_minor::text AS total,balance_minor::text AS balance FROM invoices WHERE lease_id=$1 AND id<>$2 AND status<>'void'", [x.lease, fee])).rows, [{ total: "2000000", balance: "2000000" }], first);
  }
});

test("lock order: the owner confirms a payment while staff send the settlement", async t => {
  await setOwnerPaymentFlags(db, true);
  const owner = await syntheticOwner(db, ORG_ID, "Synthetic collecting owner");
  const reported = async () => {
    const x = await home(), rent = await bill(x, [["rent", 300_000]]);
    await query("UPDATE property_owners SET owner_contact_id=$2 WHERE property_id=$1", [x.property, owner.contact]);
    await selectOwnerAccount(db, ORG_ID, x.property, x.lease, owner.contact); await leave(x);
    const payment = await insert(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by,payer_account_last5) VALUES($1,$2,$3,$4,'TWD',100000,$5,'bank_transfer','submitted','tenant_portal',$6,'12345')`, [ORG_ID, x.property, x.lease, x.tenant, end, USERS.tenant]);
    const s = await settlement(x); saved(await s.take(rent));
    const listed = await ownerPendingPayments(owner.session, payment); assert.ok(listed.state === "ready" && listed.rows[0]?.preview, JSON.stringify(listed));
    const version = listed.rows[0].preview.version, confirming = () => side(seen => decideOwnerPayment(owner.session, "confirm", { paymentId: payment, version }, { confirm: (...call) => confirmPayment(...call).catch(seen) }));
    return { x, rent, payment, form: await formOf(s), confirming };
  };
  const state = async (id: string) => (await one<{ status: string }>("SELECT status::text FROM payments WHERE id=$1", [id])).status;
  /** The sending stops between its bills and its next lock; the owner comes; then both go on. */
  const meet = async () => {
    const r = await reported();
    return holding(KEY, [`b011/lease/${ORG_ID}/${r.x.lease}`], async release => {
      const a = sending(r.form); assert.equal(await waiting(a.end), true, "the sending waits between its locks");
      const b = r.confirming(), waits = await waiting(b.end, 2), at = await standing(), meanwhile = { payment: await state(r.payment), bill: await stored(r.rent) }; await release();
      return { ...r, waits, at, meanwhile, sent: await a.end, answered: await b.end, codes: [...a.codes, ...b.codes] };
    });
  };
  /** Both go through, one after the other. */
  const inOrder = async (r: Awaited<ReturnType<typeof meet>>) => {
    assert.equal(r.waits, true, "the owner waits for the sending"); assert.ok(!r.codes.includes(DEADLOCK), String(r.codes));
    // MGT-168-AC10: nothing is sent while a payment that the tenant reported is waiting for its answer.
    assert.deepEqual((r.sent.value as { lines?: { problem: string }[] }).lines?.map(line => line.problem), ["reported"]);
    assert.deepEqual(r.meanwhile, { payment: "submitted", bill: { status: "open", paid: "0", settled: "0", balance: "300000" } });
    assert.deepEqual(r.answered.value, { ok: true }); assert.equal(await state(r.payment), "confirmed");
    const paid = { status: "partially_paid", paid: "100000", settled: "0", balance: "200000" }; assert.deepEqual(await stored(r.rent), paid);
    // Each pressed again: neither counts a second time.
    assert.equal((await r.confirming().end).value!.ok, false); assert.equal(((await sending(r.form).end).value as { reason?: string }).reason, "bills"); assert.deepEqual(await stored(r.rent), paid);
  };
  // Spec-Change: MGT-236: the sending takes the company's reports first, as the owner's payment does. The owner waits there, before the lease, and the press goes through.
  await t.test("the sending came first: the owner waits at the company's reports without the lease; the sending stops because of the reported payment, then the owner's press goes through", async () => {
    const r = await meet();
    assert.deepEqual(r.at, [{ who: "at the reports", locked: [], behind: ["sending"] }, { who: "sending", locked: ["invoices", "leases"], behind: ["other"] }]);
    await inOrder(r);
  });
  await t.test("without the reports first, the lease still keeps them apart: the owner is refused at once, and the owner's next press goes through", () => without([REPORTS_FIRST], async () => {
    const r = await meet();
    assert.equal(r.waits, false, "the owner never waits while holding the lease"); assert.ok(!r.codes.includes(DEADLOCK), String(r.codes));
    // MGT-168-AC10: nothing is sent while a payment that the tenant reported is waiting for its answer.
    assert.deepEqual((r.sent.value as { lines?: { problem: string }[] }).lines?.map(line => line.problem), ["reported"]); assert.equal(r.answered.value!.ok, false);
    assert.equal(await state(r.payment), "submitted"); assert.deepEqual(await stored(r.rent), { status: "open", paid: "0", settled: "0", balance: "300000" });
    assert.deepEqual((await r.confirming().end).value, { ok: true }); assert.equal(await state(r.payment), "confirmed");
    assert.deepEqual(await stored(r.rent), { status: "partially_paid", paid: "100000", settled: "0", balance: "200000" });
  }));
  await t.test("the owner came first: the sending reads the bill again after both locks and stops", async () => {
    const r = await reported();
    await holding("SELECT 1 FROM invoices WHERE id=$1 FOR UPDATE", [r.rent], async release => {
      const b = r.confirming(); assert.equal(await waiting(b.end), true, "the owner has the lease and waits for the bill");
      const a = sending(r.form); assert.equal(await waiting(Promise.race([a.end, b.end]), 2), true, "the sending waits for the owner");
      assert.deepEqual((await standing()).filter(s => s.who === "sending"), [{ who: "sending", locked: [], behind: ["other"] }], "without the lease and without the bill"); await release();
      assert.deepEqual((await b.end).value, { ok: true }); assert.equal(((await a.end).value as { reason?: string }).reason, "bills"); assert.ok(![...a.codes, ...b.codes].includes(DEADLOCK));
    });
    assert.equal(await state(r.payment), "confirmed");
    assert.deepEqual(await stored(r.rent), { status: "partially_paid", paid: "100000", settled: "0", balance: "200000" });
  });
  // Spec-Change: MGT-236: this was the circle. With the reports first it can't close any more; without them it comes back, below.
  await t.test("without the lease's lock before the bills, the same meeting still goes through, one after the other", () => without([LEASE_FIRST], async () => inOrder(await meet())));
  await t.test("without the reports first and without the lease's lock before the bills, the same meeting ends in a deadlock", () => without([REPORTS_FIRST, LEASE_FIRST], async () => {
    const r = await meet();
    assert.equal(r.waits, true); assert.ok(r.codes.includes(DEADLOCK), String(r.codes));
    // PostgreSQL ended one of the two whole: the bill holds one of them, never both.
    const now = await stored(r.rent); assert.equal(BigInt(now.paid) + BigInt(now.settled) + BigInt(now.balance), BigInt(300_000)); assert.ok(now.paid === "0" || now.settled === "0");
  }));
});

test("lock order: voiding a registration that was billed before full bills were switched on, while staff send the settlement", async t => {
  const earlier = (await one<{ m: string }>("SELECT to_char(($1||'-01')::date-interval '1 month','YYYY-MM') AS m", [last])).m;
  /** A settlement with that registration's bill and the electricity after it, ready to be sent. */
  const ready = async () => {
    const x = await home(), { unit } = await one<{ unit: string }>("UPDATE units SET electricity_method='by_reading',rate_per_kwh=5 WHERE id=(SELECT unit_id FROM leases WHERE id=$1) RETURNING id::text AS unit", [x.lease]);
    await query("INSERT INTO app.property_taipower_payers(org_id,property_id,payer,set_by) VALUES($1,$2,'company',$3)", [ORG_ID, x.property, USERS.admin]);
    const register = async (month: string, kwh: number) => {
      const day = (await one<{ d: string }>("SELECT to_char(($1||'-01')::date+interval '1 month'-interval '1 day','YYYY-MM-DD') AS d", [month])).d;
      const { runId } = await prepareUtilityRun(staff, { unitId: unit, periodStart: `${month}-01`, periodEnd: day, rateMajor: 5, totalKwh: null, billTotalMajor: kwh * 5, overrideReason: "", readings: [{ spaceId: unit, kwh }], taipowerPayer: "company" });
      await confirmUtilityRun(staff, runId); return runId;
    };
    await query(`UPDATE organizations SET feature_flags=feature_flags||'{"full_bill_v1":false}'::jsonb WHERE id=$1`, [ORG_ID]);
    let run: string; try { run = await register(earlier, 200); } finally { await enableFullBillForTest(db, ORG_ID); }
    const { old } = await one<{ old: string }>("SELECT posted_invoice_id::text AS old FROM utility_allocation_lines WHERE run_id=$1 AND posted_invoice_id IS NOT NULL", [run]);
    await register(last, 240); await leave(x);
    const s = await settlement(x); saved(await s.take(old));
    const rows = ((await raw(x)) as unknown as { postLeaseElectricity?: { registrationId: string }[] }).postLeaseElectricity; assert.equal(rows?.length, 1, JSON.stringify(rows));
    const electricity = { ...await s.target(), registrationId: rows![0].registrationId }; saved(await r3moAction(staff, async () => ({ action: "addElectricity", form: electricity }), {}, "addElectricity") as { ok: boolean });
    const form = await formOf(s), clean = await stored(old); assert.deepEqual(clean, { status: "open", paid: "0", settled: "0", balance: "100000" });
    // All that voiding writes, and all that sending writes.
    const electric = () => one(`SELECT (SELECT to_jsonb(r) FROM utility_allocation_runs r WHERE r.id=$1) AS run, (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM utility_allocation_lines l WHERE l.run_id=$1) AS lines,
      (SELECT jsonb_agg(to_jsonb(t) ORDER BY t.id) FROM ledger_transactions t WHERE t.property_id=$2) AS ledger, (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.id) FROM expenses e WHERE e.property_id=$2) AS costs,
      (SELECT jsonb_agg(to_jsonb(i)-'deposit_settled_minor'-'balance_minor'-'status'-'updated_at'-'has_sent_deduction' ORDER BY i.id) FROM invoices i WHERE i.lease_id=$3) AS bills, (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM invoice_lines l JOIN invoices i ON i.id=l.invoice_id WHERE i.lease_id=$3) AS bill_lines`, [run, x.property, x.lease]);
    const settled = () => one(`SELECT to_jsonb(h) AS record, (SELECT count(*)::int FROM app.deposit_settlement_versions v WHERE v.settlement_id=h.id) AS versions, (SELECT count(*)::int FROM app.deposit_settlement_revisions v WHERE v.settlement_id=h.id) AS revisions,
      (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.id) FROM app.deposit_settlement_lines l WHERE l.settlement_id=h.id) AS lines, (SELECT sum(i.deposit_settled_minor)::text FROM invoices i WHERE i.lease_id=h.lease_id) AS part FROM app.deposit_settlement_records h WHERE h.lease_id=$1`, [x.lease]);
    const before = { electric: await electric(), settled: await settled() }, voiding = () => side(() => voidUtilityRun(staff, run, "synthetic"));
    return { x, run, old, s, form, electric, settled, before, voiding };
  };
  // Spec-Change: MGT-236: the sending takes the company's reports first, as the voiding does. Nobody is ended any more: the second waits there, and both go through.
  await t.test("the sending came first: the voiding waits at the company's reports, then both are done", async () => {
    const { x, run, old, form, voiding } = await ready();
    const [sent, voided, codes] = await holding(KEY, [`b011/lease/${ORG_ID}/${x.lease}`], async release => {
      const a = sending(form); assert.equal(await waiting(a.end), true, "the sending waits for the settlement");
      const b = voiding(); assert.equal(await waiting(Promise.race([a.end, b.end]), 2), true, "the voiding waits for the sending");
      assert.deepEqual(await standing(), [{ who: "at the reports", locked: [], behind: ["sending"] }, { who: "sending", locked: ["invoices", "leases"], behind: ["other"] }]);
      await release(); return [await a.end, await b.end, [...a.codes, ...b.codes]] as const;
    });
    assert.ok(!codes.includes(DEADLOCK), String(codes)); saved(sent.value!); assert.equal(voided.error, undefined); assert.equal(voided.value!.reversed, 1);
    assert.deepEqual(await stored(old), { status: "paid", paid: "0", settled: "100000", balance: "0" }, "a settled bill stays; the credit is a bill of its own");
    assert.equal((await voidUtilityRun(staff, run, "synthetic")).reversed, 0, "pressed again: void already");
    assert.deepEqual(await stored(old), { status: "paid", paid: "0", settled: "100000", balance: "0" });
  });
  await t.test("the voiding came first: the sending waits without the lease and the bill, then stops because the bill changed", async () => {
    const { run, old, s, form, settled, before, voiding } = await ready();
    const [sent, voided, codes] = await holding("SELECT pg_advisory_xact_lock(hashtext($1))", [`utility-post:${run}`], async release => {
      const b = voiding(); assert.equal(await waiting(b.end), true, "the voiding has the reports and waits for the registration");
      const a = sending(form); assert.equal(await waiting(Promise.race([a.end, b.end]), 2), true, "the sending waits for the voiding");
      assert.deepEqual((await standing()).filter(row => row.who === "sending"), [{ who: "sending", locked: [], behind: ["other"] }]);
      await release(); return [await a.end, await b.end, [...a.codes, ...b.codes]] as const;
    });
    assert.ok(!codes.includes(DEADLOCK), String(codes)); assert.equal((sent.value as { reason?: string }).reason, "bills"); assert.equal(voided.value!.reversed, 1);
    assert.deepEqual(await settled(), before.settled, "a part of the sending was written");
    const again = await finalizeSettlement(staff, form); assert.equal((again as { reason?: string }).reason, "bills", "pressed again: the bill isn't what it was");
    saved(await s.edit({ op: "remove_line", lineId: (await s.line(old)).lineId })); saved(await s.send());
  });
  await t.test("without the reports first: PostgreSQL ends one of the two whole, and pressing again works", t => without([REPORTS_FIRST], async () => {
    const ended = new Set<string>();
    const round = async (late: boolean) => {
      const home = await ready();
      const { x, form, voiding } = home;
      // The sending has the bill and waits for the settlement; the voiding has the home's electricity and waits for the bill. Then the sending wants the electricity.
      return holding(KEY, [`b011/lease/${ORG_ID}/${x.lease}`], async (release, holder) => {
        const a = sending(form); assert.equal(await waiting(a.end), true, "the sending waits for the settlement");
        const b = voiding(); assert.equal(await waiting(Promise.race([a.end, b.end]), 2), true, "the voiding waits for the bill");
        let waitMs: number | null = null;
        if (late) {
          while (!(await one<{ looked: boolean }>("SELECT coalesce(bool_and(waitstart < clock_timestamp()-interval '1.3 seconds'),true) AS looked FROM pg_locks WHERE NOT granted AND pid IN (SELECT pid FROM pg_stat_activity WHERE datname=current_database())")).looked) await new Promise(resolve => setTimeout(resolve, 50));
          await release();
        } else {
          // Follow holder <- sending <- voiding. Sample and commit in one round trip so a paused test runner can't delay the release between them.
          const released = await holder.query<{ wait_ms: number | null }>(`SELECT max(extract(epoch FROM clock_timestamp()-v.waitstart)*1000)::float8 AS wait_ms
            FROM pg_locks v JOIN pg_locks s ON s.pid=ANY(pg_blocking_pids(v.pid)) AND NOT s.granted
            WHERE NOT v.granted AND pg_backend_pid()=ANY(pg_blocking_pids(s.pid)); COMMIT`);
          waitMs = (Array.isArray(released) ? released[0] : released).rows[0].wait_ms;
        }
        const sent = await a.end, voided = await b.end;
        return { ...home, sent, voided, codes: [...a.codes, ...b.codes], waitMs };
      });
    };
    const earlyRound = async () => {
      for (let attempt = 1; attempt <= 5; attempt++) {
        const result = await round(false);
        if (result.waitMs !== null && result.waitMs < 800) return result;
        t.diagnostic(`Early round ${attempt}: voiding wait at release was ${result.waitMs ?? "unobserved"} ms`);
      }
      assert.fail("could not release the settlement lock before the voiding's first deadlock check");
    };
    // The early round closes the circle before the voiding checks. The late round lets it check before the circle exists.
    for (const late of [false, true]) {
      const { run, old, s, form, electric, settled, before, sent, voided, codes } = await (late ? round(true) : earlyRound());
      assert.ok(codes.includes(DEADLOCK), String(codes));
      if (voided.error) {
        // The person at the electricity gets the general message; the settlement is sent.
        ended.add("voiding"); assert.equal(dbCodeOf(voided.error), DEADLOCK); saved(sent.value!);
        assert.deepEqual(await electric(), before.electric, "a part of the voiding was written");
        assert.deepEqual(await stored(old), { status: "paid", paid: "0", settled: "100000", balance: "0" });
        assert.equal((await voidUtilityRun(staff, run, "synthetic")).reversed, 1, "pressed again");
        assert.deepEqual(await stored(old), { status: "paid", paid: "0", settled: "100000", balance: "0" }, "a settled bill stays; the credit is a bill of its own");
      } else {
        // The person at the settlement is told that it wasn't saved; the registration is void and its bill credited.
        ended.add("sending"); assert.deepEqual(sent.value, { ok: false, reason: "failed" }); assert.equal(voided.value!.reversed, 1);
        assert.deepEqual(await settled(), before.settled, "a part of the sending was written");
        const again = await finalizeSettlement(staff, form); assert.equal((again as { reason?: string }).reason, "bills", "pressed again: the bill isn't what it was");
        saved(await s.edit({ op: "remove_line", lineId: (await s.line(old)).lineId })); saved(await s.send());
      }
    }
    assert.deepEqual([...ended].sort(), ["sending", "voiding"], "each of the two was ended once");
  }));
});

/** The switch as the platform and the company set it, for one piece of a test; afterwards it is on again. */
const allowed = { enabled: true, allowed_org_ids: [ORG_ID] };
async function withSwitch<T>(platform: unknown, company: unknown, run: () => Promise<T>): Promise<T> {
  const set = async (row: unknown, own: unknown) => {
    await query("DELETE FROM platform_settings WHERE key=$1", [DEPOSIT_BILLS_FLAG]);
    if (row !== undefined) await query("INSERT INTO platform_settings(key,value) VALUES($1,$2::jsonb)", [DEPOSIT_BILLS_FLAG, JSON.stringify(row)]);
    await query("UPDATE organizations SET feature_flags=(feature_flags-$2::text)||$3::jsonb WHERE id=$1", [ORG_ID, DEPOSIT_BILLS_FLAG, JSON.stringify(own === undefined ? {} : { [DEPOSIT_BILLS_FLAG]: own })]);
  };
  await set(platform, company);
  try { return await run(); } finally { await set(allowed, true); }
}
/** The bills on the page, as the server gives them to staff. */
const shown = async (x: Home, deps = {}) => {
  const r = await depositSettlementView(staff, x.lease, deps); assert.ok(r.state === "ready", JSON.stringify(r));
  return (r.view.unpaidBills as { invoiceId: string; state: string }[]).map(b => [b.invoiceId, b.state]);
};
const lineCount = async (x: Home) => (await raw(x)).draft!.snapshot.lines.length;

test("switch closed: missing, half on, for another company or malformed, no bill is offered and a direct call is refused", async () => {
  const x = await home(), rent = await bill(x, [["rent", 300_000]]); await leave(x);
  const s = await settlement(x);
  assert.deepEqual(await shown(x), [[rent, "open"]], "open: the bill is offered");
  const before = await raw(x);
  const closed: [string, unknown, unknown][] = [["no row", undefined, true], ["no company flag", allowed, undefined], ["company off", allowed, false], ["company 'true' as text", allowed, "true"],
    ["platform off", { ...allowed, enabled: false }, true], ["platform 'true' as text", { ...allowed, enabled: "true" }, true], ["empty list", { ...allowed, allowed_org_ids: [] }, true],
    ["another company", { ...allowed, allowed_org_ids: [randomUUID()] }, true], ["list is text", { ...allowed, allowed_org_ids: ORG_ID }, true], ["not an object", "on", true], ["neither", undefined, undefined]];
  for (const [name, platform, company] of closed) await withSwitch(platform, company, async () => {
    assert.deepEqual(await shown(x), [], name);
    assert.deepEqual(await s.take(rent), { ok: false, reason: "disabled" }, name);
    const byPage = await r3moAction(staff, async () => ({ action: "addBill", form: { ...await s.target(), invoiceId: rent } }));
    assert.equal(byPage.ok, false, name); assert.equal((byPage as { reason?: string }).reason, "disabled", name);
  });
  assert.deepEqual(await raw(x), before, "nothing was written");
  assert.deepEqual(await shown(x), [[rent, "open"]]); saved(await s.take(rent));
});

test("switch unreadable: closed for the page, for adding and for sending, and the rest of the settlement can still be read", async () => {
  const x = await home(), rent = await bill(x, [["rent", 300_000]]), late = await bill(x, [["late_fee", 50_000]]); await leave(x);
  const s = await settlement(x); saved(await s.take(rent));
  // The read of the switch fails in the database itself, so its transaction is lost as it would be.
  const unreadable = { transaction: ((user, run, options) => svc(user, client => run(new Proxy(client, { get: (c, key) => key !== "query" ? Reflect.get(c, key)
    : (sql: string, values?: unknown[]) => sql === DAILY_OPS_FLAG_SQL ? c.query("SELECT 1/0") : c.query(sql, values) })), options)) as typeof svc };
  assert.deepEqual(await shown(x, unreadable), [[rent, "added"]], "only the one in the draft");
  const before = await raw(x);
  assert.equal((await addUnpaidBill(staff, { ...await s.target(), invoiceId: late }, unreadable)).ok, false);
  assert.equal((await finalizeSettlement(staff, { ...await s.target(), ...await s.figures() }, unreadable)).ok, false);
  assert.deepEqual(await raw(x), before, "nothing was written");
  assert.deepEqual(await stored(rent), { status: "open", paid: "0", settled: "0", balance: "300000" });
  // A settlement without a bill doesn't need the switch.
  saved(await s.edit({ op: "remove_line", lineId: (await s.line(rent)).lineId })); saved(await s.edit({ op: "save_line", category: "清潔費", amountMinor: "80000", note: "", ownerPart: "company" }));
  saved(await finalizeSettlement(staff, { ...await s.target(), ...await s.figures() }, unreadable));
});

test("switch closed with a bill in the draft: it can't be sent, the draft stays, and without the bill it is sent", async () => {
  const x = await home(), rent = await bill(x, [["rent", 300_000]]); await leave(x);
  const s = await settlement(x); saved(await s.take(rent)); saved(await s.edit({ op: "save_line", category: "清潔費", amountMinor: "80000", note: "", ownerPart: "company" }));
  const line = await s.line(rent);
  await withSwitch(undefined, true, async () => {
    assert.deepEqual(await shown(x), [[rent, "added"]]);
    const before = await raw(x);
    assert.deepEqual(await s.send(), { ok: false, reason: "bills", lines: [{ lineId: line.lineId, problem: "changed" }] });
    // A hand-made request with the ids in capitals means the same settlement.
    const t = await s.target(), capitals = { ...t, settlementId: t.settlementId.toUpperCase(), leaseId: t.leaseId.toUpperCase() }; assert.notEqual(capitals.settlementId, t.settlementId);
    assert.deepEqual(await finalizeSettlement(staff, { ...capitals, ...await s.figures() }), { ok: false, reason: "bills", lines: [{ lineId: line.lineId, problem: "changed" }] });
    assert.deepEqual(await raw(x), before);
    assert.deepEqual(await stored(rent), { status: "open", paid: "0", settled: "0", balance: "300000" });
    saved(await s.edit({ op: "remove_line", lineId: line.lineId })); assert.equal(await lineCount(x), 1);
    assert.deepEqual(await shown(x), [], "not offered again");
    saved(await s.send());
  });
  assert.deepEqual(await stored(rent), { status: "open", paid: "0", settled: "0", balance: "300000" }, "the tenant still owes the bill");
});

test("switch closed after a bill was settled: the settlement can be read and corrected, down and out, but never takes more", async () => {
  const x = await home(), rent = await bill(x, [["rent", 300_000]]); await leave(x);
  const s = await settlement(x); saved(await s.take(rent)); saved(await s.edit({ op: "save_line", lineId: (await s.line(rent)).lineId, category: "尚未繳清的租金", amountMinor: "200000", note: "" }));
  saved(await s.send()); assert.deepEqual(await stored(rent), { status: "open", paid: "0", settled: "200000", balance: "100000" });
  const change = async (amountMinor: string) => s.edit({ op: "save_line", lineId: (await s.line(rent)).lineId, category: "尚未繳清的租金", amountMinor, note: "" });
  await withSwitch({ ...allowed, enabled: false }, true, async () => {
    const read = await depositSettlementView(staff, x.lease); assert.ok(read.state === "ready"); assert.equal(read.view.position!.totalMinor, "200000");
    // Unchanged.
    saved(await s.edit({ op: "begin_correction" })); assert.deepEqual(await shown(x), [[rent, "added"]]); saved(await s.send());
    assert.equal((await stored(rent)).settled, "200000");
    // More for the same bill is refused at sending; the same draft goes out with less.
    saved(await s.edit({ op: "begin_correction" })); saved(await change("250000"));
    assert.deepEqual(await s.send(), { ok: false, reason: "bills", lines: [{ lineId: (await s.line(rent)).lineId, problem: "changed" }] });
    assert.equal((await stored(rent)).settled, "200000");
    saved(await change("120000")); saved(await s.send());
    assert.deepEqual(await stored(rent), { status: "open", paid: "0", settled: "120000", balance: "180000" });
    // Taken out by mistake: cancelling the correction brings it back, adding it doesn't.
    saved(await s.edit({ op: "begin_correction" })); saved(await s.edit({ op: "remove_line", lineId: (await s.line(rent)).lineId }));
    assert.deepEqual(await s.take(rent), { ok: false, reason: "disabled" }); saved(await s.edit({ op: "cancel_correction" }));
    assert.equal((await stored(rent)).settled, "120000");
    saved(await s.edit({ op: "begin_correction" })); saved(await s.edit({ op: "remove_line", lineId: (await s.line(rent)).lineId })); saved(await s.send());
    assert.deepEqual(await stored(rent), { status: "open", paid: "0", settled: "0", balance: "300000" });
  });
});

/** The electricity of a lease's next bill, and what issuing asks for. The planner of one lease and the one behind the page give the same answer, to the byte. */
async function nextBill(lease: string, month: string) {
  const { p, same } = await one<{ p: NextBill & { parts: { kind: string; state: string; amountMinor: string | null; reasonCode: string | null }[] }; same: boolean }>(`WITH
      t AS MATERIALIZED (SELECT (clock_timestamp() AT TIME ZONE timezone)::date AS d,set_config('request.jwt.claim.role','service_role',true) FROM organizations WHERE id=$1),
      a AS MATERIALIZED (SELECT app.j32_full_bill_plan($1,$2,$3::date,t.d) AS p FROM t), b AS MATERIALIZED (SELECT x.plan AS p FROM t,app.j32_full_bill_plans($1,ARRAY[$2::uuid],$3::date,t.d) x)
    SELECT a.p,a.p::text IS NOT DISTINCT FROM (SELECT p::text FROM b) AS same FROM a`, [ORG_ID, lease, `${month}-01`]);
  assert.ok(same, "both planners agree");
  return { digest: p.digest, electricity: p.parts.filter(part => part.kind === "electricity").map(part => [part.state, part.amountMinor, part.reasonCode]) };
}

test("MGT-157-AC9 with MGT-208-AC9: a bill with 平均分攤 electricity, settled in part from the deposit, counts for the next tenant and for 更正 like an unsettled one; taken out again, it is owed in full", async () => {
  // NT$100 for each day of last month. The former tenant has the first 20 days, 2,000, and the next one the rest.
  const days = Number(end.slice(-2)), rest = String((days - 20) * 10_000), on = (day: number) => `${last}-${day}`;
  const { month } = await one<{ month: string }>("SELECT to_char($1::date+1,'YYYY-MM') AS month", [end]);
  const issue = async (lease: string) => (await generateFullBills(staff, { month, rows: [{ leaseId: lease, digest: (await nextBill(lease, month)).digest }] })).outcomes[0].status;
  const electricity = async (lease: string) => (await query<{ invoice: string; amount: string }>(`SELECT il.invoice_id::text AS invoice,il.amount_minor::text AS amount FROM invoice_lines il JOIN invoices i ON i.id=il.invoice_id
    WHERE i.lease_id=$1 AND (il.allocation_line_id IS NOT NULL OR il.charge_type='utility' OR il.description LIKE '%電費%') ORDER BY il.id`, [lease])).rows;
  const billed = async () => {
    const x = await home(), { unit } = await one<{ unit: string }>("UPDATE units SET electricity_method='even',rate_per_kwh=5 WHERE id=(SELECT unit_id FROM leases WHERE id=$1) RETURNING id::text AS unit", [x.lease]);
    await query("INSERT INTO app.property_taipower_payers(org_id,property_id,payer,set_by) VALUES($1,$2,'company',$3)", [ORG_ID, x.property, USERS.admin]);
    // The lease was to end on the 20th and nobody recorded that the tenant left, so this month's bill still went to them: 20,000 rent and the 2,000.
    await query("UPDATE leases SET end_date=$2::date WHERE id=$1", [x.lease, on(20)]);
    const contact = await insert("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic next tenant',true)", [ORG_ID]);
    const next = await insert(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor,deposit_amount_minor)
      SELECT org_id,property_id,unit_id,target_unit_id,'active','imported',$2::date,'TWD',2000000,0 FROM leases WHERE id=$1`, [x.lease, on(21)]);
    await query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, next, contact]);
    const form = { unitId: unit, periodStart: `${last}-01`, periodEnd: end, rateMajor: 5, totalKwh: null, billTotalMajor: days * 100, overrideReason: "", readings: [], taipowerPayer: "company" as const };
    const { runId } = await prepareUtilityRun(staff, form); await confirmUtilityRun(staff, runId);
    // Spec-Change: MGT-169 item 9, today the first lease gets no such bill: this one is from before.
    const nextLease = "20261231235905_next_lease_and_short_months.sql";
    await db.query(readFileSync(`scripts/rollback/${nextLease}`, "utf8"));
    try { assert.equal(await issue(x.lease), "issued"); } finally { await db.query(readFileSync(`supabase/migrations/${nextLease}`, "utf8")); }
    const { id } = await one<{ id: string }>("SELECT id::text FROM invoices WHERE lease_id=$1", [x.lease]);
    assert.deepEqual(await stored(id), { status: "open", paid: "0", settled: "0", balance: "2200000" }); assert.deepEqual(await electricity(x.lease), [{ invoice: id, amount: "200000" }]);
    await leave(x, on(20));
    const correct = async () => { const { runId: run, review } = await reviewElectricity(staff, form, "correct"); await confirmElectricityReview(staff, run, review); };
    return { x, next, id, correct, s: await settlement(x) };
  };
  const plain = await billed(), taken = await billed(), { s } = taken;
  saved(await s.take(taken.id)); const line = await s.line(taken.id); assert.equal(line.amountMinor, "2200000");
  saved(await s.edit({ op: "save_line", lineId: line.lineId, category: line.category, amountMinor: "500000" })); saved(await s.send());
  assert.deepEqual(await stored(taken.id), { status: "open", paid: "0", settled: "500000", balance: "1700000" });
  /** Both homes give the same: the next tenant's share, 更正 refused as already billed, and no row for the electricity in 退租結算. */
  const alike = async (expected: unknown[], name: string) => {
    const unsettled = (await nextBill(plain.next, month)).electricity;
    assert.deepEqual((await nextBill(taken.next, month)).electricity, unsettled, name); assert.deepEqual(unsettled, [expected], name);
    for (const h of [plain, taken]) {
      await assert.rejects(h.correct(), (e: unknown) => e instanceof FlowError && e.key === "errors.utilityBilled", name);
      assert.deepEqual((await raw(h.x) as unknown as { postLeaseElectricity?: unknown[] }).postLeaseElectricity, [], name);
    }
  };
  const move = async (left: number, start: number) => { for (const h of [plain, taken]) { await leave(h.x, on(left)); await query("UPDATE leases SET start_date=$2::date WHERE id=$1", [h.next, on(start)]); } };
  await move(15, 21); await alike(["ready", rest, null], "the former tenant's day alone: the next one's days are what was registered");
  await move(15, 26); await alike(["pending_confirmation", null, "electricity_held_billed"], "fewer days for the next tenant");
  // What the former tenant is charged is the 2,000 on the bill. With the 5,000 from the deposit on top, this share would be held back.
  await move(15, 16); await alike(["ready", rest, "electricity_as_registered"], "more days for the next tenant");

  saved(await s.edit({ op: "begin_correction" })); saved(await s.edit({ op: "remove_line", lineId: (await s.line(taken.id)).lineId }));
  await alike(["ready", rest, "electricity_as_registered"], "a correction that isn't sent"); saved(await s.send());
  assert.deepEqual(await stored(taken.id), { status: "open", paid: "0", settled: "0", balance: "2200000" }, "owed in full again");
  await alike(["ready", rest, "electricity_as_registered"], "sent without the bill");
  for (const h of [plain, taken]) {
    assert.equal(await issue(h.next), "issued");
    assert.deepEqual(await electricity(h.x.lease), [{ invoice: h.id, amount: "200000" }], "once, on the same bill");
    assert.deepEqual((await electricity(h.next)).map(e => e.amount), [rest], "the two are the whole of the bill, and nothing twice");
  }
});

test("nobody else can write the settled part, and a settled bill can't be voided", async () => {
  const x = await home(), rent = await bill(x, [["rent", 300_000]]); await leave(x);
  const s = await settlement(x); saved(await s.take(rent)); saved(await s.send());
  await assert.rejects(tx(staff.userId, c => c.query("UPDATE invoices SET deposit_settled_minor=0 WHERE id=$1", [rent]), { orgId: ORG_ID, environment: "live" }));
  assert.equal((await stopLeaseEndBill(staff, { leaseId: x.lease, month: last, kind: "void", reason: "synthetic", invoiceIds: [rent], requestId: randomUUID() })).ok, false);
});

test("the undo refuses while a bill is settled from a deposit", async () => {
  await assert.rejects(db.query(readFileSync(`scripts/rollback/${NAME}`, "utf8")), /bills are settled from a deposit .* would make those bills owed again/); await db.query("ROLLBACK");
  assert.ok((await one<{ n: number }>("SELECT count(*)::int AS n FROM invoices WHERE deposit_settled_minor>0")).n > 0);
});
