// MGT-236-AC4/AC6/AC12: reducing a deduction reopens the charges it released.
// A later payment fills those charges even if an earlier receipt reached electricity.
// The issued month keeps its receipts. Only cash appears in 收支報表 and its CSV.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { buildStoredConsent } from "./consent";
import { leaseDetail, tenantLeaseMoney } from "./queries";
import { tenantPaymentHistory } from "./tenant-payment-history";
import type { Session } from "./types";
import { incomeExpenseExportData, incomeExpenseLines, incomeReportPeriod } from "./b3-income-report";
import { incomeReportCsv } from "./b3-income-report-csv";
import { query, tx, withClient } from "./db";
import { confirmPayment, dbCodeOf, generateStatement, reversePayment } from "./domain";
import { bill, counted, type Home, issue, leave, type Months, one, pays, raw, report, saved, settledHome, settlement, staff, startSettledOwner } from "./fixtures/settled-owner";
import { confirmPlanOn } from "./mgt195-confirm-plan";
import { reportChargeRows } from "./report-charge-rows";
import { previewLeft } from "./report-left-over";
import type { buildStatementDetail } from "./statement-version-detail";
import { cloneTestDatabase } from "./test-database-clone";

let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, m: Months;
test.before(async () => {
  clone = await cloneTestDatabase();
  m = await startSettledOwner();
  await query(`INSERT INTO platform_settings(key,value) VALUES ('tenant_payment_history',
    jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [staff.orgId]);
  await query(`UPDATE organizations SET feature_flags=feature_flags||'{"tenant_payment_history":true}'::jsonb WHERE id=$1`, [staff.orgId]);
});
test.after(async () => { await clone?.cleanup(); });

async function sent(amount: number, before = 0) {
  const x = await settledHome(), invoice = await bill(x, m.last, ["rent", 20000], ["utility", 1200]);
  if (before) await pays(x, before, m.today);
  await leave(x, m.today);
  const s = await settlement(x);
  await s.take(invoice);
  await s.change(invoice, amount);
  saved(await s.send());
  return { x, invoice, s, change: (next: number | null) => s.correct(() => s.change(invoice, next)) };
}

// The fixture uses whole NT$. Check every cash row, including its source, and the uncapped totals.
async function cash(x: Home, expected: [string, string, number][]) {
  const input = { mode: "range", from: m.today, to: `${m.next}-28`, property: x.property };
  const data = await incomeExpenseLines(staff, input);
  assert.ok(data.state === "ready");
  assert.deepEqual(data.rows.map(r => [r.sourceId, r.itemType, Number(r.amountMinor) / 100]).sort(), expected.sort());
  assert.ok(data.rows.every(r => r.kind === "income"));
  assert.equal(data.totals[0]?.incomeMinor ?? "0", String(expected.reduce((sum, [, , amount]) => sum + amount * 100, 0)));
  const exported = await incomeExpenseExportData(staff, input);
  assert.deepEqual(exported.rows, data.rows);
  return incomeReportCsv(exported, "zh-TW");
}

test("MGT-236: 20,000 settled, 1,200 received, corrected to 19,000, 1,000 received restores rent and its fee", async () => {
  const { x, change } = await sent(20000);
  const first = await pays(x, 1200, m.today);
  await change(19000);
  const second = await pays(x, 1000, m.today);
  assert.deepEqual(await counted(x), { rent: 19000 });
  const calc = await report(x.owner, m.now);
  assert.deepEqual([calc.rent, calc.companyUtility, calc.fee], [2000000, 120000, 200000].map(BigInt));
  const rows = reportChargeRows(calc.payments, null, "zh-TW");
  assert.deepEqual(rows.map(r => [r.line.charge_type, Number(r.received) / 100]).sort(), [["rent", 1000], ["utility", 1200]]);
  assert.deepEqual(await issue(x.owner, m.now), [20000, 1200, 2000, 0, 19200]);
  await cash(x, [[first.paymentId, "utility", 1200], [second.paymentId, "rent", 1000]]);
});

test("MGT-236 / MGT-128-AC8: cash report and CSV show only the 1,200 of electricity", async () => {
  const { x } = await sent(20000);
  await cash(x, []);
  const payment = await pays(x, 1200, m.today);
  const csv = await cash(x, [[payment.paymentId, "utility", 1200]]);
  assert.match(csv.split("\r\n")[1], /,"電費",.*,"1200\.00",/);
});

test("MGT-236-AC12: the next month takes back rent against the new payment and returns the original fee once", async () => {
  const { x, change } = await sent(20000);
  const first = await pays(x, 1200, m.today);
  const issued = await issue(x.owner, m.now);
  assert.deepEqual(issued, [20000, 1200, 2000, 0, 19200]);
  await change(19000);
  const second = await pays(x, 1000, m.today);
  const later = await report(x.owner, m.next);
  assert.equal(later.payments.find(p => p.id === second.paymentId)?.allocations[0].attributed.rent, BigInt(100000));
  assert.deepEqual(later.settled?.map(r => [r.amount_minor, r.fee_back_minor]), [["-100000", "10000"]]);
  assert.deepEqual(later.settledOpen, []);
  assert.deepEqual(await issue(x.owner, m.next), [0, 0, 0, 0, 0]);
  assert.deepEqual(await issue(x.owner, m.now), issued);
  assert.deepEqual(await issue(x.owner, m.third), [0, 0, 0, 0, 0]);
  await cash(x, [[first.paymentId, "utility", 1200], [second.paymentId, "rent", 1000]]);
});

test("MGT-236-AC6: increasing the deduction after cash takes the next part of the bill", async () => {
  const { x, change } = await sent(18000);
  const first = await pays(x, 1000, m.today);
  await change(19500);
  const second = await pays(x, 700, m.today);
  assert.deepEqual(await counted(x), { rent: 19000, utility: 500 });
  assert.deepEqual(await issue(x.owner, m.now), [20000, 1200, 2000, 0, 19200]);
  await cash(x, [[first.paymentId, "rent", 1000], [second.paymentId, "utility", 700]]);
});

test("MGT-236-AC6: after two reductions one receipt covers both reopened rent and the remaining electricity", async () => {
  const { x, change } = await sent(20000);
  const first = await pays(x, 400, m.today);
  await change(19500);
  const middle = await pays(x, 200, m.today);
  await change(19000);
  const last = await pays(x, 1600, m.today);
  const calc = await report(x.owner, m.now);
  const split = calc.payments.find(p => p.id === last.paymentId)!.allocations[0].attributed;
  assert.deepEqual([split.rent, split.utility], [BigInt(80000), BigInt(80000)]);
  assert.deepEqual(await issue(x.owner, m.now), [20000, 1200, 2000, 0, 19200]);
  await cash(x, [[first.paymentId, "utility", 400], [middle.paymentId, "rent", 200], [last.paymentId, "rent", 800], [last.paymentId, "utility", 800]]);
});

test("MGT-236-AC4: a payment before the settlement keeps its rent", async () => {
  const { x } = await sent(19000, 1000);
  const last = await pays(x, 1200, m.today);
  const calc = await report(x.owner, m.now);
  const first = calc.payments.find(p => p.id !== last.paymentId)!;
  assert.equal(first.allocations[0].attributed.rent, BigInt(100000));
  assert.deepEqual(await issue(x.owner, m.now), [20000, 1200, 2000, 0, 19200]);
  await cash(x, [[first.id, "rent", 1000], [last.paymentId, "utility", 1200]]);
});

test("MGT-236: one payment spans two bills, only the first has a deduction", async () => {
  const x = await settledHome(), a = await bill(x, m.last, ["rent", 20000], ["utility", 1200]);
  await bill(x, m.now, ["rent", 3000]);
  await leave(x, m.today);
  const s = await settlement(x);
  await s.take(a); await s.change(a, 20000); saved(await s.send());
  const p = await pays(x, 4200, m.today);
  assert.deepEqual(await issue(x.owner, m.now), [23000, 1200, 2300, 0, 21900]);
  await cash(x, [[p.paymentId, "utility", 1200], [p.paymentId, "rent", 3000]]);
});

test("MGT-236: a voided payment uses no charge, even when the deduction is removed entirely", async () => {
  const { x, change } = await sent(20000);
  const voided = await pays(x, 400, m.today);
  await reversePayment(staff, voided.paymentId, "Synthetic reversal");
  const first = await pays(x, 1200, m.today);
  await change(null);
  const second = await pays(x, 20000, m.today);
  assert.deepEqual(await counted(x), {});
  assert.deepEqual(await issue(x.owner, m.now), [20000, 1200, 2000, 0, 19200]);
  await cash(x, [[first.paymentId, "utility", 1200], [second.paymentId, "rent", 20000]]);
});

// MGT-236-AC4/AC6/AC12. Whole NT$, company collects, fee 10% of rent.
// A void here is a sent correction removing the bill, followed by a fresh add_bill.
async function balance(invoice: string, open: number) {
  const row = await one<{ total: string; balance: string }>(
    "SELECT total_minor::text AS total, balance_minor::text AS balance FROM invoices WHERE org_id=$1 AND id=$2", [staff.orgId, invoice]);
  assert.equal(Number(row.balance) / 100, open);
  return Number(row.total) / 100;
}

async function figures(x: Home, month: string, expected: number[]) {
  const c = await report(x.owner, month);
  assert.deepEqual([c.rent, c.companyUtility, c.fee, c.companyOther].map(n => Number(n) / 100), [...expected, 0]);
  return c;
}

for (const issued of [false, true]) {
  for (const action of ["raise", "lower", "lower and restore", "void and re-add"] as const) {
    test(`MGT-236: ${action} after 1,200 cash, ${issued ? "with" : "without"} an issued report`, async () => {
      const raise = action === "raise", remove = action === "void and re-add";
      const { x, invoice, s, change } = await sent(raise ? 10000 : 20000);
      const payment = await pays(x, 1200, m.today);
      const received: [string, string, number][] = [[payment.paymentId, raise ? "rent" : "utility", 1200]];
      await balance(invoice, raise ? 10000 : 0);
      const original = raise ? [11200, 0, 1120, 0, 10080] : [20000, 1200, 2000, 0, 19200];
      if (issued) {
        await figures(x, m.now, original.slice(0, 3));
        assert.deepEqual(await issue(x.owner, m.now), original);
      }

      const month = issued ? m.next : m.now;
      if (raise) {
        // 10,000 + 1,200 used rent. The increase takes 8,800 rent and 1,200 electricity.
        await change(20000);
        assert.deepEqual(await counted(x), { rent: 18800, utility: 1200 });
      } else {
        // The 1,200 stays on electricity. Removing rent reopens 1,000 or all 20,000.
        await change(remove ? null : 19000);
        await balance(invoice, remove ? 20000 : 1000);
        assert.deepEqual(await counted(x), remove ? {} : { rent: 19000 });
        await cash(x, received);
        if (issued) {
          const waiting = await figures(x, month, [0, 0, 0]);
          assert.deepEqual(waiting.settledOpen?.map(r => [r.rent, r.net]),
            remove ? [["2000000", "1800000"]] : [["100000", "90000"]]);
        } else {
          await figures(x, month, remove ? [0, 1200, 0] : [19000, 1200, 1900]);
        }
        if (action === "lower") {
          const last = await pays(x, 1000, m.today);
          received.push([last.paymentId, "rent", 1000]);
        } else if (remove) {
          await s.correct(() => s.take(invoice));
        } else {
          await change(20000);
        }
        assert.deepEqual(await counted(x), { rent: action === "lower" ? 19000 : 20000 });
      }

      const total = await balance(invoice, 0);
      assert.equal(total, 21200);
      await cash(x, received);
      const expected = !issued ? [20000, 1200, 2000, 0, 19200] : raise ? [8800, 1200, 880, 0, 9120] : [0, 0, 0, 0, 0];
      const final = await figures(x, month, expected.slice(0, 3));
      assert.deepEqual(final.settledOpen, []);
      if (issued) {
        // A net zero must really offset the earlier rent and its fee, exactly once.
        const entries = final.settled?.map(r => [r.kind, Number(r.amount_minor) / 100, Number(r.fee_back_minor) / 100]);
        const back = remove ? ["rent", -20000, 2000] : ["rent", -1000, 100];
        assert.deepEqual(entries, raise ? [["rent", 8800, 0], ["utility", 1200, 0]]
          : action === "lower" ? [back] : [["rent", remove ? 20000 : 1000, 0], back]);
      }
      const later = await issue(x.owner, month);
      assert.deepEqual(later, expected);
      const earlier = issued ? await issue(x.owner, m.now) : [0, 0];
      if (issued) assert.deepEqual(earlier, original, "the issued report stays as sent");
      assert.equal(earlier[0] + earlier[1] + later[0] + later[1], total);
      if (issued) assert.deepEqual(await issue(x.owner, m.third), [0, 0, 0, 0, 0]);
    });
  }
}

test("MGT-236-AC3a: a removed deduction reopens rent even when cash alone exceeds the rent", async () => {
  const x = await settledHome({ fee: { kind: "fixed", amount: "1000" } });
  const invoice = await bill(x, m.last, ["rent", 1000], ["utility", 1200]);
  await leave(x, m.today);
  const s = await settlement(x);
  await s.take(invoice); await s.change(invoice, 1000); saved(await s.send());
  await pays(x, 1200, m.today);
  saved(await s.edit({ op: "begin_correction" }));
  await s.change(invoice, null);
  assert.equal((await raw(x)).ownerReport?.openRent, true);
  saved(await s.send());
  await balance(invoice, 1000);
  // MGT-228-AC8: the fixed fee is waiting for the reopened rent.
  const c = await report(x.owner, m.now);
  const preview = await tx(staff.userId, client => previewLeft(client, c), { orgId: staff.orgId, environment: "live" });
  assert.equal(preview.rent, BigInt(100000));
});

// Spec-Change: MGT-236-AC4. Add-ons and late fees precede electricity on every bill.
test("MGT-236-AC6: an increase skips the add-on already paid", async () => {
  const x = await settledHome(), invoice = await bill(x, m.last, ["rent", 20000], ["add_on", 500], ["utility", 1200]);
  await leave(x, m.today);
  const s = await settlement(x);
  await s.take(invoice); await s.change(invoice, 20000); saved(await s.send());
  const first = await pays(x, 800, m.today);
  await s.correct(() => s.change(invoice, 20500));
  // The receipt took the 500 add-on and 300 electricity. The increase takes another 500 electricity.
  assert.deepEqual(await counted(x), { rent: 20000, utility: 500 });
  const last = await pays(x, 400, m.today);
  const total = await balance(invoice, 0);
  const c = await report(x.owner, m.now);
  assert.deepEqual([c.rent, c.companyUtility, c.companyOther, c.fee].map(n => Number(n) / 100), [20000, 1200, 500, 2000]);
  assert.equal(Number(c.rent + c.companyUtility + c.companyOther) / 100, total);
  await cash(x, [[first.paymentId, "add_on", 500], [first.paymentId, "utility", 300], [last.paymentId, "utility", 400]]);
});

test("MGT-236: undo and reapply preserve a restored share, function rights and the issued amounts", async () => {
  const withdrawn = await sent(20000);
  await withdrawn.change(null);
  const { x, invoice, change } = await sent(20000);
  await pays(x, 1200, m.today);
  await change(19000); await change(20000);
  assert.deepEqual(await issue(x.owner, m.now), [20000, 1200, 2000, 0, 19200]);
  const name = "20261231235890_deposit_share_after_correction.sql";
  const sql = (folder: string) => readFileSync(`${folder}/${name}`, "utf8").replace(/^(BEGIN|COMMIT);$/gm, "");
  await withClient(async db => {
    const replaced = Array.from(sql("supabase/migrations").matchAll(/CREATE OR REPLACE FUNCTION app\.(\w+)\(/gi), m => m[1]);
    const rights = async () => (await db.query(`SELECT oid, proname, proowner, proacl::text, prosecdef, proconfig, provolatile
      FROM pg_proc WHERE pronamespace='app'::regnamespace AND proname=ANY($1::text[]) ORDER BY oid`, [replaced])).rows;
    const share = async () => (await db.query(`SELECT app.b011_bill_share(x) AS parts
      FROM app.deposit_settlement_lines x JOIN app.deposit_settlement_records h ON h.id=x.settlement_id AND h.sent_version=x.version_no
      WHERE x.org_id=$1 AND x.source_invoice_id=$2 AND x.removed_at IS NULL`, [staff.orgId, invoice])).rows;
    const before = await rights(), kept = await share();
    assert.deepEqual(before.map(r => r.proname).sort(), replaced.sort());
    assert.equal(before.find(r => r.proname === "b011_bill_share").prosecdef, true);
    assert.deepEqual(kept, [{ parts: [{ kind: "rent", amount: "1900000" }, { kind: "rent", amount: "100000" }] }]);
    await db.query("BEGIN");
    try {
      for (const folder of ["scripts/rollback", "supabase/migrations"]) {
        await db.query(sql(folder));
        assert.deepEqual(await rights(), before);
        assert.deepEqual(await share(), kept);
      }
      const leaked = await db.query(`SELECT proname FROM pg_proc WHERE oid IN (
          'app.b011_bill_lines(uuid,uuid)'::regprocedure,
          'app.b011_bill_cash(uuid,uuid,timestamptz)'::regprocedure,
          'app.b011_bill_share(app.deposit_settlement_lines)'::regprocedure)
        AND (has_function_privilege('anon',oid,'EXECUTE') OR has_function_privilege('authenticated',oid,'EXECUTE')
          OR has_function_privilege('service_role',oid,'EXECUTE'))`);
      assert.deepEqual(leaked.rows, []);
      const roles = await db.query(`SELECT proname, has_function_privilege('anon',oid,'EXECUTE') AS anon,
          has_function_privilege('authenticated',oid,'EXECUTE') AS authenticated,
          has_function_privilege('service_role',oid,'EXECUTE') AS service
        FROM pg_proc WHERE oid IN ('app.b011_bill_history(uuid,uuid,timestamptz,jsonb)'::regprocedure,
          'app.b011_income_parts(uuid,uuid)'::regprocedure) ORDER BY proname`);
      assert.deepEqual(roles.rows, [
        { proname: "b011_bill_history", anon: false, authenticated: false, service: true },
        { proname: "b011_income_parts", anon: false, authenticated: true, service: true },
      ]);
      const marker = await db.query("SELECT has_sent_deduction, deposit_settled_minor::text AS held FROM invoices WHERE id=$1", [withdrawn.invoice]);
      assert.deepEqual(marker.rows, [{ has_sent_deduction: true, held: "0" }]);
      await assert.rejects(db.query(sql("supabase/migrations")), /differs from the reviewed text/);
    } finally { await db.query("ROLLBACK"); }
  });
  assert.deepEqual(await issue(x.owner, m.now), [20000, 1200, 2000, 0, 19200]);
});

test("MGT-236: removal before the first payment leaves the add-on ahead of electricity", async () => {
  const x = await settledHome(), invoice = await bill(x, m.last, ["add_on", 500], ["utility", 1000]);
  await leave(x, m.today);
  const s = await settlement(x);
  // Only a sent deduction marks a bill, and only its own bill: the lease's other bills and a draft change nothing.
  const marked = async () => (await query<{ id: string }>("SELECT id::text FROM invoices WHERE has_sent_deduction AND lease_id=(SELECT lease_id FROM invoices WHERE id=$1)", [invoice])).rows.map(r => r.id);
  await s.take(invoice); assert.deepEqual(await marked(), []);
  saved(await s.send()); assert.deepEqual(await marked(), [invoice]);
  await s.correct(() => s.change(invoice, null));
  const first = await pays(x, 1000, m.today);
  await balance(invoice, 500);
  const c = await report(x.owner, m.now);
  assert.deepEqual([c.rent, c.companyUtility, c.companyOther, c.fee].map(n => Number(n) / 100), [0, 500, 500, 0]);
  await cash(x, [[first.paymentId, "add_on", 500], [first.paymentId, "utility", 500]]);
  await s.correct(() => s.take(invoice));
  assert.deepEqual(await counted(x), { utility: 500 });
  await balance(invoice, 0);
  await cash(x, [[first.paymentId, "add_on", 500], [first.paymentId, "utility", 500]]);
});

// MGT-236-AC4/AC5/AC6/AC12. Whole NT$, company-held deposit, 10% of rent.
type Pair = [rent: number, electricity: number];
type BillState = [deduction: Pair, paid: Pair, open: Pair];
type OwnerAmounts = [rent: number, electricity: number, fee: number, net: number];
type Recovery = [rentCounted: number, takenBack: number, stillDue: number, feeReturned: number];
type Step =
  | [action: "deduct" | "receive" | "lower to" | "raise to" | "other tenant pays" | "void" | "deduct again", amount: number, ...BillState]
  | ["issue", owner: OwnerAmounts, income: Pair, recovery?: Recovery];

// Read the sent pieces and the database's placement of cash independently.
// The invoice stores only totals, so also reconcile each pair to its column.
async function checkBill(invoice: string, expected: BillState, where: string) {
  const { rows } = await query<{ kind: string; capacity: string; paid: string; deducted: string;
    has_sent_deduction: boolean; deposit_settled_minor: string; paid_minor: string; balance_minor: string }>(`
    SELECT b.kind, b.capacity, b.paid, i.has_sent_deduction, i.deposit_settled_minor, i.paid_minor, i.balance_minor,
      coalesce((SELECT sum((e.piece->>'amount')::bigint) FROM jsonb_array_elements(x.owner_share) AS e(piece)
                WHERE e.piece->>'kind'=b.kind), 0) AS deducted
    FROM invoices i CROSS JOIN LATERAL app.b011_bill_cash(i.org_id,i.id,'infinity') b
    LEFT JOIN app.deposit_settlement_records h ON h.org_id=i.org_id AND h.lease_id=i.lease_id AND h.sent_version>0
    LEFT JOIN app.deposit_settlement_lines x ON x.org_id=i.org_id AND x.settlement_id=h.id
      AND x.version_no=h.sent_version AND x.source_invoice_id=i.id AND x.removed_at IS NULL
    WHERE i.org_id=$1 AND i.id=$2 AND b.kind IN ('rent','utility') ORDER BY b.kind`, [staff.orgId, invoice]);
  assert.deepEqual(rows.map(r => r.kind), ["rent", "utility"], where);
  const deducted = rows.map(r => Number(r.deducted) / 100), paid = rows.map(r => Number(r.paid) / 100);
  const open = rows.map((r, i) => Number(r.capacity) / 100 - deducted[i] - paid[i]);
  assert.deepEqual([deducted, paid, open], expected, where);
  const { deposit_settled_minor, paid_minor, balance_minor } = rows[0];
  assert.deepEqual([deposit_settled_minor, paid_minor, balance_minor].map(n => Number(n) / 100),
    expected.map(([rent, electricity]) => rent + electricity), where);
  // MGT-195-AC1: the confirmation panel lists everything the bill still asks for.
  // Preview a payment of the balance without actually recording a receipt.
  if (Number(balance_minor) > 0) {
    const plan = await tx(staff.userId, client => confirmPlanOn(client, staff.orgId,
      { id: invoice, amount_minor: balance_minor }, [{ id: invoice, balance_minor, has_sent_deduction: rows[0].has_sent_deduction }]),
      { orgId: staff.orgId, environment: staff.environment });
    assert.ok(plan, where);
    assert.deepEqual(["rent", "utility"].map(kind => plan.bills[0].items.reduce((sum, item) =>
      sum + (item.chargeType === kind ? item.amountMinor / 100 : 0), 0)), expected[2], `${where} confirmation preview`);
  }
}

async function checkIncome(x: Home, first: string, last: string, expected: Pair) {
  const data = await incomeExpenseLines(staff, { mode: "range", property: x.property,
    from: `${first}-01`, to: incomeReportPeriod({ month: last }, m.today).end });
  assert.ok(data.state === "ready");
  assert.equal(data.nextCursor, null);
  assert.ok(data.rows.every(r => r.kind === "income" && (r.itemType === "rent" || r.itemType === "utility")));
  assert.equal(Number(data.totals[0]?.incomeMinor ?? 0) / 100, expected[0] + expected[1]);
  assert.deepEqual(["rent", "utility"].map(kind => data.rows.reduce((sum, r) =>
    sum + (r.itemType === kind ? Number(r.amountMinor) / 100 : 0), 0)), expected, `income ${first} to ${last}`);
}

// Read the actual period net (the change in the owner's balance) and the
// immutable detail, which distinguishes electricity from other income.
type IssuedReport = { id: string; month: string; rent: string; other: string; fee: string; net: string;
  detail: ReturnType<typeof buildStatementDetail> };
async function issuedReports(x: Home) {
  return (await query<IssuedReport>(`
    SELECT s.id, to_char(s.period_start,'YYYY-MM') AS month, s.rent_received_minor AS rent,
      s.other_income_minor AS other, s.management_fee_minor AS fee,
      s.closing_balance_minor - s.opening_balance_minor AS net, d.detail
    FROM owner_statements s JOIN app.owner_statement_details d
      ON d.org_id=s.org_id AND d.statement_id=s.id AND d.version_id IS NULL
    WHERE s.org_id=$1 AND s.owner_contact_id=$2 AND s.status='issued' ORDER BY s.period_start`,
  [staff.orgId, x.owner])).rows;
}

function ownerAmounts(row: IssuedReport): OwnerAmounts {
  const { rent, other, fee, net, detail } = row;
  const electricity = detail.receipts.reduce((sum, r) => sum + Number(r.utility), 0)
    + (detail.settled ?? []).reduce((sum, r) => sum + (r.kind === "utility" ? Number(r.amount_minor) : 0), 0);
  assert.equal(Number(other), electricity, row.month);
  return [Number(rent) / 100, electricity / 100, Number(fee) / 100, Number(net) / 100];
}

function recoveryAmounts({ detail }: IssuedReport): Recovery {
  const back = (detail.settled ?? []).filter(r => r.from_earlier);
  const gross = detail.lines.reduce((sum, line) => sum + (line.line_type === "rent" ? Math.max(0, Number(line.amount)) : 0), 0);
  const taken = back.reduce((sum, r) => sum - Number(r.amount_minor), 0);
  const fee = back.reduce((sum, r) => sum + Number(r.fee_back_minor), 0);
  const due = (detail.settledOpen ?? []).reduce((sum, r) => sum + Number(r.rent), 0);
  return [gross / 100, taken / 100, due / 100, fee / 100];
}

function handCase(name: string, steps: Step[], total?: [OwnerAmounts, Pair]) {
  test(`MGT-236-AC4/AC5/AC6/AC12 by hand ${name}`, async () => {
    const x = await settledHome({ deposit: 22000 }), invoice = await bill(x, m.last, ["rent", 20000], ["utility", 1200]);
    await leave(x, m.today);
    const s = await settlement(x);
    let state: BillState = [[0, 0], [0, 0], [20000, 1200]];
    let issued: IssuedReport[] = [];
    const tenant = await tenantFor(x);
    await checkBill(invoice, state, "initial bill");
    await checkPages(x, tenant, state, "initial bill");
    for (const [i, step] of steps.entries()) {
      const where = `case ${name}, step ${i + 1} (${step[0]})`;
      if (step[0] === "issue") {
        const [, owner, income, recovery] = step, month = [m.now, m.next, m.third][issued.length];
        const { statementId } = await generateStatement(staff, { ownerContactId: x.owner, month });
        const reports = await issuedReports(x), row = reports.at(-1)!;
        assert.deepEqual(reports.slice(0, -1), issued, where);
        assert.deepEqual([row.id, row.month], [statementId, month], where);
        assert.deepEqual(ownerAmounts(row), owner, where);
        if (recovery) assert.deepEqual(recoveryAmounts(row), recovery, where);
        await checkIncome(x, month, month, income);
        issued = reports;
      } else {
        const [action, amount, deduction, paid, open] = step;
        state = [deduction, paid, open];
        if (action === "receive") {
          // An already issued month stays closed even when the receipt is dated its first day.
          const payment = await pays(x, amount, issued.length ? `${m.now}-01` : m.today);
          if (issued.length) {
            assert.ok("reportMonth" in payment, where);
            assert.equal(payment.reportMonth, [m.next, m.third][issued.length - 1], where);
          }
        } else if (action === "other tenant pays") {
          const other = await settledHome({ owner: x.owner, property: x.property, deposit: 0 });
          await bill(other, m.now, ["rent", amount]);
          await pays(other, amount, m.today);
        } else if (action === "deduct" || action === "deduct again") {
          const add = async () => { await s.take(invoice); await s.change(invoice, amount); };
          if (action === "deduct again") await s.correct(add);
          else { await add(); saved(await s.send()); }
        } else {
          // A void sends a version without the bill. Re-adding it creates a fresh line.
          await s.correct(() => s.change(invoice, action === "void" ? null : amount));
        }
        if (issued.length) assert.deepEqual(await issuedReports(x), issued, where);
      }
      await checkBill(invoice, state, where);
      await checkPages(x, tenant, state, where);
    }
    if (total) {
      const amounts = issued.map(ownerAmounts);
      assert.deepEqual(total[0].map((_, i) => amounts.reduce((sum, row) => sum + row[i], 0)), total[0]);
      await checkIncome(x, m.now, issued.at(-1)!.month, total[1]);
    }
  });
}

// Movement rows give the action, amount, deduction, cash and open balance.
// Issue rows give [rent, electricity, fee, net], income and, for AC12,
// [rent before recovery, rent taken back, rent still due, fee returned].
handCase("1", [
  ["deduct", 20000, [20000, 0], [0, 0], [0, 1200]],
  ["receive", 1200, [20000, 0], [0, 1200], [0, 0]],
  ["issue", [20000, 1200, 2000, 19200], [0, 1200]],
]);

handCase("2", [
  ["deduct", 20000, [20000, 0], [0, 0], [0, 1200]],
  ["receive", 1200, [20000, 0], [0, 1200], [0, 0]],
  ["lower to", 19000, [19000, 0], [0, 1200], [1000, 0]],
  ["receive", 1000, [19000, 0], [1000, 1200], [0, 0]],
  ["issue", [20000, 1200, 2000, 19200], [1000, 1200]],
]);

handCase("3", [
  ["deduct", 10000, [10000, 0], [0, 0], [10000, 1200]],
  ["receive", 5000, [10000, 0], [5000, 0], [5000, 1200]],
  ["raise to", 16200, [15000, 1200], [5000, 0], [0, 0]],
  ["issue", [20000, 1200, 2000, 19200], [5000, 0]],
]);

handCase("4", [
  ["deduct", 20000, [20000, 0], [0, 0], [0, 1200]],
  ["receive", 1200, [20000, 0], [0, 1200], [0, 0]],
  ["lower to", 19000, [19000, 0], [0, 1200], [1000, 0]],
  ["raise to", 20000, [20000, 0], [0, 1200], [0, 0]],
  ["issue", [20000, 1200, 2000, 19200], [0, 1200]],
]);

handCase("5", [
  ["deduct", 20000, [20000, 0], [0, 0], [0, 1200]],
  ["receive", 700, [20000, 0], [0, 700], [0, 500]],
  ["lower to", 15000, [15000, 0], [0, 700], [5000, 500]],
  ["receive", 2000, [15000, 0], [2000, 700], [3000, 500]],
  ["raise to", 18500, [18000, 500], [2000, 700], [0, 0]],
  ["issue", [20000, 1200, 2000, 19200], [2000, 700]],
]);

handCase("6", [
  ["receive", 6000, [0, 0], [6000, 0], [14000, 1200]],
  ["deduct", 15200, [14000, 1200], [6000, 0], [0, 0]],
  ["issue", [20000, 1200, 2000, 19200], [6000, 0]],
]);

handCase("7", [
  ["deduct", 20000, [20000, 0], [0, 0], [0, 1200]],
  ["receive", 1200, [20000, 0], [0, 1200], [0, 0]],
  ["void", 0, [0, 0], [0, 1200], [20000, 0]],
  ["receive", 5000, [0, 0], [5000, 1200], [15000, 0]],
  ["deduct again", 15000, [15000, 0], [5000, 1200], [0, 0]],
  ["issue", [20000, 1200, 2000, 19200], [5000, 1200]],
]);

handCase("8", [
  ["deduct", 20000, [20000, 0], [0, 0], [0, 1200]],
  ["receive", 1200, [20000, 0], [0, 1200], [0, 0]],
  ["issue", [20000, 1200, 2000, 19200], [0, 1200]],
  ["lower to", 19000, [19000, 0], [0, 1200], [1000, 0]],
  ["receive", 1000, [19000, 0], [1000, 1200], [0, 0]],
  ["issue", [0, 0, 0, 0], [1000, 0], [1000, 1000, 0, 100]],
], [[20000, 1200, 2000, 19200], [1000, 1200]]);

handCase("9a", [
  ["deduct", 20000, [20000, 0], [0, 0], [0, 1200]],
  ["receive", 1200, [20000, 0], [0, 1200], [0, 0]],
  ["issue", [20000, 1200, 2000, 19200], [0, 1200], [20000, 0, 0, 0]],
  ["lower to", 19000, [19000, 0], [0, 1200], [1000, 0]],
  ["issue", [0, 0, 0, 0], [0, 0], [0, 0, 1000, 0]],
  ["receive", 1000, [19000, 0], [1000, 1200], [0, 0]],
  ["issue", [0, 0, 0, 0], [1000, 0], [1000, 1000, 0, 100]],
], [[20000, 1200, 2000, 19200], [1000, 1200]]);

handCase("9b", [
  ["deduct", 20000, [20000, 0], [0, 0], [0, 1200]],
  ["receive", 1200, [20000, 0], [0, 1200], [0, 0]],
  ["issue", [20000, 1200, 2000, 19200], [0, 1200], [20000, 0, 0, 0]],
  ["lower to", 19000, [19000, 0], [0, 1200], [1000, 0]],
  ["other tenant pays", 5000, [19000, 0], [0, 1200], [1000, 0]],
  ["issue", [4000, 0, 400, 3600], [5000, 0], [5000, 1000, 0, 100]],
  ["receive", 1000, [19000, 0], [1000, 1200], [0, 0]],
  ["issue", [1000, 0, 100, 900], [1000, 0], [1000, 0, 0, 0]],
], [[25000, 1200, 2500, 23700], [6000, 1200]]);

handCase("10", [
  ["deduct", 21200, [20000, 1200], [0, 0], [0, 0]],
  ["lower to", 19500, [19500, 0], [0, 0], [500, 1200]],
  ["receive", 1000, [19500, 0], [500, 500], [0, 700]],
  ["raise to", 20200, [19500, 700], [500, 500], [0, 0]],
  ["issue", [20000, 1200, 2000, 19200], [500, 500]],
]);

handCase("11", [
  ["deduct", 8000, [8000, 0], [0, 0], [12000, 1200]],
  ["receive", 6000, [8000, 0], [6000, 0], [6000, 1200]],
  ["raise to", 14500, [14000, 500], [6000, 0], [0, 700]],
  ["raise to", 15200, [14000, 1200], [6000, 0], [0, 0]],
  ["lower to", 13000, [13000, 0], [6000, 0], [1000, 1200]],
  ["receive", 2200, [13000, 0], [7000, 1200], [0, 0]],
  ["issue", [20000, 1200, 2000, 19200], [7000, 1200]],
]);

// MGT-236-AC5/AC6 (CoS 2026-12-25): the moment a payment is confirmed decides what it fills, not the date on the receipt.
// The tenant paid before the settlement was sent and reports it afterwards. (While a reported payment waits, a deduction for its bill can't be sent.)
async function reportedBefore(amount: number) {
  const x = await settledHome({ deposit: 22000 }), invoice = await bill(x, m.last, ["rent", 20000], ["utility", 1200]);
  await leave(x, m.today);
  const s = await settlement(x);
  await s.take(invoice); await s.change(invoice, 20000); saved(await s.send());
  const reported = (await query<{ id: string }>(`
    INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source,submitted_by)
    VALUES($1,$2,$3,'TWD',$4,$5::date-2,'bank_transfer','submitted','tenant_portal',$6) RETURNING id::text`,
  [staff.orgId, x.property, x.lease, amount * 100, m.today, staff.userId])).rows[0].id;
  await checkBill(invoice, [[20000, 0], [0, 0], [0, 1200]], "sent, the receipt isn't confirmed yet");
  return { x, invoice, reported };
}
const received = async (x: Home, expected: [string, string, number][]) => {
  const data = await incomeExpenseLines(staff, { mode: "range", from: `${m.last}-01`, to: `${m.next}-28`, property: x.property });
  assert.ok(data.state === "ready");
  assert.deepEqual(data.rows.map(r => [r.sourceId, r.itemType, Number(r.amountMinor) / 100]), expected);
};

test("MGT-236-AC6: a receipt dated before the settlement and confirmed after it fills what the deduction left open", async () => {
  const { x, invoice, reported } = await reportedBefore(700);
  await confirmPayment(staff, reported);
  await checkBill(invoice, [[20000, 0], [0, 700], [0, 500]], "confirmed");
  assert.deepEqual(await counted(x), { rent: 20000 });
  await received(x, [[reported, "utility", 700]]);
});

test("MGT-236-AC6: such a receipt above what is open is refused like any other payment that is too high, and changes nothing", async () => {
  const { x, invoice, reported } = await reportedBefore(2000);
  await assert.rejects(confirmPayment(staff, reported), { message: "errors.amountTooHigh" });
  await checkBill(invoice, [[20000, 0], [0, 0], [0, 1200]], "refused");
  assert.equal((await query<{ status: string }>("SELECT status::text FROM payments WHERE id=$1", [reported])).rows[0].status, "submitted");
  assert.deepEqual(await counted(x), { rent: 20000 });
  await received(x, []);
  // The same answer without any settlement: a bill of 1,200 and a payment of 2,000.
  const plain = await settledHome({ deposit: 0 });
  await bill(plain, m.last, ["utility", 1200]);
  await assert.rejects(pays(plain, 2000, m.today), { message: "errors.amountTooHigh" });
});

async function tenantFor(x: Home): Promise<Session> {
  const userId = randomUUID(), sessionId = randomUUID(), consent = buildStoredConsent("signup");
  await query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [userId, `${userId}@example.invalid`]);
  await query("INSERT INTO profiles(id,display_name) VALUES($1,'Synthetic') ON CONFLICT(id) DO NOTHING", [userId]);
  await query("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 day')", [sessionId, userId, randomUUID()]);
  await query("INSERT INTO consents(user_id,accepted_at,terms_version,privacy_version,source) VALUES($1,$2,$3,$4,$5)",
    [userId, consent.accepted_at, consent.terms_version, consent.privacy_version, consent.source]);
  await query("UPDATE contacts SET user_id=$1 WHERE org_id=$2 AND id=$3", [userId, staff.orgId, x.tenant]);
  return { ...staff, userId, sessionId, consent, kind: "tenant", role: null, leaseId: x.lease };
}

async function checkPages(x: Home, tenant: Session, [held, , open]: BillState, where: string) {
  const bill = await tenantLeaseMoney(tenant, x.lease), lease = await leaseDetail(staff, x.lease);
  const history = await tenantPaymentHistory(tenant, x.lease, { view: "ended" });
  assert.ok(bill && lease && history.state === "ready", where);
  const due = open[0] + open[1];
  assert.deepEqual([bill.rentLines, bill.utilityLines].map(lines => lines.reduce((s, l) => s + Number(l.amount) / 100, 0)), open, where);
  assert.deepEqual([bill.dueMinor, lease.dueMinor, history.bill.balanceMinor].map(n => n / 100), [due, due, due], where);
  // AC13 shows gross outstanding charges less the explicit offset. A closed bill has no rows.
  const amount = (kind: string) => history.bill.lines.filter(l => l.chargeType === kind).reduce((s, l) => s + l.amountMinor / 100, 0);
  assert.deepEqual([amount("rent"), amount("utility")], due ? [open[0] + held[0], open[1] + held[1]] : [0, 0], where);
  assert.deepEqual(history.bill.lines.filter(l => l.amountMinor < 0).map(l => l.amountMinor / 100),
    due && held[0] + held[1] ? [-held[0] - held[1]] : [], where);
}

for (const late of [true, false]) {
  test(late ? "MGT-236-AC4 1a: the first deduction preserves the issued month's backdated rent"
    : "MGT-236-AC4 1b: the issued add-on remains ahead of electricity", async () => {
    const x = await settledHome();
    const invoice = await bill(x, m.last, ["rent", 20000], ["utility", 1200], [late ? "late_fee" : "add_on", 500]);
    // The two confirmations are in A, B order. B has the earlier report turn.
    const a = late ? await pays(x, 1200, `${m.now}-02`) : null;
    const b = await pays(x, late ? 20000 : 20500, `${m.last}-28`);
    const earlier = late ? [20000, 0, 2000, 0, 18000] : [20000, 500, 2000, 0, 18500];
    assert.deepEqual(await issue(x.owner, m.last), earlier);
    const issued = await issuedReports(x);
    const income = () => incomeExpenseLines(staff, { month: m.last, property: x.property });
    const before = await income();
    assert.ok(before.state === "ready");
    assert.deepEqual(before.rows.map(r => [r.sourceId, r.itemType, Number(r.amountMinor) / 100]).sort(),
      (late ? [[b.paymentId, "rent", 20000]] : [[b.paymentId, "rent", 20000], [b.paymentId, "add_on", 500]]).sort());
    await leave(x, m.today);
    const s = await settlement(x);
    await s.take(invoice); saved(await s.send());
    assert.deepEqual(await counted(x), late ? { utility: 500 } : { utility: 1200 });
    assert.deepEqual(await income(), before);
    const c = await report(x.owner, m.now);
    if (a) {
      await cashForMonth(x, m.now, [[a.paymentId, "late_fee", 500], [a.paymentId, "utility", 700]]);
      assert.deepEqual(reportChargeRows(c.payments, null, "en").map(r => [r.line.charge_type, Number(r.received) / 100]).sort(),
        [["late_fee", 500], ["utility", 700]]);
    }
    assert.deepEqual([c.rent, c.companyUtility, c.companyOther, c.fee].map(n => Number(n) / 100), [0, 1200, late ? 500 : 0, 0]);
    assert.deepEqual(await issue(x.owner, m.now), late ? [0, 1700, 0, 0, 1700] : [0, 1200, 0, 0, 1200]);
    assert.deepEqual((await issuedReports(x)).slice(0, 1), issued);
  });
}

async function cashForMonth(x: Home, month: string, expected: [string, string, number][]) {
  const data = await incomeExpenseLines(staff, { month, property: x.property });
  assert.ok(data.state === "ready");
  assert.deepEqual(data.rows.map(r => [r.sourceId, r.itemType, Number(r.amountMinor) / 100]).sort(), expected.sort());
}

test("MGT-236-AC4 2: reversing the earlier rent leaves the stored power share intact", async () => {
  const { x, invoice } = await sent(16200, 5000);
  const first = (await report(x.owner, m.now)).payments.find(p => !p.is_deposit)!;
  await reversePayment(staff, first.id, "Synthetic reversal");
  const state: BillState = [[15000, 1200], [0, 0], [5000, 0]];
  await checkBill(invoice, state, "after reversal");
  await checkPages(x, await tenantFor(x), state, "after reversal");
  const next = await pays(x, 5000, m.today);
  await cash(x, [[next.paymentId, "rent", 5000]]);
  await checkBill(invoice, [[15000, 1200], [5000, 0], [0, 0]], "paid again");
  await figures(x, m.now, [20000, 1200, 2000]);
});

test("MGT-236-AC6 3: the 1000 reopened on the tenant and lease pages is rent", async () => {
  const { x, invoice, change } = await sent(20000);
  await pays(x, 1200, m.today);
  await change(19000);
  const tenant = await tenantFor(x);
  await checkPages(x, tenant, [[19000, 0], [0, 1200], [1000, 0]], "lowered");
  for (const expression of ["app.b011_income_parts($1,$2)", "app.b011_bill_history($1,$2,'infinity','{}')"]) {
    await assert.rejects(tx(tenant.userId, client => client.query(`SELECT ${expression}`, [tenant.orgId, invoice]),
      { orgId: tenant.orgId, environment: tenant.environment }), error => dbCodeOf(error) === "42501");
  }
});

test("MGT-236: income totals, both pages and export use the same 51 cash portions after a cut", async () => {
  const x = await settledHome();
  const invoice = await bill(x, m.last, ["rent", 20000], ...Array.from({ length: 51 }, (): ["utility", number] => ["utility", 10]));
  await leave(x, m.today);
  const s = await settlement(x);
  await s.take(invoice); await s.change(invoice, 20000); saved(await s.send());
  const receipt = await pays(x, 510, m.today);
  await s.correct(() => s.change(invoice, 19000));
  const input = { month: m.now, property: x.property };
  const first = await incomeExpenseLines(staff, input);
  assert.ok(first.state === "ready" && first.nextCursor);
  const second = await incomeExpenseLines(staff, { ...input, cursor: first.nextCursor });
  assert.ok(second.state === "ready");
  assert.deepEqual([first.rows.length, second.rows.length, second.nextCursor], [50, 1, null]);
  const exported = await incomeExpenseExportData(staff, input);
  for (const page of [first, second, exported]) {
    assert.deepEqual([page.count, Number(page.totals[0].incomeMinor) / 100], [51, 510]);
  }
  assert.deepEqual([...first.rows, ...second.rows], exported.rows);
  assert.equal(new Set(exported.rows.map(r => r.key)).size, 51);
  assert.ok(exported.rows.every(r => r.sourceId === receipt.paymentId && r.itemType === "utility" && Number(r.amountMinor) / 100 === 10));
});

test("MGT-236-AC4: add-on and late fee both precede electricity", async () => {
  const x = await settledHome(), invoice = await bill(x, m.last, ["utility", 1200], ["late_fee", 500], ["add_on", 500], ["rent", 20000]);
  await leave(x, m.today);
  const s = await settlement(x);
  // 20500 takes 20000 rent and 500 add-on. The 700 pays 500 late fee and 200 power.
  // Cutting 300 reopens the add-on last filled, so the final 1300 pays 300 add-on and 1000 power.
  await s.take(invoice); await s.change(invoice, 20500); saved(await s.send());
  assert.deepEqual(await counted(x), { rent: 20000, other: 500 });
  const first = await pays(x, 700, m.today);
  await s.correct(() => s.change(invoice, 20200));
  assert.deepEqual(await counted(x), { rent: 20000, other: 200 });
  const last = await pays(x, 1300, m.today);
  await cash(x, [[first.paymentId, "late_fee", 500], [first.paymentId, "utility", 200],
    [last.paymentId, "add_on", 300], [last.paymentId, "utility", 1000]]);
  const c = await report(x.owner, m.now);
  assert.deepEqual([c.rent, c.companyOther, c.companyUtility, c.fee].map(n => Number(n) / 100), [20000, 1000, 1200, 2000]);
});

test("MGT-236-AC4: a first send on a credited bill keeps both readers' original intervals", async () => {
  const x = await settledHome(), invoice = await bill(x, m.last, ["rent", 20000], ["utility", 1200]);
  await query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,quantity,unit_amount_minor,amount_minor)
    VALUES($1,$2,3,'credit','沖銷電費',1,-20000,-20000),($1,$2,4,'adjustment','Adjustment',1,50000,50000)`, [staff.orgId, invoice]);
  const p = await pays(x, 21100, m.today);
  const rows: [string, string, number][] = [[p.paymentId, "rent", 20000], [p.paymentId, "utility", 1100]];
  await cash(x, rows);
  const split = async () => (await report(x.owner, m.now)).payments.find(r => r.id === p.paymentId)!.allocations[0].attributed;
  const before = await split();
  assert.deepEqual([before.rent, before.utility, before.other].map(n => Number(n) / 100), [20000, 1000, 100]);
  await leave(x, m.today);
  const s = await settlement(x);
  await s.take(invoice); saved(await s.send());
  assert.deepEqual(await counted(x), { other: 400 });
  assert.deepEqual(await split(), before);
  await cash(x, rows);
});
