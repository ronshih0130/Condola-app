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
import { monthCloseReadiness, reconciles, unexplained } from "./b3-month-close";
import { moneyMonthBills } from "./b3-money-month";
import { recordMoneyChoices } from "./b074-record-money";
import { invoiceRecordHistory } from "./b076-record-history";
import { query, svc, tx } from "./db";
import { addUnpaidBill, finalizeSettlement } from "./deposit-settlement";
import { recordPayment } from "./domain";
import { enableFullBillForTest } from "./fixtures/j32-full-bill";
import { ORG_ID, USERS } from "./ids";
import { recordDepositTopup } from "./mf3-deposit-topup";
import { openTopups } from "./open-topups";
import { calculateStatement } from "./statement-calculation";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { readEndedBills } from "./today-ended-bills";
import type { Session } from "./types";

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
  for (const key of ["billing_previews", "monthly_rent_posting", "deposit_settlement", "lease_end_invoices", "record_history"]) {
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
type Charge = [type: "rent" | "utility" | "deposit" | "add_on", minor: number];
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
  assert.equal(line.category, "逾期未繳的租金"); assert.equal(line.amountMinor, "2000000");
  assert.equal((await s.row(rent))!.state, "added");
  assert.equal((await s.take(rent)).ok, false, "the same bill twice in one version");
  assert.deepEqual(await stored(rent), { status: "open", paid: "0", settled: "0", balance: "2000000" }, "a draft changes no bill");
  assert.equal((await monthRow(x)).row?.status, "overdue");
  saved(await s.send());
  assert.deepEqual(await stored(rent), { status: "paid", paid: "0", settled: "2000000", balance: "0" });
  assert.equal((await s.row(rent))!.state, "settled");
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
  assert.equal(close.confirmed, before.close.confirmed); assert.equal(unexplained(close), BigInt(0)); assert.ok(!close.issues.length || !reconciles(before.close));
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
  saved(await s.edit({ op: "save_line", category: "修繕", amountMinor: "5000" })); saved(await s.send());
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
  const s = await settlement(x); saved(await s.edit({ op: "save_line", category: "逾期未繳的租金", amountMinor: "300000" })); saved(await s.send());
  assert.equal((await stored(rent)).balance, "300000"); assert.equal((await s.row(rent))!.state, "sent_locked");
  saved(await s.edit({ op: "begin_correction" })); const typed = (await raw(x)).draft!.snapshot.lines[0];
  saved(await s.edit({ op: "remove_line", lineId: typed.lineId })); saved(await s.take(rent)); saved(await s.send());
  assert.deepEqual(await stored(rent), { status: "paid", paid: "0", settled: "300000", balance: "0" });
});

/** Two real sessions in a fixed order: the first holds its work open until the second is seen waiting for a lock. */
async function waiting(work: Promise<unknown>) {
  let done = false; void work.then(() => { done = true; }, () => { done = true; });
  for (;;) {
    if (done) return false;
    if ((await db.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND pid<>pg_backend_pid()")).rowCount) return true;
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

test("nobody else can write the settled part, and a settled bill can't be voided", async () => {
  const x = await home(), rent = await bill(x, [["rent", 300_000]]); await leave(x);
  const s = await settlement(x); saved(await s.take(rent)); saved(await s.send());
  await assert.rejects(tx(staff.userId, c => c.query("UPDATE invoices SET deposit_settled_minor=0 WHERE id=$1", [rent]), { orgId: ORG_ID, environment: "live" }));
  assert.equal((await stopLeaseEndBill(staff, { leaseId: x.lease, month: last, kind: "void", reason: "synthetic", invoiceIds: [rent], requestId: randomUUID() })).ok, false);
});

test("the undo refuses while a bill is settled from a deposit", async () => {
  await assert.rejects(db.query(readFileSync(`scripts/rollback/${NAME}`, "utf8")), /deposit/); await db.query("ROLLBACK");
  assert.ok((await one<{ n: number }>("SELECT count(*)::int AS n FROM invoices WHERE deposit_settled_minor>0")).n > 0);
});
