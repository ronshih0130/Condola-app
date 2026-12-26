import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { ImportDepositResult, ImportDepositSummary, ImportDepositsV4 } from "@/components/v4/import-deposits";
import { importDepositCopy } from "@/i18n/lanes/import-deposit-list";
import {
  chosenDepositDate, depositBlock, depositDateAllowed, depositGroups, depositOutcomes, depositRequestId,
  depositStorageKey, depositSummary, parseDepositGroup, readDepositIds, type DepositRow,
} from "@/lib/import-deposit-list";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const today = "2028-03-01";
const one: DepositRow = { leaseId: id(1), propertyId: id(10), place: "Home A · Unit 2 · Room B", tenant: "Tenant A",
  start: "2028-02-29", amountMinor: "10000", currency: "TWD", keeper: "company", block: null };
const noKeeper: DepositRow = { ...one, leaseId: id(2), place: "Home B", keeper: null, block: "noKeeper" };
const onBill: DepositRow = { ...one, leaseId: id(3), place: "Home C", block: "onBill" };
const earlier: DepositRow = { ...one, leaseId: id(4), place: "Home D", block: "earlierLease" };

test("MGT-185a-AC5/AC10 dates use the company day and preserve an individual change", () => {
  for (const date of ["2028-03-02", "2027-02-29", "2028-01-32", "", "0000-01-01", "2028-3-1"]) {
    assert.equal(depositDateAllowed(date, today), false, date);
  }
  for (const date of [today, "2028-02-29", "2027-12-01"]) assert.equal(depositDateAllowed(date, today), true);
  assert.equal(chosenDepositDate(one.start, today, "", today), "");
  assert.equal(chosenDepositDate(one.start, today, "start", ""), one.start);
  assert.equal(chosenDepositDate("2028-03-02", today, "start", ""), "");
  assert.equal(chosenDepositDate(one.start, today, "one", today), today);
  assert.equal(chosenDepositDate(one.start, today, "one", today, "2027-12-01"), "2027-12-01");
  assert.equal(chosenDepositDate(one.start, today, "start", today, ""), "");
});

test("MGT-185a-AC5/AC10 groups are bounded and the server input is strict", () => {
  const entries = Array.from({ length: 12 }, (_, i) => ({
    leaseId: id(i), requestId: id(i + 50), receivedOn: today, amountMinor: "10000", keeper: "company",
  }));
  const groups = depositGroups(entries);
  assert.deepEqual(groups.map(g => g.length), [5, 5, 2]);
  assert.deepEqual(groups.flat(), entries);
  for (const group of groups) assert.deepEqual(parseDepositGroup(group), group);
  for (const bad of [null, entries, [], [entries[0], entries[0]],
    [entries[0], { ...entries[1], requestId: entries[0].requestId }], [{ ...entries[0], amountMinor: 10000 }],
    [{ ...entries[0], requestId: null }], [{ ...entries[0], leaseId: "not-a-uuid" }],
    [{ ...entries[0], receivedOn: false }], [{ ...entries[0], amountMinor: "0" }], [{ ...entries[0], keeper: "tenant" }],
    [{ ...entries[0], confirm: true }]]) assert.equal(parseDepositGroup(bad), null);
});

test("MGT-110 request ids survive serialization and change when the date changes", () => {
  const ids = readDepositIds(null);
  assert.equal(depositRequestId(ids, one.leaseId, today, () => id(20)), id(20));
  const restored = readDepositIds(JSON.stringify(ids));
  assert.equal(depositRequestId(restored, one.leaseId, today, () => assert.fail("replaced id")), id(20));
  assert.equal(depositRequestId(restored, one.leaseId, one.start, () => id(21)), id(21));
  delete restored[one.leaseId];
  assert.equal(depositRequestId(restored, one.leaseId, one.start, () => id(22)), id(22));
  assert.notEqual(depositStorageKey(id(100)), depositStorageKey(id(101)));
  assert.deepEqual(readDepositIds("invalid"), {});
  assert.deepEqual(readDepositIds(JSON.stringify({ [one.leaseId]: { id: "invalid", date: today } })), {});
});

test("MGT-185a-AC5/AC10 totals stay separate per currency and block reasons are stable", () => {
  const totals = depositSummary([one, { ...one, keeper: "owner", currency: "USD" }, { ...one, amountMinor: "500" }]);
  assert.deepEqual([...totals.totals], [["TWD", BigInt(10500)], ["USD", BigInt(10000)]]);
  assert.deepEqual([totals.count, totals.company, totals.owner], [3, 2, 1]);
  assert.equal(depositBlock(null, true, true), "noKeeper");
  assert.equal(depositBlock("company", true, true), "onBill");
  assert.equal(depositBlock("owner", false, true), "earlierLease");
  assert.equal(depositBlock("owner", false, false), null);
});

test("MGT-185a-AC5/AC10 renders an empty selection and links for each blocked reason", () => {
  const nothing = () => assert.fail("navigated during render");
  const router = { back: nothing, forward: nothing, refresh: nothing, push: nothing, replace: nothing, prefetch: nothing, hmrRefresh: nothing };
  const html = renderToStaticMarkup(<AppRouterContext.Provider value={router}>
    <ImportDepositsV4 rows={[one, noKeeper, onBill, earlier]} orgId={id(9)} locale="zh-TW" calendar="gregorian" today={today} />
  </AppRouterContext.Provider>);
  assert.equal(html.match(/<h1\b/g)?.length, 1);
  assert.doesNotMatch(html, /checked=""|type="date"/);
  assert.equal(html.match(/<input[^>]*type="checkbox"[^>]*disabled=""/g)?.length, 3);
  assert.match(html, /type="submit" disabled="">登記 0 份押金/);
  assert.match(html, new RegExp(`尚未設定押金保管方。.*href="/m/properties/${noKeeper.propertyId}/financial"`));
  assert.match(html, new RegExp(`押金已列在帳單上.*href="/m/leases/${onBill.leaseId}\\?tab=deposit"`));
  assert.match(html, new RegExp(`可能沿用前一份租約的押金.*href="/m/leases/${earlier.leaseId}\\?tab=deposit"`));
});

test("MGT-185a-AC5/AC10 renders the summary, the save button and named results in both languages", () => {
  for (const locale of ["zh-TW", "en"] as const) {
    const c = importDepositCopy(locale);
    const summary = renderToStaticMarkup(<ImportDepositSummary locale={locale}
      picked={[one, { ...one, currency: "USD", keeper: "owner" }]} valid busy={false} />);
    assert.match(summary, /TWD .*USD /);
    assert.ok(summary.includes(c.save(2)));
    assert.doesNotMatch(summary, /disabled/);
    const result = renderToStaticMarkup(<ImportDepositResult locale={locale}
      results={[{ row: one, status: "saved" }, { row: onBill, status: "onBill" }, { row: earlier, status: "unknown" }]} />);
    for (const word of [c.result(1), c.saved, c.reasons.onBill, c.reasons.unknown, c.interrupted, one.place, earlier.place]) {
      assert.ok(result.includes(word), word);
    }
    for (const reason of depositOutcomes) if (reason !== "saved") assert.ok(c.reasons[reason]);
    assert.doesNotMatch(JSON.stringify(c), /您|房東|收款/);
  }
});

test("MGT-185a-AC5/AC10 the displayed multi-lease total keeps its minor units", () => {
  const picked = Array.from({ length: 40 }, () => ({ ...one, currency: "USD", amountMinor: "1000000000000000" }));
  picked.push({ ...one, currency: "USD", amountMinor: "1" });
  const html = renderToStaticMarkup(<ImportDepositSummary locale="en" picked={picked} valid busy={false} />);
  assert.match(html, /USD \$400,000,000,000,000\.01/);
});

test("MGT-110 writes the server amount, rolls back stale values and skips post-write checks for replay", async () => {
  const { saveImportDeposits } = await import("./import-deposit-list");
  const session = { kind: "staff", role: "admin", orgId: id(5), liveOrgId: id(5), userId: id(6), sessionId: id(7),
    environment: "live", locale: "en", calendar: "gregorian", leaseId: null, email: "", name: "Synthetic" } as const;
  for (const scenario of [
    { amount: "12000", keeper: "company", replayed: false, status: "changed" },
    { amount: "8000", keeper: "company", replayed: false, status: "changed" },
    { amount: "10000", keeper: "owner", replayed: false, status: "changed" },
    { amount: "10000", keeper: null, replayed: false, status: "noKeeper" },
    { amount: "10000", keeper: "company", replayed: false, status: "saved" },
    { amount: "10000", keeper: null, replayed: true, status: "saved" },
  ] as const) {
    const events: string[] = [];
    const transaction: typeof import("./db").svc = async (_user, operation) => {
      const before = events.length === 0;
      const connection = {
        async query(sql: string, args: unknown[]) {
          if (sql.startsWith("SET LOCAL") || sql.startsWith("SELECT set_config")) return { rows: [] };
          if (before) {
            assert.match(sql, /deposit_amount_minor::text AS amount/);
            events.push("read");
            return { rows: [{ today, amount: scenario.amount, currency: "TWD" }] };
          }
          if (sql.includes("app.b011_receipt_write")) {
            assert.equal(args[9], scenario.amount);
            assert.equal(args[10], null);
            assert.equal(args[12], false);
            events.push("write");
            return { rows: [{ result: { status: "saved", replayed: scenario.replayed } }] };
          }
          assert.match(sql, /app\.mgt224_first_bill_deposit/);
          assert.match(sql, /app\.b135b_read_custodian/);
          events.push("check");
          return { rows: [{ today, currency: "TWD", eligible: true, agreed: scenario.amount, paid: scenario.amount,
            earlier: false, onBill: false, custody: { status: "ok", resolved: scenario.keeper } }] };
        },
      } as unknown as import("pg").Client;
      try {
        const result = await operation(connection);
        if (!before) events.push("commit");
        return result;
      } catch (error) {
        events.push("rollback");
        throw error;
      }
    };
    const group = [{ leaseId: one.leaseId, requestId: id(8), receivedOn: today, keeper: one.keeper, amountMinor: one.amountMinor }];
    assert.deepEqual(await saveImportDeposits(session, async () => group, transaction), [{ leaseId: one.leaseId, status: scenario.status }]);
    assert.deepEqual(events, [
      "read", "write", ...(scenario.replayed ? [] : ["check"]), scenario.status === "saved" ? "commit" : "rollback",
    ]);
  }
});
