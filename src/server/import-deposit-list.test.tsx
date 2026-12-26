import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup as markup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { ImportDepositConfirmation, ImportDepositResult, ImportDepositSummary, ImportDepositsV4 } from "@/components/v4/import-deposits";
import { importDepositCopy } from "@/i18n/lanes/import-deposit-list";
import {
  chosenDepositDate, depositAnswerUnknown, depositBlock, depositDateAllowed, depositGroups, depositOutcomes, depositRequestId,
  depositStorageKey, depositSummary, parseDepositGroup, readDepositIds, type DepositRow,
} from "@/lib/import-deposit-list";

/** With apostrophes as a person reads them, so that "says it" and "doesn't say it" both really look for the sentence. */
const renderToStaticMarkup = (element: React.ReactElement) => markup(element).replaceAll("&#x27;", "'");

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const today = "2028-03-01";
const one: DepositRow = { leaseId: id(1), propertyId: id(10), place: "Home A · Unit 2 · Room B", tenant: "Tenant A",
  start: "2028-02-29", amountMinor: "10000", paidMinor: "0", currency: "TWD", keeper: "company", block: null };
const noKeeper: DepositRow = { ...one, leaseId: id(2), place: "Home B", keeper: null, block: "noKeeper" };
const onBill: DepositRow = { ...one, leaseId: id(3), place: "Home C", block: "onBill" };
const earlier: DepositRow = { ...one, leaseId: id(4), place: "Home D", block: "earlierLease" };
const partial: DepositRow = { ...one, leaseId: id(5), place: "Home E", paidMinor: "2500", block: "partRecorded" };

test("MGT-240-AC2 dates use the company day and require an explicit choice", () => {
  for (const date of ["2028-03-02", "2027-02-29", "2028-01-32", "", "0000-01-01", "2028-3-1"]) {
    assert.equal(depositDateAllowed(date, today), false, date);
  }
  for (const date of [today, "2028-02-29", "2027-12-01"]) assert.equal(depositDateAllowed(date, today), true);
  assert.equal(chosenDepositDate(one.start, today, "", today), "");
  assert.equal(chosenDepositDate(one.start, today, "start", ""), one.start);
  assert.equal(chosenDepositDate("2028-03-02", today, "start", ""), "");
  assert.equal(chosenDepositDate(one.start, today, "one", today), today);
  assert.equal(chosenDepositDate(one.start, today, "one", ""), "");
  assert.equal(chosenDepositDate("2028-03-02", today, "one", today), today);
  assert.equal(depositDateAllowed("0026-01-05", today), false, "a year typed with two digits");
});

test("MGT-185a-AC5/AC10 groups are bounded and the server input is strict", () => {
  const entries = Array.from({ length: 12 }, (_, i) => ({
    leaseId: id(i), requestId: id(i + 50), receivedOn: today, fromStart: false, amountMinor: "10000", keeper: "company",
  }));
  const groups = depositGroups(entries);
  assert.deepEqual(groups.map(g => g.length), [5, 5, 2]);
  assert.deepEqual(groups.flat(), entries);
  for (const group of groups) assert.deepEqual(parseDepositGroup(group), group);
  for (const bad of [null, entries, [], [entries[0], entries[0]],
    [entries[0], { ...entries[1], requestId: entries[0].requestId }], [{ ...entries[0], amountMinor: 10000 }],
    [{ ...entries[0], requestId: null }], [{ ...entries[0], leaseId: "not-a-uuid" }],
    [{ ...entries[0], receivedOn: false }], [{ ...entries[0], fromStart: undefined }], [{ ...entries[0], amountMinor: "0" }], [{ ...entries[0], keeper: "tenant" }],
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
  const render = (canSetKeeper: boolean) => renderToStaticMarkup(<AppRouterContext.Provider value={router}>
    <ImportDepositsV4 rows={[one, noKeeper, onBill, earlier, partial]} orgId={id(9)} locale="zh-TW"
      calendar="gregorian" today={today} canSetKeeper={canSetKeeper} />
  </AppRouterContext.Provider>);
  const html = render(true);
  assert.equal(html.match(/<h1\b/g)?.length, 1);
  assert.doesNotMatch(html, /checked=""|type="date"|<dialog[^>]*\bopen/);
  assert.equal(html.match(/<input[^>]*type="checkbox"[^>]*disabled=""/g)?.length, 8);
  assert.match(html, /type="submit">記錄 0 份押金/);
  assert.match(html, /<table\b/);
  assert.match(html, /b4-import-deposits-phone/);
  assert.match(html, new RegExp(`設定後才能記錄押金。.*href="/m/properties/${noKeeper.propertyId}/financial"[^>]*>前往設定<`));
  assert.match(html, new RegExp(`押金已列入帳單.*href="/m/leases/${onBill.leaseId}\\?tab=deposit"`));
  assert.match(html, new RegExp(`同一戶有較早的租約.*href="/m/leases/${earlier.leaseId}\\?tab=deposit"`));
  assert.match(html, /已記錄 NT\$25，請到租約記錄其餘押金。/);
  const staff = render(false);
  assert.match(staff, /請管理員設定後再記錄押金。/);
  assert.doesNotMatch(staff, /\/financial/);
});

test("MGT-240-AC3 and AC6 the bar and confirmation show the right totals and keeper counts", () => {
  for (const locale of ["zh-TW", "en"] as const) {
    const c = importDepositCopy(locale);
    const picked = [one, { ...one, currency: "USD", keeper: "owner" as const }];
    const summary = renderToStaticMarkup(<ImportDepositSummary locale={locale} picked={picked} valid busy={false} />);
    assert.match(summary, /TWD .*USD /);
    assert.ok(summary.includes(c.save(2)));
    assert.doesNotMatch(summary, /disabled/);
    assert.ok(!summary.includes(c.keeperNote));
    const confirmation = renderToStaticMarkup(<ImportDepositConfirmation locale={locale} picked={[one]} received={c.confirmStartDates} record={() => {}} />);
    for (const word of [c.confirmTitle(1), `${c.confirmSummary("NT$100", 1, 0)}</p><p>${c.confirmStartDates}</p>`, c.keeperNote, c.confirm, c.cancel]) {
      assert.ok(confirmation.includes(word), word);
    }
    assert.ok(!confirmation.includes(c.owner));
  }
});

test("MGT-240 a row that is blocked by now says why, not to tick it again", () => {
  const c = importDepositCopy("zh-TW");
  for (const status of ["changed", "startChanged"] as const) for (const block of [null, "earlierLease", "noKeeper"] as const) {
    const html = renderToStaticMarkup(<ImportDepositResult locale="zh-TW" results={[{ row: { ...one, block }, status }]} />);
    assert.equal(html.includes(c.reasons[status]), block === null);
    assert.equal(html.includes(c.reasons.earlierLease), block === "earlierLease");
    assert.equal(html.includes(c.custodianMissingStaff), block === "noKeeper");
  }
});

test("MGT-240 unknown results are distinct from named refusals", () => {
  for (const locale of ["zh-TW", "en"] as const) {
    const c = importDepositCopy(locale);
    const result = renderToStaticMarkup(<ImportDepositResult locale={locale}
      results={[{ row: one, status: "saved" }, { row: onBill, status: "onBill" }, { row: earlier, status: "unavailable" }]} />);
    for (const word of [c.lost(1), c.result(1), c.notRecorded(1), c.reasons.onBill, c.unknown, onBill.place, earlier.place]) {
      assert.ok(result.includes(word), word);
    }
    const lost = renderToStaticMarkup(<ImportDepositResult locale={locale} results={[{ row: one, status: "unknown" }]} />);
    assert.ok(lost.includes(one.place));
    assert.ok(!lost.includes(c.result(0)) && !lost.includes(c.notRecorded(0)), "a part that is 0 is left out");
    const only = (statuses: ("saved" | "onBill")[]) => renderToStaticMarkup(<ImportDepositResult locale={locale} visible={new Set([one.leaseId])}
      results={statuses.map(status => ({ row: one, status }))} />).replace(/<[^>]+>/g, "");
    assert.deepEqual([only(["saved"]), only(["onBill"]), only(["saved", "onBill"])], [c.result(1), c.notRecorded(1), c.resultPartial(1, 1)]);
    const seen = renderToStaticMarkup(<ImportDepositResult locale={locale} visible={new Set([one.leaseId])}
      results={[{ row: one, status: "unknown" }]} />);
    assert.ok(seen.includes(c.lost(1)), "a lost answer is said once in the result, also while its row is still listed");
    assert.deepEqual(depositOutcomes.filter(depositAnswerUnknown), ["unavailable"]);
    assert.doesNotMatch(JSON.stringify(c), new RegExp(["您", "房" + "東", "收款"].join("|")));
  }
});

test("MGT-185a-AC5/AC10 the displayed multi-lease total keeps its minor units", () => {
  const picked = Array.from({ length: 40 }, () => ({ ...one, currency: "USD", amountMinor: "1000000000000000" }));
  picked.push({ ...one, currency: "USD", amountMinor: "1" });
  const html = renderToStaticMarkup(<ImportDepositSummary locale="en" picked={picked} valid busy={false} />);
  assert.match(html, /USD \$400,000,000,000,000\.01/);
});

test("MGT-110 writes the server amount, rolls back stale values, and a replay is only recorded while its amount stands", async () => {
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
    { amount: "10000", keeper: "company", replayed: true, paid: "0", status: "changed" },
    { amount: "10000", keeper: "company", replayed: true, own: "void", status: "alreadyRecorded" },
    { amount: "10000", keeper: "company", replayed: true, own: "2020-01-01", status: "alreadyRecorded" },
    { amount: "10000", keeper: "company", replayed: true, paid: "4000", status: "alreadyRecorded" },
    { amount: "10000", keeper: "company", replayed: false, earlier: true, status: "earlierLease" },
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
            return { rows: [{ today, amount: scenario.amount, paid: "0", currency: "TWD" }] };
          }
          if (sql.includes("app.b011_receipt_write")) {
            assert.equal(args[9], scenario.amount);
            assert.equal(args[10], null);
            assert.equal(args[12], false);
            events.push("write");
            return { rows: [{ result: { status: "saved", replayed: scenario.replayed, receiptId: id(9) } }] };
          }
          if (sql.includes("app.b011_receipt_access")) {
            const own = "own" in scenario ? scenario.own : today;
            return { rows: [{ result: { status: "ready", receipts: [{ receiptId: id(9), revision: 1, eventType: "receipt", receivedOn: today },
              { receiptId: id(9), revision: 2, eventType: own === "void" ? own : "receipt", receivedOn: own === "void" ? today : own }] } }] };
          }
          assert.match(sql, /app\.mgt224_first_bill_deposit/);
          assert.match(sql, /app\.b135b_read_custodian/);
          events.push("check");
          return { rows: [{ today, currency: "TWD", eligible: true, agreed: scenario.amount,
            paid: "paid" in scenario ? scenario.paid : scenario.amount,
            earlier: "earlier" in scenario && scenario.earlier, onBill: false, custody: { status: "ok", resolved: scenario.keeper } }] };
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
    const group = [{ leaseId: one.leaseId, requestId: id(8), receivedOn: today, fromStart: false, keeper: one.keeper, amountMinor: one.amountMinor }];
    assert.deepEqual(await saveImportDeposits(session, async () => group, transaction), [{ leaseId: one.leaseId, status: scenario.status }]);
    assert.deepEqual(events, [
      "read", "write", "check", scenario.status === "saved" || scenario.replayed ? "commit" : "rollback",
    ]);
  }
});

test("MGT-240 gateway conflict is named and an unexplained limit or lost commit reply stays unknown", async () => {
  const { saveImportDeposits } = await import("./import-deposit-list");
  const session = { kind: "staff", role: "admin", orgId: id(5), liveOrgId: id(5), userId: id(6), sessionId: id(7),
    environment: "live", locale: "en", calendar: "gregorian", leaseId: null, email: "", name: "Synthetic" } as const;
  const group = [{ leaseId: one.leaseId, requestId: id(8), receivedOn: today, fromStart: false, keeper: one.keeper, amountMinor: one.amountMinor }];
  for (const [answer, expected] of [["conflict", "changed"], ["limit", "unavailable"], ["saved", "unavailable"]] as const) {
    const transaction: typeof import("./db").svc = async (_user, operation, options) => {
      const connection = {
        async query(sql: string) {
          if (sql.startsWith("SET LOCAL") || sql.startsWith("SELECT set_config")) return { rows: [] };
          if (options?.readOnly) return { rows: [{ today, amount: one.amountMinor, paid: "0", currency: one.currency }] };
          if (sql.includes("app.b011_receipt_write")) return { rows: [{ result: { status: answer, replayed: answer === "saved" } }] };
          return { rows: [{ today, eligible: true, agreed: one.amountMinor, paid: "0", currency: one.currency }] };
        },
      } as unknown as import("pg").Client;
      const result = await operation(connection);
      if (!options?.readOnly && answer === "saved") throw new Error("Lost commit reply");
      return result;
    };
    assert.deepEqual(await saveImportDeposits(session, async () => group, transaction), [{ leaseId: one.leaseId, status: expected }]);
  }
});
