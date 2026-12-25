import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { decisionSession, selectOwnerAccount, setOwnerPaymentFlags, syntheticOwner } from "./b062-owner-payments.test.fixture";
import { decideOwnerPayment, ownerPendingPayments } from "./b062-owner-payments";
import { changeTenantReport } from "./b117-report-change";
import { bankMatchRows } from "./bank-match-rows";
import { decideBankMatch, importBankFile } from "./bank-matching";
import { asService } from "./b109b-run-split";
import { approveMatch, confirmPayment, importBankCsv, recordPayment, rejectPayment, reversePayment } from "./domain";
import { FlowError } from "./errors";
import { asApiRole } from "./esign/line-source-guard.test";
import { ORG2_ID, ORG_ID, USERS } from "./ids";
import { runLocalRentReminders } from "./local-rent-reminders";
import { recordedPaymentsOn, recordedValue, waitingReportsOn } from "./one-transfer";
import { brandPayConfirm } from "./b057-pay-confirm";
import { recordingQuestion, sameAsRecorded } from "./recording-question";
import { sameReportsOf } from "./same-payment-reader";
import { ownerRecordSamePayment, recordSamePayment } from "./same-payment";
import { ALLOCATION_BILLS_SQL, type AllocationInvoice } from "./payment-allocation";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

// MGT-226 on the disposable database: a report asks whether its payment is already recorded, whichever way it is recorded or confirmed.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
let admin: Session, manager: Session, tenant: Session, owner: Awaited<ReturnType<typeof syntheticOwner>>;
let payer: string, roommate: string;
const flag = async (key: string, on: boolean) => {
  await db.query("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',$2::boolean,'allowed_org_ids',jsonb_build_array($3::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, on, ORG_ID]);
  await db.query("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1", [ORG_ID, key, on]);
};
test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  await setOwnerPaymentFlags(db, true);
  for (const key of ["brand_v2", "brand_v3", "rent_reminders_v2"]) await flag(key, true);
  admin = await decisionSession(db, USERS.admin, "staff", "admin");
  manager = await decisionSession(db, USERS.manager, "staff", "manager");
  tenant = await decisionSession(db, USERS.tenant, "tenant");
  owner = await syntheticOwner(db);
  const contact = async (user: string) => (await db.query("SELECT id::text FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant AND archived_at IS NULL LIMIT 1", [ORG_ID, user])).rows[0].id as string;
  payer = await contact(USERS.tenant); roommate = await contact(USERS.tenant2);
});
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

const day = (offset: number) => new Date(Date.now() + 8 * 3600_000 + offset * 86400_000).toISOString().slice(0, 10);
async function lease() {
  const property = (await db.query("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,'MGT-226 synthetic','TW','TWD','Asia/Taipei') RETURNING id::text", [ORG_ID])).rows[0].id as string;
  await db.query("INSERT INTO property_owners(org_id,property_id,owner_contact_id,ownership_bp,is_primary,effective_from) VALUES($1,$2,$3,10000,true,current_date-365)", [ORG_ID, property, owner.contact]);
  const unit = (await db.query("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'A') RETURNING id::text", [ORG_ID, property])).rows[0].id;
  const id = (await db.query(`INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor)
    VALUES($1,$2,$3,$3,'active','imported',current_date-90,current_date+300,'TWD',0) RETURNING id::text`, [ORG_ID, property, unit])).rows[0].id as string;
  await db.query("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary'),($1,$2,$4,'co_tenant')", [ORG_ID, id, payer, roommate]);
  /** Issued `offset` days from today, with that day as its month's start. */
  const bill = async (offset: number, amount = 1200000) => {
    const invoice = (await db.query(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,issue_date,due_date,period_start,status,created_at)
      VALUES($1,$2,$3,$4,'TWD',current_date+$5::int,current_date+$5::int+4,current_date+$5::int,'open',now()+$5::int*interval '1 day') RETURNING id::text`, [ORG_ID, property, id, randomUUID(), offset])).rows[0].id as string;
    await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic',$3::bigint,$3::bigint)", [ORG_ID, invoice, amount]);
    return invoice;
  };
  /** Sent and dated `offset` days from today. */
  const report = async (offset = -20, amount = 1200000, who = payer, paid = offset) => (await db.query(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by,payer_account_last5,submitted_at)
    VALUES($1,$2,$3,$4,'TWD',$5,$6::date,'bank_transfer','submitted','tenant_portal',$7,'12345',now()+$8::int*interval '1 day') RETURNING id::text`,
    [ORG_ID, property, id, who, amount, day(paid), who === payer ? USERS.tenant : USERS.tenant2, offset])).rows[0].id as string;
  const record = (amountMajor: number, input: { reportsShown?: unknown; recordedShown?: unknown; requestId?: string; paidOn?: string } = {}) =>
    recordPayment(manager, { leaseId: id, amountMajor, paidOn: day(0), last5: "12345", reference: "", requestId: randomUUID(), ...input });
  return { property, id, bill, report, record };
}
const stored = async (payment: string) => (await db.query(`SELECT p.status::text, (SELECT count(*)::int FROM payment_allocations a WHERE a.payment_id=p.id) AS bills,
  (SELECT count(*)::int FROM ledger_transactions t WHERE t.source_table='payments' AND t.source_id=p.id) AS ledger, p.bank_transaction_id IS NOT NULL AS bank FROM payments p WHERE p.id=$1`, [payment])).rows[0];
const waiting = { status: "submitted", bills: 0, ledger: 0, bank: false };
const open = async (invoice: string) => Number((await db.query("SELECT balance_minor FROM invoices WHERE id=$1", [invoice])).rows[0].balance_minor);
async function asked(payment: string) {
  const row = (await db.query("SELECT id::text,lease_id::text AS lease,amount_minor::text FROM payments WHERE id=$1", [payment])).rows[0];
  const bills = (await db.query<AllocationInvoice>(`SELECT id::text,balance_minor::text,period_start::text FROM invoices WHERE org_id=$1 AND lease_id=$2 AND ${ALLOCATION_BILLS_SQL}`, [ORG_ID, row.lease])).rows;
  return recordedPaymentsOn(db, ORG_ID, row, bills);
}
const key = (expected: string) => (error: unknown) => error instanceof FlowError && error.key === expected;
const maybeRecorded = key("errors.paymentMaybeRecorded"), reportWaiting = key("errors.paymentReportWaiting");
const shownOf = async (payment: string) => recordedValue(payment, await asked(payment));

/** Every way a waiting report is confirmed. `true`: refused because it may already be recorded. */
const refused = async (run: Promise<unknown>) => run.then(() => false, error => { if (maybeRecorded(error)) return true; throw error; });
type Way = { name: string; prepare?: (f: Awaited<ReturnType<typeof lease>>, payment: string, amount: number) => Promise<string | void>;
  confirm: (payment: string, shown: string | undefined, prepared: string | void) => Promise<boolean> };
const ways: Way[] = [
  { name: "staff", confirm: (id, recordedShown) => refused(confirmPayment(manager, id, { source: "staff_ui", recordedShown })) },
  { name: "staff for the owner", prepare: async f => { await selectOwnerAccount(db, ORG_ID, f.property, f.id, owner.contact); },
    confirm: (id, recordedShown) => refused(confirmPayment(manager, id, { confirmPanel: true, proxyOwnerConfirmed: true, proxyOwnerContactId: owner.contact, source: "staff_ui", recordedShown })) },
  { name: "the owner", prepare: async f => { await selectOwnerAccount(db, ORG_ID, f.property, f.id, owner.contact); },
    confirm: async (id, recordedShown) => {
      const pending = await ownerPendingPayments(owner.session, id);
      assert.ok(pending.state === "ready" && pending.rows[0]?.preview);
      const result = await decideOwnerPayment(owner.session, "confirm", { paymentId: id, version: pending.rows[0].preview.version, ...(recordedShown ? { recordedShown } : {}) });
      if (!result.ok) assert.equal(result.reason, "recorded");
      return !result.ok;
    } },
  { name: "a bank line", prepare: async (f, _, amount) => {
      await flag("bank_matching", true);
      const account = (await db.query("INSERT INTO bank_accounts(org_id,property_id,nickname,bank_name,currency) VALUES($1,$2,'MGT-226','Synthetic','TWD') RETURNING id::text", [ORG_ID, f.property])).rows[0].id;
      const file = await importBankFile(admin, account, new TextEncoder().encode(`date,amount,last5,memo\n${day(0)},${amount}.00,12345,${randomUUID()}`), "utf-8");
      return (await db.query("SELECT id::text FROM bank_transactions WHERE import_id=$1", [file!.importId])).rows[0].id;
    },
    confirm: (id, recordedShown, line) => refused(decideBankMatch(admin, { bankId: line!, paymentId: id, decision: "match", reason: "confirmed_amount", recordedShown })) },
  { name: "an older bank suggestion", prepare: async (_, payment, amount) => {
      await flag("bank_matching", false);
      const file = await importBankCsv(admin, `date,amount,last5,memo\n${day(0)},${amount}.00,12345,${randomUUID()}`);
      return (await db.query("SELECT s.id::text FROM bank_match_suggestions s JOIN bank_transactions b ON b.id=s.bank_transaction_id WHERE b.import_id=$1 AND s.payment_id=$2", [file.importId, payment])).rows[0].id;
    },
    confirm: (id, recordedShown, suggestion) => refused(approveMatch(admin, suggestion!, { recordedShown })) },
];

test("MGT-226-AC3, AC7: every way of confirming asks about a payment recorded by hand, and the next month stays open", async t => {
  // 12,000 as reported, and 11,985 as it arrived after a bank fee.
  for (const recorded of [12000, 11985]) for (const way of ways) await t.test(`${way.name}, recorded as ${recorded}`, async () => {
    const f = await lease(), may = await f.bill(-30), report = await f.report();
    await f.record(recorded, { reportsShown: [report] });
    assert.equal(await open(may), 1200000 - recorded * 100);
    const june = await f.bill(-1), prepared = await way.prepare?.(f, report, 12000);
    for (const shown of [undefined, "none", recordedValue(report, [{ id: randomUUID() }])]) assert.equal(await way.confirm(report, shown, prepared), true);
    assert.deepEqual([await stored(report), await open(june)], [waiting, 1200000], "nothing is saved");
    // Somebody looked at it and said that it is another payment.
    assert.equal(await way.confirm(report, await shownOf(report), prepared), false);
    assert.equal((await stored(report)).status, "confirmed");
    assert.equal(await open(may) + await open(june), 1200000 - recorded * 100);
  });
});

test("MGT-226-AC3: what is asked about, and what isn't", async t => {
  await t.test("nothing recorded: a late confirmation asks nothing", async () => {
    const f = await lease(); await f.bill(-30); const report = await f.report(); await f.bill(-1);
    assert.deepEqual(await asked(report), []);
    await confirmPayment(manager, report);
    assert.equal((await stored(report)).status, "confirmed");
  });
  await t.test("the same amount recorded before the report was sent: 7 days apart asks, 8 days doesn't", async () => {
    for (const [days, count] of [[7, 1], [8, 0]]) {
      const f = await lease(); await f.bill(-30); await f.bill(-29);
      const { paymentId } = await f.record(12000, { paidOn: day(-20) });
      await db.query("UPDATE payments SET confirmed_at=now()-interval '20 days' WHERE id=$1", [paymentId]);
      const report = await f.report(-1, 1200000, payer, -20 + days);
      assert.equal((await asked(report)).length, count, `${days} days`);
    }
  });
  await t.test("another amount asks if a bill issued after the report would be paid, or money would be left over", async () => {
    const f = await lease(); await f.bill(-30); const report = await f.report(-20, 600000);
    await f.record(3000, { reportsShown: [report] });
    assert.deepEqual(await asked(report), [], "a real second part of the same month");
    await f.record(6000, { reportsShown: [report] });
    assert.deepEqual((await asked(report)).map(p => p.amountMinor).sort(), ["300000", "600000"], "3,000 of the bill are open");
    await f.bill(-1);
    assert.deepEqual((await asked(report)).map(p => p.amountMinor).sort(), ["300000", "600000"], "recorded as several payments");
  });
  await t.test("another confirmed report asks if it is the same tenant's; roommates often pay equal halves", async () => {
    const f = await lease(); await f.bill(-30, 2400000);
    const mine = await f.report(-3), theirs = await f.report(-3, 1200000, roommate), again = await f.report(-2);
    await confirmPayment(manager, theirs);
    assert.deepEqual(await asked(mine), []);
    await confirmPayment(manager, mine);
    assert.deepEqual((await asked(again)).map(p => p.id), [mine]);
    for (const [days, count] of [[7, 1], [8, 0]]) assert.equal((await asked(await f.report(-1, 1200000, payer, -3 + days))).length, count, `the typed dates decide, not that the first one was confirmed late: ${days} days`);
  });
  await t.test("a payment that was taken back doesn't count", async () => {
    const f = await lease(); await f.bill(-30); await f.bill(-29); const report = await f.report();
    const { paymentId } = await f.record(12000, { reportsShown: [report] });
    assert.equal((await asked(report)).length, 1);
    await reversePayment(admin, paymentId, "Synthetic");
    assert.deepEqual(await asked(report), []);
  });
  await t.test("a report changed after the hand entry still counts from its first version", async () => {
    await flag("tenant_payment_history", true); await flag("tenant_report_edit", true);
    const f = await lease(); await f.bill(-30); await f.bill(-29); const report = await f.report(-20);
    await f.record(12000, { reportsShown: [report] });
    await db.query("UPDATE payments SET confirmed_at=now()-interval '10 days' WHERE lease_id=$1 AND source='manager_entry'", [f.id]);
    const changed = await changeTenantReport({ ...tenant, leaseId: f.id }, { kind: "edit", paymentId: report, requestId: randomUUID(), amountMajor: 12000, paidOn: day(-15), last5: "54321", reference: "" } as never);
    assert.equal(changed.state, "changed", JSON.stringify(changed));
    const [now] = await waitingReportsOn(db, ORG_ID, [f.id]);
    assert.notEqual(now.id, report);
    assert.equal((await asked(now.id)).length, 1);
  });
  await t.test("two real transfers of the same amount both count", async () => {
    const f = await lease(), may = await f.bill(-30), june = await f.bill(-1), report = await f.report(-2);
    await f.record(12000, { reportsShown: [report] });
    await confirmPayment(manager, report, { recordedShown: await shownOf(report) });
    assert.deepEqual([await open(may), await open(june)], [0, 0]);
  });
});

test("MGT-226-AC1, AC2: recording by hand is refused only while a report waits that the form didn't show", async () => {
  const f = await lease(); await f.bill(-30, 3600000);
  await f.record(1000);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM payments WHERE lease_id=$1", [f.id])).rows[0].n, 1, "no report waits: a page without the field records as before");
  const first = await f.report(-2);
  for (const reportsShown of [undefined, [], "", [randomUUID()], { 0: first }]) await assert.rejects(f.record(12000, { reportsShown }), reportWaiting);
  const requestId = randomUUID(), saved = await f.record(12000, { reportsShown: [first], requestId });
  const second = await f.report(-1);
  await assert.rejects(f.record(5000, { reportsShown: [first] }), reportWaiting, "one more arrived while the form was open");
  assert.deepEqual(await f.record(12000, { reportsShown: [first], requestId }), saved, "a retry of the save that succeeded is answered with it");
  assert.equal((await db.query("SELECT count(*)::int AS n FROM payments WHERE lease_id=$1 AND source='manager_entry'", [f.id])).rows[0].n, 2);
  await f.record(5000, { reportsShown: `${second},${first.toUpperCase()}` });
});

/** Waits until another connection of this database waits for a lock. */
async function untilBlocked() {
  for (let i = 0; i < 200; i++) {
    if ((await db.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND wait_event_type='Lock'")).rowCount) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail("nobody waits");
}

test("MGT-226-AC2: a report that is being sent while staff record is seen, also without 3.0", async () => {
  for (const v3 of [true, false]) {
    await flag("brand_v3", v3);
    try {
      const f = await lease(); await f.bill(-30);
      const other = new Client({ connectionString: process.env.DATABASE_URL });
      await other.connect();
      try {
        // The tenant's report holds the lease's lock and isn't saved yet.
        await other.query("BEGIN");
        await other.query("SELECT pg_advisory_xact_lock(hashtextextended('b087:' || $1::uuid::text || ':' || $2::uuid::text, 0))", [ORG_ID, f.id]);
        const recording = f.record(12000).then(() => null, (error: unknown) => error);
        const reporting = recordPayment({ ...tenant, leaseId: f.id }, { leaseId: f.id, amountMajor: 5000, paidOn: day(0), last5: "12345", reference: "" }).then(() => null, (error: unknown) => error);
        await untilBlocked();
        await other.query(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by,payer_account_last5)
          VALUES($1,$2,$3,$4,'TWD',500000,current_date,'bank_transfer','submitted','tenant_portal',$5,'12345')`, [ORG_ID, f.property, f.id, payer, USERS.tenant]);
        await other.query("COMMIT");
        assert.ok(reportWaiting(await recording), `3.0 ${v3}`);
        assert.equal(await reporting, null);
      } finally { await other.end(); }
    } finally { await flag("brand_v3", true); }
  }
});

test("MGT-226: recording, confirming, reporting and the reminder run at the same moment: nothing hangs and each transfer counts once", async () => {
  let recordedFirst = 0, confirmedFirst = 0;
  for (let round = 0; round < 12; round++) {
    const f = await lease(), may = await f.bill(-30), june = await f.bill(-1), report = await f.report();
    const run = {
      record: () => f.record(12000, { reportsShown: [report] }),
      confirm: () => confirmPayment(manager, report),
      report: () => recordPayment({ ...tenant, leaseId: f.id }, { leaseId: f.id, amountMajor: 100, paidOn: day(0), last5: "12345", reference: "" }),
      remind: () => runLocalRentReminders(new Date(), () => {}),
    };
    const order = (["record", "confirm", "report", "remind"] as const).map((name, i, all) => all[(i + round) % all.length]);
    const done = Object.fromEntries(await Promise.all(order.map(async name => [name, await run[name]().then(() => "saved", (error: unknown) => error instanceof FlowError ? error.key : String(error))])));
    const paid = (await db.query("SELECT coalesce(sum(amount_minor),0)::int AS n FROM payments WHERE lease_id=$1 AND status='confirmed'", [f.id])).rows[0].n;
    assert.equal(done.remind, "saved");
    assert.ok(["saved", "errors.amountOverUnreported"].includes(done.report), done.report);
    if (done.record === "saved" && done.confirm === "errors.paymentMaybeRecorded") { recordedFirst++; assert.equal(paid, 1200000); assert.equal(await open(may) + await open(june), 1200000); }
    else if (done.record === "errors.paymentMaybeRecorded" && done.confirm === "saved") { confirmedFirst++; assert.equal(paid, 1200000); assert.equal(await open(may) + await open(june), 1200000); } // AC10
    else if (done.record === "errors.paymentReportWaiting") assert.equal(paid, done.confirm === "saved" ? 1200000 : 0); // The small report arrived first.
    else assert.fail(JSON.stringify(done));
  }
  console.log(`recorded first ${recordedFirst}, confirmed first ${confirmedFirst}`);
  // The order the rounds above may not reach: the report is confirmed while the form that showed it is still open.
  const f = await lease(), may = await f.bill(-30), june = await f.bill(-1), report = await f.report();
  await confirmPayment(manager, report);
  await assert.rejects(f.record(12000, { reportsShown: [report] }), maybeRecorded);
  assert.equal(await open(may) + await open(june), 1200000);
});

// AC3a, AC10 to AC12: the same rule in both orders.
const refusedWith = async (run: Promise<unknown>) => run.then(() => "saved", (error: unknown) => { if (error instanceof FlowError) return error.key; throw error; });
const ask = async (f: Awaited<ReturnType<typeof lease>>, amountMajor: number, paidOn = day(0), session = manager) => recordingQuestion(session, { leaseId: f.id, amountMajor, paidOn }, "zh-TW");
const money = async (f: Awaited<ReturnType<typeof lease>>) => (await db.query("SELECT count(*)::int AS n, coalesce(sum(amount_minor),0)::int AS paid FROM payments WHERE lease_id=$1 AND status='confirmed'", [f.id])).rows[0];

test("MGT-226-AC3a: confirming asks about 11,985 also when the next bill was issued before the report, or it was recorded two days before", async () => {
  for (const before of [false, true]) for (const way of ways) {
    const f = await lease(), jan = await f.bill(-30), feb = await f.bill(-25);
    const hand = async (reportsShown?: string[]) => (await f.record(11985, { paidOn: day(before ? -22 : -19), ...(reportsShown && { reportsShown }) })).paymentId;
    const first = before ? await hand() : null, report = await f.report(-20);
    if (first) await db.query("UPDATE payments SET confirmed_at=now()-interval '22 days' WHERE id=$1", [first]);
    else await hand([report]);
    const prepared = await way.prepare?.(f, report, 12000);
    assert.equal(await way.confirm(report, undefined, prepared), true, `${way.name}, recorded ${before ? "before" : "after"} the report`);
    assert.deepEqual([await open(jan), await open(feb)], [1500, 1200000]);
    assert.equal(await way.confirm(report, await shownOf(report), prepared), false);
    assert.equal(await open(jan) + await open(feb), 1500);
  }
});

test("MGT-226-AC10: a report is confirmed, then a colleague records the money: it asks, and nothing is counted twice", async () => {
  for (const [major, words] of [[12000, "此筆款項可能已經記錄過。請對照銀行明細，確認是同一筆，還是另一筆。"], [11985, "此筆款項可能已經記錄過，但金額不同。請對照銀行明細，確認是同一筆，還是另一筆。"]] as const) {
    const f = await lease(), jan = await f.bill(-30), feb = await f.bill(-1), report = await f.report(-2);
    await confirmPayment(manager, report);
    const requestId = randomUUID(), before = await money(f);
    for (const recordedShown of [undefined, "", "none", "0".repeat(64)]) await assert.rejects(f.record(major, { requestId, recordedShown }), maybeRecorded);
    assert.deepEqual(await money(f), before, "nothing is saved");
    const question = await ask(f, major);
    assert.ok(question); assert.equal(question.ask, words);
    assert.match(question.typed, new RegExp(`^NT\\$${major.toLocaleString("en-US")}，.+ 收到$`));
    assert.deepEqual(question.rows.map(row => [row.id, row.report]), [[report, true]]);
    assert.match(question.rows[0].text, /^NT\$12,000，.+ 匯款，用於 \d+ 月帳單$/);
    // 「是同一筆」: one payment, February stays unpaid.
    assert.deepEqual(await sameAsRecorded(manager, { ...question.of, recordedShown: question.shown }), { ok: true });
    assert.deepEqual([await money(f), await open(jan), await open(feb)], [before, 0, 1200000]);
    // The answer stands for this lease, amount and date.
    await assert.rejects(f.record(major - 1, { recordedShown: question.shown }), maybeRecorded);
    await assert.rejects(f.record(major, { recordedShown: question.shown, paidOn: day(-1) }), maybeRecorded);
    // 「是另一筆」: both count. A retry is answered with that payment, although the rule would ask now as well.
    const saved = await f.record(major, { requestId, recordedShown: question.shown });
    assert.deepEqual(await f.record(major, { requestId }), saved);
    assert.deepEqual(await money(f), { n: 2, paid: 1200000 + major * 100 });
    assert.equal(await open(feb), 1200000 - major * 100);
  }
});

test("MGT-226-AC10: 「是另一筆」 was about one report; another one confirmed by then is asked about", async () => {
  const f = await lease(); await f.bill(-30, 6000000);
  const first = await f.report(-3), second = await f.report(-2);
  await confirmPayment(manager, first);
  const question = await ask(f, 12000); assert.ok(question);
  await confirmPayment(manager, second, { recordedShown: await shownOf(second) });
  await assert.rejects(f.record(12000, { recordedShown: question.shown }), maybeRecorded);
  assert.deepEqual(await sameAsRecorded(manager, { ...question.of, recordedShown: question.shown }), { ok: false, reason: "changed" });
  const again = await ask(f, 12000); assert.ok(again && again.rows.length === 1, "the same amount only: the nearest date");
  assert.equal(again.rows[0].id, second);
  await f.record(12000, { recordedShown: again.shown });
  // A waiting report comes first.
  const third = await f.report(-1);
  await assert.rejects(f.record(12000), reportWaiting); await assert.rejects(f.record(12000, { reportsShown: [third] }), maybeRecorded);
});

test("MGT-226-AC3a: what isn't asked", async t => {
  await t.test("January by report, February by hand a month later", async () => {
    const f = await lease(); await f.bill(-40); const report = await f.report(-35);
    await confirmPayment(manager, report); await db.query("UPDATE payments SET confirmed_at=now()-interval '31 days' WHERE id=$1", [report]);
    const feb = await f.bill(-5); await f.record(12000); assert.equal(await open(feb), 0);
  });
  await t.test("the edge of 7 days", async () => {
    for (const [days, expected] of [[7, 1], [8, 0]]) {
      const f = await lease(); await f.bill(-40); await f.bill(-5); const report = await f.report(-days);
      await confirmPayment(manager, report); await db.query("UPDATE payments SET confirmed_at=now()-interval '8 days' WHERE id=$1", [report]);
      assert.equal((await ask(f, 12000))?.rows.length ?? 0, expected, `dates ${days} days apart`);
      await db.query("UPDATE payments SET confirmed_at=now()-interval '6 days 23 hours' WHERE id=$1", [report]);
      assert.equal((await ask(f, 12000))?.rows.length, 1, "confirmed in the last 7 days");
    }
  });
  await t.test("one bill in two parts of 7,000 and 5,000, in both orders", async () => {
    for (const handFirst of [true, false]) {
      const f = await lease(), jan = await f.bill(-30); await f.bill(-1);
      const report = await f.report(-2, handFirst ? 500000 : 700000);
      if (handFirst) { await f.record(7000, { reportsShown: [report] }); await confirmPayment(manager, report); } else { await confirmPayment(manager, report); await f.record(5000); }
      assert.equal(await open(jan), 0);
    }
  });
  await t.test("a waiting report, a reversed one, and one on another lease", async () => {
    const f = await lease(), g = await lease(); for (const l of [f, g]) { await l.bill(-30); await l.bill(-29); }
    await confirmPayment(manager, await g.report(-1));
    const waits = await f.report(-1); assert.equal(await ask(f, 12000), null);
    await confirmPayment(manager, waits); assert.ok(await ask(f, 12000));
    await reversePayment(admin, waits, "Synthetic"); assert.equal(await ask(f, 12000), null);
  });
});

/** Bills of whole months, all issued before anything was reported or recorded. `extra`: a bill of the first month, after its rent. */
async function monthly(rent: number, months: number, { extra = 0, dueNextMonth = false, period = true } = {}) {
  const f = await lease();
  const add = async (month: number, amount: number, later: number) => {
    const id = (await db.query(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,issue_date,due_date,period_start,status,created_at)
      SELECT $1,$2,$3,$4,'TWD',m::date,(CASE WHEN $6 THEN m+interval '1 month' ELSE m END)::date+4+$7::int, CASE WHEN $8 THEN m::date END,'open',now()-interval '40 days'
        FROM (SELECT date_trunc('month',current_date::timestamp)+($5::int-2)*interval '1 month' AS m) x RETURNING id::text`,
      [ORG_ID, f.property, f.id, randomUUID(), month, dueNextMonth && month === 0, later, period])).rows[0].id as string;
    await db.query("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic',$3::bigint,$3::bigint)", [ORG_ID, id, amount * 100]);
  };
  for (let month = 0; month < months; month++) await add(month, rent, month === 1 && dueNextMonth ? 5 : 0);
  if (extra) await add(0, extra, 3);
  return f;
}
/** H: recorded by hand, R: reported and confirmed, one after the other. Which of them were asked about; each one is then saved as another payment. */
async function walk(f: Awaited<ReturnType<typeof lease>>, steps: string, paidOn: (step: number) => string = () => day(0)) {
  const questions: boolean[] = [];
  for (const [i, step] of steps.split(" ").entries()) {
    const amount = Number(step.slice(1)), on = paidOn(i);
    if (step[0] === "R") {
      const report = await f.report(0, amount * 100); await db.query("UPDATE payments SET paid_on=$2::date WHERE id=$1", [report, on]);
      const asks = await refused(confirmPayment(manager, report)); questions.push(asks);
      if (asks) await confirmPayment(manager, report, { recordedShown: await shownOf(report) });
    } else {
      const question = await ask(f, amount, on); questions.push(question !== null);
      if (question) await assert.rejects(f.record(amount, { paidOn: on }), maybeRecorded);
      await f.record(amount, { paidOn: on, ...(question && { recordedShown: question.shown }) });
    }
  }
  return questions;
}

test("MGT-226-AC3a, AC12: different amounts of one transfer ask although every bill comes out even, in both orders", async t => {
  const twenty = () => monthly(20000, 2), twelve = () => monthly(12000, 4);
  for (const [name, make, steps, expected] of [
    ["two halves by hand, then the report", twenty, "H10000 H10000 R20000", [false, true, true]],
    ["two parts by hand, then the report", twenty, "H15000 H5000 R20000", [false, false, true]],
    ["the same, the first bill is due in the next month", () => monthly(20000, 2, { dueNextMonth: true }), "H15000 H5000 R20000", [false, false, true]],
    ["the same, bills without a period", () => monthly(20000, 2, { period: false }), "H15000 H5000 R20000", [false, false, true]],
    ["two reports, then by hand", twenty, "R10000 R10000 H20000", [false, true, true]],
    ["two months reported one by one, then by hand", twelve, "R12000 R12000 H24000", [false, true, true]],
    ["two months by hand at once, then reported one by one", twelve, "H24000 R12000 R12000", [false, true, true]],
    ["two months by hand one by one, then the report", twelve, "H12000 H12000 R24000", [false, true, true]],
    ["two months reported at once, then by hand one by one", twelve, "R24000 H12000 H12000", [false, true, true]],
    ["AC12: two halves, then a colleague's whole", twenty, "H10000 H10000 H20000", [false, true, true]],
    ["AC12: two months one by one, then at once", twelve, "H12000 H12000 H24000", [false, true, true]],
    ["AC12: two months at once, then one by one", twelve, "H24000 H12000 H12000", [false, true, true]],
    ["AC12: a colleague after a bank fee", twelve, "H11985 H12000", [false, true]],
  ] as const) await t.test(name, async () => assert.deepEqual(await walk(await make(), steps), expected));
  for (const steps of ["H12000 H850", "H12000 R850", "R12000 H850", "R12000 R850"]) await t.test(`rent, then the electricity of the same month: ${steps}`, async () => {
    assert.deepEqual(await walk(await monthly(12000, 2, { extra: 850 }), steps), [false, false]);
  });
});

test("MGT-226-AC10: rent that the owner collects is refused before the question, and nothing is saved", async () => {
  try { for (const results of [true, false]) {
    const f = await lease(); await f.bill(-30); await f.bill(-1); await f.record(12000); assert.ok(await ask(f, 12000));
    await selectOwnerAccount(db, ORG_ID, f.property, f.id, owner.contact); await flag("payment_results_v2", results);
    for (const recordedShown of [undefined, (await ask(f, 12000))!.shown]) assert.equal(await refusedWith(f.record(12000, { recordedShown })), "errors.proxyOwnerConfirmRequired", `payment_results_v2 ${results}`);
    assert.equal((await money(f)).n, 1);
  } } finally { await flag("payment_results_v2", true); }
});

test("MGT-226-AC12: two payments by hand of the same amount", async () => {
  const days = (gap: number) => (i: number) => day(i === 0 ? -gap : 0);
  // The same day; or another day, and the second one would pay a later bill.
  assert.deepEqual(await walk(await monthly(24000, 1), "H12000 H12000"), [false, true]);
  assert.deepEqual(await walk(await monthly(24000, 1), "H12000 H12000", days(1)), [false, false], "halves of one bill on two days");
  assert.deepEqual(await walk(await monthly(12000, 2), "H12000 H12000", days(1)), [false, true]);
  // Not close in time: the earlier one was saved 8 days ago and is dated 8 days before.
  for (const [gap, expected] of [[7, true], [8, false]] as const) {
    const f = await monthly(12000, 2); await f.record(12000, { paidOn: day(-gap) });
    await db.query("UPDATE payments SET confirmed_at=now()-interval '8 days' WHERE lease_id=$1", [f.id]);
    assert.equal(await ask(f, 12000) !== null, expected, `${gap} days`);
  }
  const f = await monthly(24000, 1); const { paymentId } = await f.record(12000); const question = (await ask(f, 12000))!;
  assert.deepEqual(question.rows.map(row => [row.id, row.report]), [[paymentId, false]]); assert.match(question.rows[0].text, /收到，用於 \d+ 月帳單$/);
  assert.deepEqual(await sameAsRecorded(manager, { ...question.of, recordedShown: question.shown }), { ok: true }); assert.equal((await money(f)).n, 1);
  // Two people at once: one is saved, the other one is asked.
  for (let round = 0; round < 6; round++) {
    const g = await monthly(12000, 2), done = await Promise.all([refusedWith(g.record(12000)), refusedWith(g.record(12000))]);
    assert.deepEqual(done.sort(), ["errors.paymentMaybeRecorded", "saved"]); assert.deepEqual(await money(g), { n: 1, paid: 1200000 });
  }
  // A report and a hand entry that both fit stand in one question.
  const h = await monthly(12000, 4), report = await h.report(-1); await confirmPayment(manager, report);
  const hand = (await h.record(12000, { recordedShown: (await ask(h, 12000))!.shown })).paymentId;
  assert.deepEqual((await ask(h, 12000))!.rows.map(row => [row.id, row.report]), [[hand, false], [report, true]]);
});

test("MGT-226-AC3a, AC12: past months entered one after the other, each with its real date, aren't asked about", async t => {
  const past = [-180, -150, -120, -90, -60, -30].map(day), months = (n: number) => Array(n).fill("H12000").join(" "), none = (n: number) => Array(n).fill(false);
  for (const [name, steps, dates, expected] of [
    ["six past months", months(6), past, none(6)],
    ["from the newest to the oldest", months(6), [...past].reverse(), none(6)],
    ["twelve past months", months(12), Array.from({ length: 12 }, (_, i) => day(-30 * (12 - i))), none(12)],
    ["the last one dated today", months(6), [...past.slice(1), day(0)], [...none(5), true]],
    ["a payment that came in today first, then six past months", months(7), [day(0), ...past], none(7)],
    ["a report sent on the day of the transfer and just confirmed, then six past months", `R12000 ${months(6)}`, [day(0), ...past], none(7)],
    ["the same month twice", months(7), [...past.slice(0, 4), past[3], ...past.slice(4)], [...none(4), true, false, false]],
    ["the bank's date, then a colleague with today's date", months(2), [day(-20), day(0)], [false, true]],
    ["today's date, then a colleague with the bank's date", months(2), [day(0), day(-20)], [false, true]],
    ["the bank's date is over 21 days old: a known limit", months(2), [day(0), day(-22)], [false, false]],
    ["dates 8 to 20 days apart, neither of them the day of the entry: a known limit", months(2), [day(-20), day(-9)], [false, false]],
    ["a report sent today, then a colleague with the bank's date", "R12000 H12000", [day(0), day(-20)], [false, true]],
  ] as const) await t.test(name, async () => assert.deepEqual(await walk(await monthly(12000, 14), steps, i => dates[i]), expected));
  await t.test("a report dated the day it was sent, corrected the next day, then a colleague with the bank's date", async () => {
    await flag("tenant_payment_history", true); await flag("tenant_report_edit", true);
    for (const [gap, expected] of [[8, true], [21, true], [22, false]] as const) {
      const f = await monthly(12000, 3), report = await f.report(-1);
      const changed = await changeTenantReport({ ...tenant, leaseId: f.id }, { kind: "edit", paymentId: report, requestId: randomUUID(), amountMajor: 12000, paidOn: day(-1), last5: "54321", reference: "" } as never);
      assert.equal(changed.state, "changed", JSON.stringify(changed));
      const [now] = await waitingReportsOn(db, ORG_ID, [f.id]); assert.notEqual(now.id, report); await confirmPayment(manager, now.id);
      assert.equal(await ask(f, 12000, day(-1 - gap)) !== null, expected, `${gap} days`);
    }
  });
  await t.test("21 days, and the day of the entry where the company is", async () => {
    // 00:10 in Taipei is still yesterday in UTC, and in Los Angeles.
    const cases = [["23:50 yesterday", -1, -22, true], ["23:50 yesterday", -1, -23, false], ["00:10 today", 0, -12, true], ["23:50 yesterday", -2, -12, false], ["00:10 today", -1, -12, false]] as const;
    const asks = async (saved: string, paid: number, typed: number) => {
      const f = await monthly(12000, 3), { paymentId } = await f.record(12000, { paidOn: day(paid) });
      await db.query("UPDATE payments SET confirmed_at=($2||' Asia/Taipei')::timestamptz WHERE id=$1", [paymentId, saved === "00:10 today" ? `${day(0)} 00:10` : `${day(-1)} 23:50`]);
      return await ask(f, 12000, day(typed)) !== null;
    };
    for (const [saved, paid, typed, expected] of cases) assert.equal(await asks(saved, paid, typed), expected, `saved ${saved}, dated ${paid}, then ${typed}`);
    const zone = (await db.query("SELECT timezone FROM organizations WHERE id=$1", [ORG_ID])).rows[0].timezone;
    await db.query("UPDATE organizations SET timezone='America/Los_Angeles' WHERE id=$1", [ORG_ID]);
    try { assert.equal(await asks("00:10 today", -1, -12), true); } finally { await db.query("UPDATE organizations SET timezone=$2 WHERE id=$1", [ORG_ID, zone]); }
  });
});

test("MGT-226-AC8: the owner whose page was open while staff recorded the money is asked, also when the bills can't take the report any more", async () => {
  for (const later of [false, true]) {
    const f = await lease(); await f.bill(-30); const report = await f.report(-2); await ways[2].prepare!(f, report, 12000);
    const before = await ownerPendingPayments(owner.session, report); assert.ok(before.state === "ready" && before.rows[0].preview && !before.rows[0].recorded);
    // While the app knows that the owner collects this rent, staff can't record it by hand; so it was recorded with that switched off.
    await setOwnerPaymentFlags(db, false);
    try { await f.record(11985, { reportsShown: [report] }); } finally { await setOwnerPaymentFlags(db, true); }
    if (later) await f.bill(-1);
    assert.deepEqual(await decideOwnerPayment(owner.session, "confirm", { paymentId: report, version: before.rows[0].preview.version }), { ok: false, reason: "recorded" });
    assert.deepEqual(await decideOwnerPayment(owner.session, "confirm", { paymentId: report, version: before.rows[0].preview.version, recordedShown: await shownOf(report) }), { ok: false, reason: "changed" });
    assert.deepEqual(await stored(report), waiting);
  }
});

test("MGT-226-AC3a: money that would be left over asks first, and is too much only after 「是另一筆」", async () => {
  const tooHigh = "errors.amountTooHigh", asks = "errors.paymentMaybeRecorded";
  const f = await lease(); await f.bill(-30); const report = await f.report(-2); await confirmPayment(manager, report);
  assert.equal(await refusedWith(f.record(11985)), asks);
  assert.equal(await refusedWith(f.record(11985, { recordedShown: (await ask(f, 11985))!.shown })), tooHigh);
  await reversePayment(admin, report, "Synthetic"); assert.equal(await refusedWith(f.record(12001)), tooHigh, "nothing to ask about");
  for (const way of ways) {
    const g = await lease(), jan = await g.bill(-30), waits = await g.report(-2);
    await g.record(11985, { reportsShown: [waits] });
    const prepared = way.name === "the owner" ? undefined : await way.prepare?.(g, waits, 12000);
    if (way.name === "the owner") {
      await way.prepare!(g, waits, 12000);
      const pending = await ownerPendingPayments(owner.session, waits);
      assert.ok(pending.state === "ready"); assert.deepEqual([pending.rows[0].preview, Object.keys(pending.rows[0].recorded!).sort()], [null, ["company", "shown"]]);
      assert.deepEqual(await ownerRecordSamePayment(owner.session, { paymentId: waits, recordedShown: pending.rows[0].recorded!.shown }), { ok: true });
      continue;
    }
    assert.equal(await way.confirm(waits, undefined, prepared), true, way.name);
    await assert.rejects(way.confirm(waits, await shownOf(waits), prepared), way.name === "a bank line" ? /Bank matching unavailable/ : key(tooHigh), way.name);
    assert.deepEqual([await stored(waits), await open(jan)], [waiting, 1500]);
    assert.deepEqual(await recordSamePayment(manager, { paymentId: waits, recordedShown: await shownOf(waits) }), { ok: true });
  }
});

test("MGT-226-AC10: 「是同一筆」 after the confirmation was reversed, or at the same moment, never says that the money is recorded while it isn't", async () => {
  const f = await lease(); await f.bill(-30); await f.bill(-1); const report = await f.report(-2); await confirmPayment(manager, report);
  const question = (await ask(f, 12000))!, answer = { ...question.of, recordedShown: question.shown };
  // A reversal that is under way: the answer waits for it.
  const other = new Client({ connectionString: process.env.DATABASE_URL }); await other.connect();
  try {
    await other.query("BEGIN"); await other.query("SELECT 1 FROM payments WHERE id=$1 FOR UPDATE", [report]);
    const same = sameAsRecorded(manager, answer); await untilBlocked(); await other.query("ROLLBACK");
    assert.deepEqual(await same, { ok: true });
  } finally { await other.end(); }
  let told = 0;
  for (let round = 0; round < 8; round++) {
    const g = await lease(); await g.bill(-30); await g.bill(-1); const id = await g.report(-2); await confirmPayment(manager, id);
    const q = (await ask(g, 12000))!, [same] = await Promise.all([sameAsRecorded(manager, { ...q.of, recordedShown: q.shown }), reversePayment(admin, id, "Synthetic")]);
    if (same.ok) told++; else assert.equal(same.reason, "changed");
    assert.deepEqual(await sameAsRecorded(manager, { ...q.of, recordedShown: q.shown }), { ok: false, reason: "changed" });
  }
  console.log(`「是同一筆」 before the reversal ${told} of 8`);
  await reversePayment(admin, report, "Synthetic");
  assert.deepEqual(await sameAsRecorded(manager, answer), { ok: false, reason: "changed" });
  assert.equal((await money(f)).n, 0);
});

test("MGT-226-AC10: only staff who record payments get the question, in their own company", async () => {
  const f = await lease(); await f.bill(-30); await f.bill(-1); const report = await f.report(-2); await confirmPayment(manager, report);
  const question = (await ask(f, 12000))!, answer = { ...question.of, recordedShown: question.shown };
  for (const session of [tenant, owner.session, { ...manager, role: "maintenance" as const }]) {
    assert.equal(await ask(f, 12000, day(0), session as Session).catch(() => null), null);
    assert.notDeepEqual(await sameAsRecorded(session as Session, answer).catch(() => null), { ok: true });
  }
  const foreign = { ...manager, orgId: ORG2_ID, liveOrgId: ORG2_ID };
  assert.equal(await ask(f, 12000, day(0), foreign).catch(() => null), null); assert.notDeepEqual(await sameAsRecorded(foreign, answer).catch(() => null), { ok: true });
  for (const body of [null, {}, { leaseId: f.id }, { ...answer, amountMajor: "12000" }, { ...answer, paidOn: "yesterday" }, { ...answer, recordedShown: "none" }]) assert.deepEqual(await sameAsRecorded(manager, body), { ok: false, reason: "failed" });
});

test("MGT-226-AC11: string 10 for staff who confirm, never while recording and never for the owner", async () => {
  await flag("daily_ops_pay_confirm", true);
  const f = await lease(), jan = await f.bill(-30), first = await f.report(-3), hand = (await f.record(12000, { reportsShown: [first], paidOn: day(-2) })).paymentId;
  const read = async (id: string) => { const panel = await brandPayConfirm(manager, id); assert.ok(panel.state === "ready" && panel.recorded); return panel.recorded.payments; };
  const feb = await f.bill(-1);
  assert.deepEqual((await read(first)).map(row => [row.id, row.matched]), [[hand, undefined]], "no other report");
  assert.deepEqual(await recordSamePayment(manager, { paymentId: first, recordedShown: await shownOf(first) }), { ok: true });
  const second = await f.report(-1); assert.deepEqual((await read(second)).map(row => [row.id, row.matched]), [[hand, { amountMinor: "1200000", paidOn: day(-3) }]]);
  await selectOwnerAccount(db, ORG_ID, f.property, f.id, owner.contact);
  const pending = await ownerPendingPayments(owner.session, second);
  assert.ok(pending.state === "ready"); assert.deepEqual(Object.keys(pending.rows[0].recorded!).sort(), ["company", "shown"]); assert.ok(!JSON.stringify(pending).includes("matched"));
  // Two real transfers: 「是另一筆」, and both months are paid.
  await ways[2].confirm(second, await shownOf(second));
  assert.deepEqual([await open(jan), await open(feb)], [0, 0]);
  // While recording: the confirmed report, and nothing about the other one.
  assert.doesNotMatch(JSON.stringify(await ask(f, 12000)), /matched|另一筆回報/);
  // A second report closed with the same payment: the one decided last is named.
  const g = await lease(); await g.bill(-30); const one = await g.report(-5), two = await g.report(-4, 1100000);
  const paid = (await g.record(12000, { reportsShown: [one, two] })).paymentId; await g.bill(-1); 
  for (const id of [one, two]) assert.deepEqual(await recordSamePayment(manager, { paymentId: id, recordedShown: await shownOf(id) }), { ok: true });
  const three = await g.report(-1); assert.deepEqual((await read(three)).map(row => [row.id, row.matched?.amountMinor]), [[paid, "1100000"]]);
});

test("MGT-226-AC5: 「確認是同一筆」 at the same moment as a reversal is saved, or answers that something changed", async () => {
  const answers = new Set<string>();
  for (let round = 0; round < 12; round++) {
    const f = await lease(); await f.bill(-30); const report = await f.report();
    const hand = (await f.record(12000, { reportsShown: [report] })).paymentId, recordedShown = await shownOf(report);
    const [same] = await Promise.all([recordSamePayment(manager, { paymentId: report, recordedShown }), reversePayment(admin, hand, "Synthetic")]);
    answers.add(same.ok ? "ok" : same.reason);
    assert.equal((await reportRow(report)).status, same.ok ? "rejected" : "submitted");
  }
  assert.ok(!answers.has("failed"), [...answers].join());
});

test("MGT-226-AC5: a reversal that meets a held payment is tried again and writes everything once; a second reversal changes nothing", async () => {
  for (const key of ["notification_center_v2", "notification_events_v2", "handoff_notifications_v3", "notification_delivery_v2", "line_rent_push", "line_platform", "line_push", "line_tenant_portal"]) await flag(key, true);
  const more = (from: Map<string, number>, to: Map<string, number>) => [...to].filter(([name, n]) => n !== from.get(name)).map(([name, n]) => [name, n - from.get(name)!]).sort();
  const paid = async () => { const f = await lease(); await f.bill(-30); return (await f.record(12000)).paymentId; };
  const free = await paid(), held = await paid(), start = await counts();
  await reversePayment(admin, free, "Synthetic"); const middle = await counts(), once = more(start, middle);
  assert.ok(["public.ledger_transactions", "app.b010_source_events", "app.b028_center_recipients"].every(name => once.some(([table]) => table === name)), JSON.stringify(once));
  // Held as app.close_same_payment_report holds it, until the first try has failed.
  const other = new Client({ connectionString: process.env.DATABASE_URL }), print = console.error, codes: unknown[] = []; let released: Promise<unknown> | undefined;
  await other.connect();
  try {
    await other.query("BEGIN"); await other.query("SELECT 1 FROM payments WHERE id=$1 FOR SHARE", [held]);
    console.error = (...args: unknown[]) => { codes.push((args[1] as { code?: unknown } | undefined)?.code); released ??= other.query("ROLLBACK"); };
    await reversePayment(admin, held, "Synthetic");
  } finally { console.error = print; await (released ?? other.query("ROLLBACK")); await other.end(); }
  assert.ok(codes.length > 0 && codes.every(code => code === "55P03"), JSON.stringify(codes));
  const end = await counts(); assert.deepEqual(more(middle, end), once, "as many rows in every table as without a second try");
  const entries = async () => (await db.query("SELECT count(*)::int AS n FROM ledger_transactions r JOIN payments p ON p.ledger_transaction_id=r.reverses_transaction_id WHERE p.id=$1", [held])).rows[0].n;
  assert.deepEqual([(await stored(held)).status, await entries()], ["reversed", 1]);
  // Again, and by two people at once.
  await assert.rejects(reversePayment(admin, held, "Synthetic"), key("errors.paymentState")); assert.deepEqual(more(end, await counts()), []); assert.equal(await entries(), 1);
  const third = await paid();
  assert.deepEqual((await Promise.all([1, 2].map(() => refusedWith(reversePayment(admin, third, "Synthetic"))))).sort(), ["errors.paymentState", "saved"]);
});

test("MGT-226-AC6: 「確認已撤銷」 as soon as one of the payments the report was closed as is taken back, whatever else still counts", async () => {
  const undone = async (f: Awaited<ReturnType<typeof lease>>, report: string) => (await asService(db, () => sameReportsOf(db, ORG_ID, f.id, USERS.tenant))).find(row => row.id === report)?.undone;
  // Two entries by hand; the report was closed as the nearer one, which is taken back.
  const f = await lease(); await f.bill(-30, 3600000); const report = await f.report(-20);
  const near = (await f.record(12000, { reportsShown: [report], paidOn: day(-19) })).paymentId, twin = (await f.record(12000, { reportsShown: [report], paidOn: day(-17) })).paymentId;
  assert.deepEqual(await recordSamePayment(manager, { paymentId: report, recordedShown: await shownOf(report) }), { ok: true });
  assert.deepEqual((await sameRows(report)).map(row => row.payment), [near]); assert.equal(await undone(f, report), false);
  await reversePayment(admin, near, "Synthetic"); assert.equal(await undone(f, report), true); assert.equal((await stored(twin)).status, "confirmed");
  // Two parts of one report, or the same money typed twice, both kept with the report.
  for (const [reported, each] of [[20000, 10000], [12000, 11985]] as const) {
    const g = await lease(); await g.bill(-30, 4000000); const id = await g.report(-20, reported * 100);
    const hands = [(await g.record(each, { reportsShown: [id] })).paymentId];
    hands.push((await g.record(each, { reportsShown: [id], recordedShown: (await ask(g, each))!.shown })).paymentId); await g.bill(-1);
    await db.query("UPDATE invoices SET created_at=now() WHERE lease_id=$1", [g.id]);
    assert.deepEqual(await recordSamePayment(manager, { paymentId: id, recordedShown: await shownOf(id) }), { ok: true });
    assert.equal((await sameRows(id)).length, 2);
    await reversePayment(admin, hands[0], "Synthetic"); assert.equal(await undone(g, id), true, `${reported} as twice ${each}`);
  }
});

// AC5, AC6: 「確認是同一筆」.
const byRole: Record<string, () => Session> = { staff: () => manager, "staff for the owner": () => manager, "the owner": () => owner.session };
const asRole = async (role: "service_role" | "authenticated", query: string, values: unknown[] = []) => {
  await db.query("BEGIN");
  try { await asApiRole(db, role); return await db.query(query, values); } finally { await db.query("ROLLBACK"); }
};
const sameRows = async (report: string) => (await db.query("SELECT payment_id::text AS payment,decided_by::text AS by,decided_role AS role FROM app.payment_report_same WHERE report_id=$1 ORDER BY payment_id", [report])).rows;
const reportRow = async (report: string) => (await db.query("SELECT status::text,rejected_reason AS reason,rejected_row_invoice_id AS row FROM payments WHERE id=$1", [report])).rows[0];
/** How many rows every table has, so that no message is missed because nobody thought of its table. */
async function counts() {
  const tables = (await db.query("SELECT format('%I.%I',schemaname,tablename) AS name FROM pg_tables WHERE schemaname IN ('app','public') ORDER BY 1")).rows as { name: string }[];
  const rows = (await db.query(tables.map(t => `SELECT '${t.name}' AS name,count(*)::int AS n FROM ${t.name}`).join(" UNION ALL "))).rows as { name: string; n: number }[];
  return new Map(rows.map(row => [row.name, row.n]));
}
const changed = (before: Map<string, number>, after: Map<string, number>) => [...after].filter(([name, n]) => before.get(name) !== n).map(([name]) => name);

for (const [who, session] of Object.entries(byRole)) for (const results of [true, false]) {
  if (!results && who !== "staff") continue; // Confirming for the owner needs payment_results_v2.
  test(`MGT-226-AC5: the same payment, said by ${who}${results ? "" : " without payment_results_v2"}: the report is closed, no bill is paid, and January can be reported`, async () => {
    await flag("payment_results_v2", results);
    try {
      const f = await lease(), december = await f.bill(-30), report = await f.report();
      await f.record(12000, { reportsShown: [report] });
      // Recorded before the rent went to the owner: staff can't record it by hand after that.
      if (who !== "staff") await selectOwnerAccount(db, ORG_ID, f.property, f.id, owner.contact);
      assert.equal(await open(december), 0);
      const close = who === "the owner" ? ownerRecordSamePayment : recordSamePayment;
      const january = await f.bill(-1), hand = (await asked(report)).map(row => row.id);
      assert.equal(hand.length, 1);
      const shown = await shownOf(report);
      assert.deepEqual(await close(session(), { paymentId: report, recordedShown: "0".repeat(64) }), { ok: false, reason: "changed" }, "other payments than the page showed");
      assert.equal((await reportRow(report)).status, "submitted");
      assert.deepEqual(await close(session(), { paymentId: report, recordedShown: shown }), { ok: true });
      const row = await reportRow(report);
      assert.equal(row.status, "rejected"); assert.equal(row.row, null);
      assert.match(row.reason, /已記錄此筆付款，不需要重新回報。$/);
      assert.deepEqual(await sameRows(report), [{ payment: hand[0], by: session().userId, role: who === "the owner" ? "owner" : "manager" }]);
      assert.deepEqual([await open(december), await open(january)], [0, 1200000]);
      assert.deepEqual(await close(session(), { paymentId: report, recordedShown: shown }), { ok: true }, "pressed twice");
      assert.equal((await sameRows(report)).length, 1);
      // It covers no bill any more: the tenant can report January.
      await recordPayment({ ...tenant, leaseId: f.id }, { leaseId: f.id, amountMajor: 12000, paidOn: day(0), last5: "12345", reference: "" });
    } finally { await flag("payment_results_v2", true); }
  });
}

test("after-start 12/24: a bank line suggested for a report that was the same payment stands for the recorded one", async t => {
  await flag("bank_matching", false);
  const importLine = async (amount = 12000) => {
    const file = await importBankCsv(admin, `date,amount,last5,memo\n${day(0)},${amount}.00,12345,${randomUUID()}`);
    return (await db.query("SELECT id::text FROM bank_transactions WHERE import_id=$1", [file.importId])).rows[0].id as string;
  };
  const suggestion = async (line: string, payment: string) => (await db.query("SELECT id::text FROM bank_match_suggestions WHERE bank_transaction_id=$1 AND payment_id=$2", [line, payment])).rows[0]?.id as string;
  /** A report that waits, its bank line, and then the money recorded by hand and the report closed as the same. */
  const closed = async (recorded = 12000) => {
    const f = await lease(); await f.bill(-30); const report = await f.report(), line = await importLine(), id = await suggestion(line, report);
    assert.ok(id);
    const hand = (await f.record(recorded, { reportsShown: [report] })).paymentId; await f.bill(-1);
    assert.deepEqual(await recordSamePayment(manager, { paymentId: report, recordedShown: await shownOf(report) }), { ok: true });
    return { f, report, line, id, hand, row: async () => (await bankMatchRows(admin)).find(row => row.id === id) };
  };
  // The months of the two bills, by the database's own day like the bills themselves: around a month's end Taipei is already in the next one.
  const months = new Map((await db.query("SELECT v AS day, to_char(current_date + v, 'YYYY-MM') AS month FROM unnest(ARRAY[-30,-1]) v")).rows.map(row => [row.day as number, row.month as string]));
  const month = (offset: -30 | -1) => months.get(offset)!;

  await t.test("approving ties the line and books nothing", async () => {
    const c = await closed();
    const bills = async () => (await db.query("SELECT id::text,status::text,balance_minor::text FROM invoices WHERE lease_id=$1 ORDER BY id", [c.f.id])).rows;
    const was = [await bills(), await reportRow(c.report)], paid = await stored(c.hand), start = await counts();
    await approveMatch(admin, c.id);
    assert.deepEqual(changed(start, await counts()).filter(name => !/audit/.test(name)), [], "no booking and no message");
    assert.deepEqual([await bills(), await reportRow(c.report)], was);
    assert.deepEqual(await stored(c.hand), { ...paid, bank: true });
    const saved = (await db.query("SELECT s.status::text,s.payment_id::text AS payment,b.status::text AS line,p.bank_transaction_id::text AS tied FROM bank_match_suggestions s JOIN bank_transactions b ON b.id=s.bank_transaction_id JOIN payments p ON p.id=s.payment_id WHERE s.id=$1", [c.id])).rows[0];
    assert.deepEqual(saved, { status: "approved", payment: c.hand, line: "matched", tied: c.line });
    const after = await counts();
    await assert.rejects(approveMatch(admin, c.id), key("errors.matchState"), "pressed twice");
    assert.deepEqual(changed(after, await counts()).filter(name => !/audit/.test(name)), []);
    assert.equal(await c.row(), undefined);
  });
  await t.test("the row names the home and the bill", async () => {
    const f = await lease(); await f.bill(-30); await f.bill(-1, 700000);
    const report = await f.report(-20, 1900000), id = await suggestion(await importLine(19000), report);
    assert.deepEqual((await bankMatchRows(admin)).find(row => row.id === id)?.about, { place: "MGT-226 synthetic A", months: [...new Set([month(-30), month(-1)])] }, "while the report waits: the bills it would pay");
    assert.deepEqual((await (await closed()).row())?.about, { place: "MGT-226 synthetic A", months: [month(-30)] }, "then the bill that was paid");
  });
  /** Doesn't fit: the row stays, without a month, and approving is refused and changes nothing. */
  const stays = async (c: Awaited<ReturnType<typeof closed>>) => {
    const state = async () => [await stored(c.hand), await reportRow(c.report), (await db.query("SELECT s.status::text,s.payment_id::text AS payment,b.status::text AS line FROM bank_match_suggestions s JOIN bank_transactions b ON b.id=s.bank_transaction_id WHERE s.id=$1", [c.id])).rows[0]];
    const before = await state();
    assert.deepEqual((await c.row())?.about, { place: "MGT-226 synthetic A", months: [] });
    await assert.rejects(approveMatch(admin, c.id), key("errors.matchState"));
    assert.deepEqual(await state(), before); assert.deepEqual(before[2], { status: "suggested", payment: c.report, line: "suggested" });
  };
  for (const [name, change] of Object.entries({
    "it was reversed": async (c: Awaited<ReturnType<typeof closed>>) => { await reversePayment(admin, c.hand, "synthetic"); },
    "another line is tied to it": async (c: Awaited<ReturnType<typeof closed>>) => { const other = await importLine(); await approveMatch(admin, await suggestion(other, c.hand)); },
    "it was cash": async (c: Awaited<ReturnType<typeof closed>>) => { await db.query("UPDATE payments SET method='cash' WHERE id=$1", [c.hand]); },
    "the report was closed as two payments": async (c: Awaited<ReturnType<typeof closed>>) => {
      const second = (await c.f.record(500, { recordedShown: (await ask(c.f, 500))?.shown })).paymentId;
      await db.query("INSERT INTO app.payment_report_same(org_id,lease_id,report_id,payment_id,decided_by,decided_role) VALUES($1,$2,$3,$4,$5,'manager')", [ORG_ID, c.f.id, c.report, second, USERS.manager]);
    },
  })) await t.test(`when ${name}, the row stays and approving is refused`, async () => {
    const c = await closed(); assert.deepEqual((await c.row())?.about.months, [month(-30)], "it fits before");
    await change(c); await stays(c);
  });
  await t.test("when the bank received another amount than was recorded, the row stays and approving is refused", async () => stays(await closed(11985)));
  await t.test("when the owner collected it, the row stays and approving is refused", async () => {
    const f = await lease(); await selectOwnerAccount(db, ORG_ID, f.property, f.id, owner.contact); await f.bill(-30);
    const hand = await f.report(-3); await confirmPayment(manager, hand, { proxyOwnerConfirmed: true }); await f.bill(-1);
    const report = await f.report(-1), line = await importLine(), id = await suggestion(line, report);
    assert.equal((await db.query("SELECT o FROM app.b010_owner_collected_payments($1,ARRAY[$2::uuid]) o", [ORG_ID, hand])).rows.length, 1, "the case is the owner's money");
    assert.deepEqual(await recordSamePayment(manager, { paymentId: report, recordedShown: await shownOf(report) }), { ok: true });
    await stays({ f, report, line, id, hand, row: async () => (await bankMatchRows(admin)).find(row => row.id === id) });
  });
  await t.test("another line tied to it between showing and approving: refused under the lock", async () => {
    const c = await closed(), other = await importLine(); assert.ok(await c.row());
    const holder = new Client({ connectionString: process.env.DATABASE_URL }); await holder.connect();
    try {
      // Approving has read what the row stands for and waits for the company's months; the payment is tied meanwhile.
      await holder.query("BEGIN"); await holder.query("SELECT set_config('request.jwt.claim.role','service_role',true), set_config('request.jwt.claims','{\"role\":\"service_role\"}',true)"); await holder.query("SELECT app.lock_owner_months($1::uuid)", [ORG_ID]);
      const approving = approveMatch(admin, c.id).then(() => null, error => error);
      for (let tries = 0; ; tries += 1) {
        const waits = (await db.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'")).rows[0].n;
        if (waits) break;
        assert.ok(tries < 200, "approving waits"); await new Promise(resolve => setTimeout(resolve, 10));
      }
      await db.query("UPDATE payments SET bank_transaction_id=$2 WHERE id=$1", [c.hand, other]);
      await holder.query("COMMIT");
      assert.ok(key("errors.matchState")(await approving));
    } finally { await holder.end(); }
    await stays(c);
    assert.equal((await db.query("SELECT bank_transaction_id::text AS line FROM payments WHERE id=$1", [c.hand])).rows[0].line, other);
  });
  await t.test("a line that is already suggested for the recorded payment stands there once", async () => {
    const f = await lease(); await f.bill(-30); const report = await f.report();
    const hand = (await f.record(12000, { reportsShown: [report] })).paymentId, line = await importLine(); await f.bill(-1);
    assert.deepEqual(await recordSamePayment(manager, { paymentId: report, recordedShown: await shownOf(report) }), { ok: true });
    const ids = [await suggestion(line, report), await suggestion(line, hand)];
    assert.deepEqual((await bankMatchRows(admin)).filter(row => ids.includes(row.id)).map(row => row.id), [ids[1]]);
  });
  await t.test("an ordinary rejection stays as it is, and a manager can't read or approve", async () => {
    const f = await lease(); await f.bill(-30); const report = await f.report(), line = await importLine(), id = await suggestion(line, report);
    await f.record(12000, { reportsShown: [report] });
    await rejectPayment(manager, report, "synthetic");
    assert.deepEqual((await bankMatchRows(admin)).find(row => row.id === id)?.about, { place: "MGT-226 synthetic A", months: [] });
    await assert.rejects(approveMatch(admin, id), key("errors.matchState"));
    await assert.rejects(bankMatchRows(manager)); await assert.rejects(approveMatch(manager, id));
  });
});

test("MGT-226-AC5: nothing is saved when the recorded payment was reversed, another one fits, or the tenant withdrew the report", async () => {
  for (const [name, change] of Object.entries({
    "reversed": async (_: string, hand: string) => { await reversePayment(admin, hand, "synthetic"); },
    "another one fits": async (report: string, _: string, f: Awaited<ReturnType<typeof lease>>) => { await f.bill(-2); await f.record(12000, { reportsShown: [report], recordedShown: (await ask(f, 12000))!.shown }); },
    "withdrawn": async (report: string, _: string, f: Awaited<ReturnType<typeof lease>>) => {
      const result = await changeTenantReport({ ...tenant, leaseId: f.id }, { kind: "withdraw", paymentId: report, requestId: randomUUID() });
      assert.equal(result.state, "changed", JSON.stringify(result));
    },
  })) {
    const f = await lease(); await f.bill(-30); const report = await f.report();
    const hand = (await f.record(12000, { reportsShown: [report] })).paymentId, shown = await shownOf(report);
    await change(report, hand, f);
    const before = await reportRow(report);
    assert.deepEqual(await recordSamePayment(manager, { paymentId: report, recordedShown: shown }), { ok: false, reason: "changed" }, name);
    assert.deepEqual(await reportRow(report), before, name); assert.deepEqual(await sameRows(report), [], name);
  }
  // Two payments of another amount: both are kept.
  const f = await lease(); await f.bill(-30, 2000000); const report = await f.report(-20, 2000000);
  await f.record(10000, { reportsShown: [report], paidOn: day(-1) }); await f.record(10000, { reportsShown: [report] }); await f.bill(-1, 2000000);
  assert.deepEqual(await recordSamePayment(manager, { paymentId: report, recordedShown: await shownOf(report) }), { ok: true });
  assert.equal((await sameRows(report)).length, 2);
  for (const body of [null, {}, { paymentId: report }, { paymentId: "x", recordedShown: "0".repeat(64) }]) assert.deepEqual(await recordSamePayment(manager, body), { ok: false, reason: "failed" });
  assert.deepEqual(await ownerRecordSamePayment(owner.session, { paymentId: (await (await lease()).report()), recordedShown: "0".repeat(64) }).then(r => r.ok), false, "an owner who doesn't collect this rent");
});

test("MGT-226-AC6: no bell row, Email or LINE message; an ordinary rejection has its bell", async () => {
  for (const key of ["notification_events_v2", "handoff_notifications_v3", "notification_delivery_v2", "line_rent_push", "line_platform", "line_push", "line_tenant_portal"]) await flag(key, true);
  const ready = async () => { const f = await lease(); await f.bill(-30); const report = await f.report(); await f.record(12000, { reportsShown: [report] }); await f.bill(-1); return report; };
  const same = await ready(), shown = await shownOf(same), ordinary = await ready();
  const start = await counts();
  assert.deepEqual(await recordSamePayment(manager, { paymentId: same, recordedShown: shown }), { ok: true });
  const middle = await counts(), wrote = changed(start, middle);
  assert.ok(wrote.includes("app.payment_report_same"));
  assert.deepEqual(wrote.filter(name => !["app.payment_report_same", "app.b010_source_events", "app.b010_payment_requirements", "app.b010_payment_contexts", "app.b062_rejection_actors", "app.b017_old_source_transactions", "public.audit_log"].includes(name)), []);
  await rejectPayment(manager, ordinary, "synthetic", { quiet: true, bell: true });
  assert.ok(changed(middle, await counts()).includes("app.b028_center_recipients"), "the same steps do write a bell row for 「不通過」");
});

test("MGT-226: what the database refuses, who may read the table, and what a clean-up leaves", async () => {
  await flag("payment_results_v2", false);
  try {
    const f = await lease(), g = await lease(), hand = async (l: typeof f) => (await db.query(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source,confirmed_by,confirmed_at)
      VALUES($1,$2,$3,'TWD',1200000,$4,'bank_transfer','confirmed','manager_entry',$5,now()) RETURNING id::text`, [ORG_ID, l.property, l.id, day(0), USERS.manager])).rows[0].id as string;
    const here = await hand(f), there = await hand(g), report = await f.report(), other = await f.report();
    const close = (id: string, payments: string[]) => asService(db, () => db.query("SELECT app.close_same_payment_report($1,$2,$3::uuid[],'synthetic',$4,'manager') AS closed", [ORG_ID, id, payments, USERS.manager])).then(r => r.rows[0].closed);
    const refusedBy = async (run: () => Promise<unknown>, code: string, label: string) => {
      await db.query("BEGIN"); try { await assert.rejects(run, (e: { code?: string }) => { assert.equal(e.code, code, label); return true; }); } finally { await db.query("ROLLBACK"); }
    };
    for (const [payments, label] of [[[there], "another lease"], [[report], "itself"], [[other], "a report that waits"], [[], "none"], [[here, there], "one of two on another lease"], [[randomUUID()], "unknown"]] as const) {
      await refusedBy(() => close(report, [...payments]), "23514", label);
    }
    // Also for whoever writes the table directly.
    const insert = (r: string, p: string | null, l = f.id, org = ORG_ID) => db.query("INSERT INTO app.payment_report_same(org_id,lease_id,report_id,payment_id,decided_by,decided_role) VALUES($1,$2,$3,$4,$5,'manager')", [org, l, r, p, USERS.manager]);
    await refusedBy(() => insert(report, here), "23514", "a report that waits");
    await refusedBy(() => insert(here, there), "23514", "not a report");
    await refusedBy(() => insert(report, null), "23514", "no payment");
    await refusedBy(async () => { await db.query("UPDATE payments SET status='rejected',rejected_reason='x' WHERE id=$1", [report]); await insert(report, there); }, "23503", "a payment of another lease");
    await refusedBy(async () => { await db.query("UPDATE payments SET status='rejected',rejected_reason='x' WHERE id=$1", [report]); await insert(report, report); }, "23514", "itself");
    await refusedBy(async () => { await db.query("UPDATE payments SET status='rejected',rejected_reason='x' WHERE id=$1", [report]); await insert(report, here, f.id, ORG2_ID); }, "23514", "another company");
    assert.equal((await reportRow(report)).status, "submitted");
    assert.equal(await close(report, [here]), true); assert.equal(await close(report, [here]), false, "it no longer waits");
    // Who may read and write.
    assert.equal((await asRole("service_role", "SELECT count(*)::int AS n FROM app.payment_report_same WHERE report_id=$1", [report])).rows[0].n, 1);
    for (const [role, query] of [["authenticated", "SELECT 1 FROM app.payment_report_same"], ["service_role", "UPDATE app.payment_report_same SET decided_role='admin'"], ["service_role", "INSERT INTO app.payment_report_same DEFAULT VALUES"],
      ["authenticated", `SELECT app.close_same_payment_report('${ORG_ID}','${other}',ARRAY['${here}']::uuid[],'x','${USERS.manager}','manager')`]] as const) {
      await assert.rejects(asRole(role, query), (e: { code?: string }) => e.code === "42501", `${role}: ${query}`);
    }
    // The recorded payment is removed: the row stays, so the report still isn't an ordinary rejection. The report is removed: its rows go too.
    // Today older tables that keep a payment's history refuse that (never this one). A clean-up that empties them first gets through.
    const older = (await db.query<{ name: string; col: string }>(`SELECT DISTINCT c.conrelid::regclass::text AS name, a.attname AS col FROM pg_constraint c
      CROSS JOIN LATERAL unnest(c.conkey,c.confkey) AS k(mine,theirs) JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.mine
      JOIN pg_attribute b ON b.attrelid=c.confrelid AND b.attnum=k.theirs AND b.attname='id'
      WHERE c.contype='f' AND c.confrelid='public.payments'::regclass AND c.confdeltype IN ('a','r')`)).rows;
    assert.ok(older.length > 0 && !older.some(row => row.name.includes("payment_report_same")));
    for (const { name, col } of older) {
      await db.query(`ALTER TABLE ${name} DISABLE TRIGGER USER`);
      await db.query(`DELETE FROM ${name} WHERE ${col}=ANY($1::uuid[])`, [[here, report]]);
      await db.query(`ALTER TABLE ${name} ENABLE TRIGGER USER`);
    }
    await db.query("DELETE FROM payments WHERE id=$1", [here]);
    assert.deepEqual((await sameRows(report)).map(row => row.payment), [null]);
    await db.query("DELETE FROM payments WHERE id=$1", [report]);
    assert.deepEqual(await sameRows(report), []);
  } finally { await flag("payment_results_v2", true); }
});
