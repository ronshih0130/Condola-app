import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { readReceipts, receiptAction } from "./b011-receipts";
import { brandPayConfirm } from "./b057-pay-confirm";
import { buildStoredConsent } from "./consent";
import { confirmPayment, reversePayment } from "./domain";
import { FlowError } from "./errors";
import { confirmedHref, confirmedPayment } from "./mgt195-after-confirm";
import { scheduleHarness, ORG_ID, USERS } from "./r34-handover-schedule-fixtures";
import type { Session } from "./types";

// MGT-195-AC1…AC3 on the disposable database: the panel shows the plan the payment writes, and a changed plan saves nothing.
let h: Awaited<ReturnType<typeof scheduleHarness>>;
test.before(async () => {
  h = await scheduleHarness();
  await h.db.query(`INSERT INTO platform_settings(key,value) VALUES('deposit_settlement',jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`, [ORG_ID]);
  await h.db.query(`UPDATE organizations SET feature_flags=feature_flags||'{"deposit_settlement":true}'::jsonb WHERE id=$1`, [ORG_ID]);
});
test.after(async () => { await h?.cleanup(); });
const staff = (role: "admin" | "manager" | "accountant" = "admin"): Session => ({ userId: USERS[role], sessionId: h.sessions[role], email: "", name: "Synthetic", kind: "staff", role,
  orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null, consent: buildStoredConsent("signup") });

type Charge = [type: string, amount: number];
async function lease() {
  const property = (await h.db.query("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'MGT195 synthetic','TW','TWD','Asia/Taipei') RETURNING id", [ORG_ID])).rows[0].id as string;
  await h.db.query("INSERT INTO app.b135_property_custodian_versions(org_id,property_id,custodian,recorded_by,request_id) VALUES($1,$2,'company',$3,$4)", [ORG_ID, property, USERS.admin, randomUUID()]);
  const unit = (await h.db.query("INSERT INTO units(org_id,property_id,label,rental_mode) VALUES($1,$2,'A','whole_unit') RETURNING id", [ORG_ID, property])).rows[0].id as string;
  const id = (await h.db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor,deposit_amount_minor)
    VALUES($1,$2,$3,$3,'active','imported','2031-01-01','TWD',1200000,2400000) RETURNING id`, [ORG_ID, property, unit])).rows[0].id as string;
  const payer = (await h.db.query("SELECT id FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant LIMIT 1", [ORG_ID, USERS.tenant])).rows[0].id as string;
  await h.db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')", [ORG_ID, id, payer]);
  const bill = async (month: string, due: string, charges: Charge[], source = "recurring") => {
    const invoice = (await h.db.query(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,issue_date,due_date,period_start,period_end,status,source,created_by)
      VALUES($1,$2,$3,$4,'TWD','2030-12-22',$5,($6||'-01')::date,(($6||'-01')::date+interval '1 month - 1 day')::date,'open',$7,$8) RETURNING id`,
      [ORG_ID, property, id, randomUUID(), due, month, source, USERS.admin])).rows[0].id as string;
    for (const [index, [type, amount]] of charges.entries()) await h.db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor)
      VALUES($1,$2,$3,$4::text::charge_type,$4::text,1,$5::bigint,$5::bigint)`, [ORG_ID, invoice, index + 1, type, amount]);
    return invoice;
  };
  const report = async (amount: number) => (await h.db.query(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by,payer_account_last5)
    VALUES($1,$2,$3,$4,'TWD',$5,'2030-12-22','bank_transfer','submitted','tenant_portal',$6,'12345') RETURNING id`, [ORG_ID, property, id, payer, amount, USERS.tenant])).rows[0].id as string;
  return { id, bill, report };
}
const moveIn: Charge[] = [["rent", 1200000], ["deposit", 2400000]];
async function panel(payment: string, s = staff()) {
  const read = await brandPayConfirm(s, payment);
  if (read.state !== "ready") assert.fail(read.state);
  return read.plan;
}
const stored = async (payment: string) => (await h.db.query(`SELECT p.status::text, (SELECT count(*)::int FROM payment_allocations a WHERE a.payment_id=p.id) AS bills,
  (SELECT count(*)::int FROM ledger_transactions t WHERE t.source_table='payments' AND t.source_id=p.id) AS ledger FROM payments p WHERE p.id=$1`, [payment])).rows[0];
const confirm = (payment: string, plan: string | undefined, s = staff()) => confirmPayment(s, payment, { source: "staff_ui", confirmPanel: true, confirmPlan: plan });
const changed = (error: unknown) => error instanceof FlowError && error.key === "errors.paymentPlanChanged";
const record = (leaseId: string, amountMinor: string) => receiptAction(staff(), async () => ({ action: "record", form: { requestId: randomUUID(), leaseId, receivedOn: "2030-12-22", amountMinor, method: "bank_transfer" } }));

test("MGT-195-AC1: the panel shows the bills and amounts that confirming writes, oldest due date first", async () => {
  const f = await lease();
  const january = await f.bill("2031-01", "2030-12-29", moveIn, "move_in");
  const older = await f.bill("2030-12", "2030-12-05", [["utility", 300000]]);
  const february = await f.bill("2031-02", "2031-02-05", [["rent", 1200000]]);
  const payment = await f.report(3600000);
  for (const role of ["admin", "manager", "accountant"] as const) assert.deepEqual((await panel(payment, staff(role)))?.bills.map(bill => bill.month), ["2030-12", "2031-01"], role);
  const plan = (await panel(payment))!;
  assert.deepEqual(plan.bills.map(bill => [bill.invoiceId, bill.amountMinor]), [[older, "300000"], [january, "3300000"]]);
  assert.deepEqual(plan.bills[1].items.map(item => [item.chargeType, item.amountMinor]), [["rent", 1200000], ["deposit", 2400000]]);
  assert.equal(plan.dueMinor, "3900000");
  await confirm(payment, plan.version);
  const written = (await h.db.query("SELECT invoice_id AS id,amount_minor::text AS amount FROM payment_allocations WHERE payment_id=$1", [payment])).rows;
  assert.deepEqual(new Map(written.map(row => [row.id, row.amount])), new Map(plan.bills.map(bill => [bill.invoiceId, bill.amountMinor])));
  assert.equal((await h.db.query("SELECT status::text FROM invoices WHERE id=$1", [february])).rows[0].status, "open");
  assert.equal(await panel(payment), undefined, "a confirmed payment has nothing left to plan");
});

test("MGT-195-AC1: if someone confirms another payment first, nothing is saved and the panel shows the new plan", async () => {
  const f = await lease();
  await f.bill("2030-12", "2030-12-05", [["rent", 1200000]]);
  await f.bill("2031-01", "2031-01-05", [["rent", 1200000]]);
  const mine = await f.report(1200000), other = await f.report(1200000);
  const shown = (await panel(mine))!;
  await confirm(other, (await panel(other))!.version, staff("manager"));
  await assert.rejects(confirm(mine, shown.version), changed);
  assert.deepEqual(await stored(mine), { status: "submitted", bills: 0, ledger: 0 });
  const now = (await panel(mine))!;
  assert.deepEqual([shown.bills[0].month, now.bills[0].month], ["2030-12", "2031-01"]);
  await confirm(mine, now.version);
  assert.deepEqual(await stored(mine), { status: "confirmed", bills: 1, ledger: 1 });
  const third = await f.report(1200000);
  assert.equal(await panel(third), undefined, "no bill is left to take it");
  await assert.rejects(confirm(third, now.version), changed);
  await assert.rejects(confirm(third, undefined), (error: unknown) => error instanceof FlowError && error.key === "errors.amountTooHigh");
});

test("MGT-195-AC1: two people who press at the same moment: one payment is saved, the other sees its new plan first", async () => {
  const f = await lease();
  await f.bill("2030-12", "2030-12-05", [["rent", 1200000]]);
  await f.bill("2031-01", "2031-01-05", [["rent", 1200000]]);
  const payments = [await f.report(1200000), await f.report(1200000)];
  const versions = await Promise.all(payments.map(async payment => (await panel(payment))!.version));
  const results = await Promise.allSettled([confirm(payments[0], versions[0]), confirm(payments[1], versions[1], staff("manager"))]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  const lost = results.findIndex(result => result.status === "rejected");
  assert.ok(changed((results[lost] as PromiseRejectedResult).reason));
  assert.deepEqual(await stored(payments[lost]), { status: "submitted", bills: 0, ledger: 0 });
  assert.equal((await panel(payments[lost]))!.bills[0].month, "2031-01");
});

test("MGT-195-AC1: a bill whose lines changed is a changed plan, and an older page without the plan still confirms", async () => {
  const f = await lease();
  const bill = await f.bill("2031-01", "2031-01-05", [["rent", 1200000], ["add_on", 100000]]);
  const payment = await f.report(1300000), shown = (await panel(payment))!;
  await h.db.query("UPDATE invoice_lines SET charge_type='maintenance' WHERE invoice_id=$1 AND line_no=2", [bill]);
  await assert.rejects(confirm(payment, shown.version), changed);
  assert.equal((await stored(payment)).status, "submitted");
  await confirm(payment, undefined);
  assert.equal((await stored(payment)).status, "confirmed");
});

test("MGT-195-AC2/AC3: the line names what was confirmed, and the deposit until it is recorded in full", async () => {
  const f = await lease();
  await f.bill("2031-01", "2030-12-29", moveIn, "move_in");
  const part = await f.report(1200000), rest = await f.report(2400000);
  await confirm(part, (await panel(part))!.version);
  assert.deepEqual({ ...await confirmedPayment(staff(), part), tenant: "" }, { leaseId: f.id, tenant: "", amountMinor: "1200000", currency: "TWD", month: "2031-01", deposit: null },
    "the bill isn't paid in full yet");
  assert.equal((await readReceipts(staff(), async () => f.id)).paidDepositBill, undefined);
  await confirm(rest, (await panel(rest))!.version);
  assert.deepEqual((await confirmedPayment(staff(), rest))?.deposit, { amountMinor: "2400000", recordedMinor: "0", canRecord: true });
  assert.equal(await confirmedPayment(staff("manager"), rest), null, "only for the person who confirmed it");
  assert.deepEqual((await readReceipts(staff("manager"), async () => f.id)).paidDepositBill, { month: "2031-01", amountMinor: "2400000" });
  assert.equal((await record(f.id, "1000000")).status, "saved");
  assert.equal((await confirmedPayment(staff(), rest))?.deposit?.recordedMinor, "1000000");
  assert.equal((await record(f.id, "1400000")).status, "saved");
  assert.equal((await confirmedPayment(staff(), rest))?.deposit, null);
  assert.equal((await readReceipts(staff(), async () => f.id)).paidDepositBill, undefined);
});

test("MGT-195-AC3: a payment that is taken back has no line, and its bill is no longer named on the 押金 tab", async () => {
  const f = await lease();
  await f.bill("2031-01", "2030-12-29", moveIn, "move_in");
  const payment = await f.report(3600000);
  await confirm(payment, (await panel(payment))!.version);
  assert.ok((await confirmedPayment(staff(), payment))?.deposit);
  await reversePayment(staff(), payment, "Synthetic correction");
  assert.equal(await confirmedPayment(staff(), payment), null);
  assert.equal((await readReceipts(staff(), async () => f.id)).paidDepositBill, undefined);
});

test("MGT-195-AC2: with the real lists, 待你處理 is kept while another payment of the month waits, then 全部", async () => {
  const f = await lease();
  await f.bill("2033-03", "2033-03-05", [["rent", 1200000]]);
  const one = await f.report(600000), two = await f.report(600000), from = "/m/payments?month=2033-03&tab=yours";
  await confirm(one, (await panel(one))!.version);
  assert.equal(await confirmedHref(staff(), from, one, false), `${from}&confirmed=${one}`);
  await confirm(two, (await panel(two))!.version);
  // Neither a waiting payment that fits no open bill, nor one of another month, is a reason to stay on this month's list.
  await f.report(500000);
  const other = await lease();
  await other.bill("2033-05", "2033-05-05", [["rent", 1200000]]);
  await other.report(1200000);
  assert.equal(await confirmedHref(staff(), from, two, false), `/m/payments?month=2033-03&tab=all&confirmed=${two}`);
});
