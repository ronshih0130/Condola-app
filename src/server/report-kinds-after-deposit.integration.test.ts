// MGT-236-AC4/AC6/AC12: reducing a deduction reopens the charges it released.
// A later payment fills those charges even if an earlier receipt reached electricity.
// The issued month keeps its receipts. Only cash appears in 收支報表 and its CSV.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { incomeExpenseExportData, incomeExpenseLines } from "./b3-income-report";
import { incomeReportCsv } from "./b3-income-report-csv";
import { tx, withClient } from "./db";
import { reversePayment } from "./domain";
import { bill, counted, type Home, issue, leave, type Months, one, pays, raw, report, saved, settledHome, settlement, staff, startSettledOwner } from "./fixtures/settled-owner";
import { reportChargeRows } from "./report-charge-rows";
import { previewLeft } from "./report-left-over";
import { cloneTestDatabase } from "./test-database-clone";

let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, m: Months;
test.before(async () => {
  clone = await cloneTestDatabase();
  m = await startSettledOwner();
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

test("MGT-236-AC6: electricity comes before other charges even if the add-on is listed first", async () => {
  const x = await settledHome(), invoice = await bill(x, m.last, ["rent", 20000], ["add_on", 500], ["utility", 1200]);
  await leave(x, m.today);
  const s = await settlement(x);
  await s.take(invoice); await s.change(invoice, 20000); saved(await s.send());
  const first = await pays(x, 800, m.today);
  await s.correct(() => s.change(invoice, 20500));
  // The increase fills the last 400 electricity and 100 of the add-on.
  assert.deepEqual(await counted(x), { rent: 20000, utility: 400, other: 100 });
  const last = await pays(x, 400, m.today);
  const total = await balance(invoice, 0);
  const c = await report(x.owner, m.now);
  assert.deepEqual([c.rent, c.companyUtility, c.companyOther, c.fee].map(n => Number(n) / 100), [20000, 1200, 500, 2000]);
  assert.equal(Number(c.rent + c.companyUtility + c.companyOther) / 100, total);
  await cash(x, [[first.paymentId, "utility", 800], [last.paymentId, "add_on", 400]]);
});

test("MGT-236: undo and reapply preserve a restored share, function rights and the issued amounts", async () => {
  const { x, invoice, change } = await sent(20000);
  await pays(x, 1200, m.today);
  await change(19000); await change(20000);
  assert.deepEqual(await issue(x.owner, m.now), [20000, 1200, 2000, 0, 19200]);
  const name = "20261231235890_deposit_share_after_correction.sql";
  const sql = (folder: string) => readFileSync(`${folder}/${name}`, "utf8").replace(/^(BEGIN|COMMIT);$/gm, "");
  await withClient(async db => {
    const rights = async () => (await db.query(`SELECT oid, proowner, proacl::text, prosecdef, proconfig, provolatile
      FROM pg_proc WHERE oid='app.b011_bill_share(app.deposit_settlement_lines)'::regprocedure`)).rows;
    const share = async () => (await db.query(`SELECT app.b011_bill_share(x) AS parts
      FROM app.deposit_settlement_lines x JOIN app.deposit_settlement_records h ON h.id=x.settlement_id AND h.sent_version=x.version_no
      WHERE x.org_id=$1 AND x.source_invoice_id=$2 AND x.removed_at IS NULL`, [staff.orgId, invoice])).rows;
    const before = await rights(), kept = await share();
    assert.equal(before[0].prosecdef, true);
    assert.deepEqual(kept, [{ parts: [{ kind: "rent", amount: "1900000" }, { kind: "rent", amount: "100000" }] }]);
    await db.query("BEGIN");
    try {
      for (const folder of ["scripts/rollback", "supabase/migrations"]) {
        await db.query(sql(folder));
        assert.deepEqual(await rights(), before);
        assert.deepEqual(await share(), kept);
      }
      const leaked = await db.query(`SELECT proname FROM pg_proc WHERE oid IN (
          'app.b011_bill_cash(uuid,uuid,timestamptz)'::regprocedure,
          'app.b011_bill_share(app.deposit_settlement_lines)'::regprocedure)
        AND (has_function_privilege('anon',oid,'EXECUTE') OR has_function_privilege('authenticated',oid,'EXECUTE')
          OR has_function_privilege('service_role',oid,'EXECUTE'))`);
      assert.deepEqual(leaked.rows, []);
      await assert.rejects(db.query(sql("supabase/migrations")), /differs from the reviewed text/);
    } finally { await db.query("ROLLBACK"); }
  });
  assert.deepEqual(await issue(x.owner, m.now), [20000, 1200, 2000, 0, 19200]);
});

test("MGT-236: removal before the first payment still leaves electricity ahead of the add-on", async () => {
  const x = await settledHome(), invoice = await bill(x, m.last, ["add_on", 500], ["utility", 1000]);
  await leave(x, m.today);
  const s = await settlement(x);
  await s.take(invoice); saved(await s.send());
  await s.correct(() => s.change(invoice, null));
  const first = await pays(x, 1000, m.today);
  await balance(invoice, 500);
  await figures(x, m.now, [0, 1000, 0]);
  await cash(x, [[first.paymentId, "utility", 1000]]);
  await s.correct(() => s.take(invoice));
  assert.deepEqual(await counted(x), { other: 500 });
  await balance(invoice, 0);
  await cash(x, [[first.paymentId, "utility", 1000]]);
});
