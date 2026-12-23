import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { decisionSession, selectOwnerAccount, setOwnerPaymentFlags, syntheticOwner } from "./b062-owner-payments.test.fixture";
import { decideOwnerPayment, ownerPendingPayments } from "./b062-owner-payments";
import { changeTenantReport } from "./b117-report-change";
import { decideBankMatch, importBankFile } from "./bank-matching";
import { asService } from "./b109b-run-split";
import { approveMatch, confirmPayment, importBankCsv, recordPayment, rejectPayment, reversePayment } from "./domain";
import { FlowError } from "./errors";
import { asApiRole } from "./esign/line-source-guard.test";
import { ORG2_ID, ORG_ID, USERS } from "./ids";
import { runLocalRentReminders } from "./local-rent-reminders";
import { recordedPaymentsOn, recordedValue, waitingReportsOn } from "./one-transfer";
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
  const record = (amountMajor: number, input: { reportsShown?: unknown; requestId?: string; paidOn?: string } = {}) =>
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
  await t.test("another amount asks only if a bill issued after the report would be paid", async () => {
    const f = await lease(); await f.bill(-30); const report = await f.report(-20, 600000);
    await f.record(3000, { reportsShown: [report] });
    assert.deepEqual(await asked(report), [], "a real second part of the same month");
    await f.record(6000, { reportsShown: [report] });
    assert.deepEqual((await asked(report)).map(p => p.amountMinor), ["600000"]);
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
    else if (done.record === "saved" && done.confirm === "saved") { confirmedFirst++; assert.equal(paid, 2400000); } // The form had shown the report, and it was confirmed first.
    else if (done.record === "errors.paymentReportWaiting") assert.equal(paid, done.confirm === "saved" ? 1200000 : 0); // The small report arrived first.
    else assert.fail(JSON.stringify(done));
  }
  console.log(`recorded first ${recordedFirst}, confirmed first ${confirmedFirst}`);
  // The order the rounds above may not reach: the report is confirmed while the form that showed it is still open.
  const f = await lease(), may = await f.bill(-30), june = await f.bill(-1), report = await f.report();
  await confirmPayment(manager, report);
  await f.record(12000, { reportsShown: [report] });
  assert.equal(await open(may) + await open(june), 0);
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

test("MGT-226-AC5: nothing is saved when the recorded payment was reversed, another one fits, or the tenant withdrew the report", async () => {
  for (const [name, change] of Object.entries({
    "reversed": async (_: string, hand: string) => { await reversePayment(admin, hand, "synthetic"); },
    "another one fits": async (report: string, _: string, f: Awaited<ReturnType<typeof lease>>) => { await f.bill(-2); await f.record(12000, { reportsShown: [report] }); },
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
  await f.record(10000, { reportsShown: [report] }); await f.record(10000, { reportsShown: [report] }); await f.bill(-1, 2000000);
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
