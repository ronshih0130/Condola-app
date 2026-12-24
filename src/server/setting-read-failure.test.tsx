import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { Client } from "pg";
import { leaseEndReadForOrg } from "./b124-lease-end";
import { B124_LEASE_MONTHS_SQL, B124_TENANT_MONTHS_SQL_FOR_TEST, LEASE_MONTHS_SQL, TENANT_MONTHS_SQL_FOR_TEST } from "./b3-money-month";
import { OVERVIEW_ADMISSION_SQL, OVERVIEW_CONTACT_SQL, OVERVIEW_LEASE_IDS_SQL, tenantOverview } from "./b3-tenant-one";
import { fullBillReadForOrg } from "./j32-full-bill-preview";
import { readMgt180Bills } from "./mgt180-lease-page";
import type { Session } from "./types";

// A company setting that can't be read is a read failure, never "off": off shows staff other amounts. Synthetic data only.
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ORG = id(1), LEASE = id(4), CONTACT = id(5);
const session: Session = { kind: "staff", role: "admin", orgId: ORG, liveOrgId: ORG, userId: id(2), sessionId: id(3), name: "Synthetic", email: "",
  environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
const off = async () => false, on = async () => true;
const down = async (): Promise<never> => { throw new Error("connection refused"); };

/** A page's own source with the named modules replaced; everything else is the real one. */
function load(file: string, mocks: Record<string, object>): Record<string, unknown> {
  const real = createRequire(path.resolve(file)), exports: Record<string, unknown> = {};
  const code = ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function("require", "exports", code)((name: string) => {
    const key = Object.keys(mocks).find(suffix => name.endsWith(suffix));
    return key ? { ...real(name), ...mocks[key] } : real(name);
  }, exports);
  return exports;
}
/** One setting as both kinds of reader answer it: the strict one throws, the other says off. */
const setting = (strict: string, lenient: string, lookup: () => Promise<boolean>) => ({ [strict]: lookup, [lenient]: () => lookup().catch(() => false) });

async function bills(lookup: () => Promise<boolean>, month?: string) {
  const reads: string[] = [];
  const page = load("src/components/v3/m/money/bills-route.tsx", {
    "/server/j32-full-bill-preview": { ...setting("fullBillReadForOrg", "fullBillEnabledForOrg", lookup),
      readFullBillPreview: async () => { reads.push("full"); return { state: "unavailable" }; } },
    "/server/b169-bills": { billPostingEnabledForOrg: off, billsView: () => ({}),
      readBillPreview: async () => { reads.push("rent only"); return { state: "ready", month: "2030-12" }; } },
    "./bills": { BillsPage: () => <main data-testid="rent-only" /> },
  }).BillsBody as (props: { session: Session; month?: string }) => Promise<React.ReactElement>;
  return { element: await page({ session, month }), reads };
}

test("帳單預覽: the full-bill setting can't be read: the failure with 「再試一次」, and neither preview is read", async () => {
  for (const month of [undefined, "2030-12"]) {
    const { element, reads } = await bills(down, month), html = renderToStaticMarkup(element);
    assert.deepEqual(reads, []);
    assert.match(html, /data-testid="bills-failed"/);
    assert.match(html, new RegExp(`href="/m/payments/bills${month ? "\\?month=2030-12" : ""}"[^>]*>再試一次<`));
    assert.doesNotMatch(html, /rent-only|NT\$/);
  }
});

test("帳單預覽: the full-bill setting is off: the rent-only page as before; on: the full preview", async () => {
  const { element, reads } = await bills(off);
  assert.deepEqual(reads, ["rent only"]);
  assert.match(renderToStaticMarkup(element), /data-testid="rent-only"/);
  const full = await bills(on);
  await (full.element.type as (props: unknown) => Promise<unknown>)(full.element.props);
  assert.deepEqual(full.reads, ["full"]);
});

async function money(lookup: () => Promise<boolean>) {
  const reads: unknown[] = [], real = createRequire(path.resolve("src/components/v3/m/money/page.tsx"))("../../../../server/money-page") as typeof import("./money-page");
  const list = (kind: string, ready: object) => async (_s: Session, _i: object, flag?: { leaseEnd?: (org: string) => Promise<boolean> }) => {
    reads.push([kind, await flag?.leaseEnd?.(ORG)]);
    return { state: "ready", month: "2030-12", today: "2030-12-10", timezone: "Asia/Taipei", nextCursor: null, ...ready };
  };
  const page = load("src/components/v3/m/money/page.tsx", {
    "/server/b124-lease-end": setting("leaseEndReadForOrg", "leaseEndEnabledForOrg", lookup),
    "/server/b057-daily-ops-flags": { dailyOpsPayConfirmEnabledForOrg: off },
    "/server/money-page": { readMoneyPage: (s: Session, params: object, given: object) => real.readMoneyPage(s, params, {
      bills: list("bills", { population: "rent_roll_active_unarchived", counts: { all: 0, paid: 0, reported: 0, overdue: 0, due_today: 0, future: 0 }, filteredCount: 0,
        totals: [], outstanding: { leaseCount: 0, currencies: [] }, rows: [] }) as never,
      reports: list("reports", { yourTurn: 0, attachedCount: 0, otherCount: 0, otherScope: "all_pending", attached: [], other: [] }) as never, ...given }) },
  }).MoneyMonthPage as (props: { session: Session; params: object }) => Promise<React.ReactElement>;
  return { html: renderToStaticMarkup(await page({ session, params: { month: "2030-12" } })), reads };
}

test("收款: the lease-end setting can't be read: both lists show their failure with 「再試一次」, and neither is read", async () => {
  const { html, reads } = await money(down);
  assert.deepEqual(reads, []);
  for (const list of ["bills", "reports"]) assert.match(html, new RegExp(`data-testid="money-${list}-unavailable"[^]*?>再試一次<`));
  assert.doesNotMatch(html, /目前沒有資料。|NT\$/);
});

test("收款: the lease-end setting is off: the lists as before, each read once with it off", async () => {
  const { html, reads } = await money(off);
  assert.deepEqual(reads, [["reports", false], ["bills", false]]);
  assert.match(html, /目前沒有資料。/);
});

/** A snapshot that answers the admission reads and records every statement. */
function snapshot() {
  const asked: string[] = [];
  const query = async (sql: string) => {
    asked.push(sql);
    if (sql === OVERVIEW_ADMISSION_SQL) return { rows: [{ role: "admin", directory: false }] };
    if (sql === OVERVIEW_CONTACT_SQL) return { rows: [{ id: CONTACT, name: "Synthetic", phone: null, email: null, lineLinked: false }] };
    if (sql === OVERVIEW_LEASE_IDS_SQL) return { rows: [{ id: LEASE }] };
    if (/count\(\*\)::int AS n/.test(sql)) return { rows: [{ n: 0 }] };
    return { rows: [] };
  };
  return { asked, transaction: (async (_user: string, run: (client: Client) => Promise<unknown>) => run({ query } as never)) as never };
}

test("租約頁 帳單: the lease-end setting can't be read: a failed read, no months; off: the months as before", async () => {
  const failed = snapshot();
  assert.deepEqual(await readMgt180Bills(session, LEASE, { transaction: failed.transaction, leaseEnd: down }), { state: "unavailable" });
  assert.deepEqual(failed.asked, []);
  const plain = snapshot();
  assert.deepEqual(await readMgt180Bills(session, LEASE, { transaction: plain.transaction, leaseEnd: off }), { state: "ready", currentMonth: null, months: [] });
  assert.ok(plain.asked.includes(LEASE_MONTHS_SQL) && !plain.asked.includes(B124_LEASE_MONTHS_SQL));
});

test("租客頁 繳款: the lease-end setting can't be read: only this section fails; off: the months as before", async () => {
  const failed = snapshot();
  const result = await tenantOverview(session, CONTACT, { enabled: on, transaction: failed.transaction, leaseEnd: down });
  assert.equal(result.state, "ready");
  if (result.state !== "ready") return;
  assert.deepEqual(result.payments, { state: "unavailable" });
  assert.equal(result.lease?.state, "ready", "the other sections stay");
  assert.ok(![TENANT_MONTHS_SQL_FOR_TEST, B124_TENANT_MONTHS_SQL_FOR_TEST].some(sql => failed.asked.includes(sql)));
  const plain = snapshot();
  const before = await tenantOverview(session, CONTACT, { enabled: on, transaction: plain.transaction, leaseEnd: off });
  assert.deepEqual(before.state === "ready" && before.payments, { state: "ready", currentMonth: null, months: [] });
  assert.ok(plain.asked.includes(TENANT_MONTHS_SQL_FOR_TEST) && !plain.asked.includes(B124_TENANT_MONTHS_SQL_FOR_TEST));
});

test("the strict readers throw when a lookup fails, and answer like the others when it doesn't", async () => {
  await assert.rejects(fullBillReadForOrg(ORG, down), /connection refused/);
  await assert.rejects(leaseEndReadForOrg(ORG, { v3: down, item: on }), /connection refused/);
  await assert.rejects(leaseEndReadForOrg(ORG, { v3: on, item: down }), /connection refused/);
  for (const [v3, item, expected] of [[on, on, true], [on, off, false], [off, on, false]] as const) assert.equal(await leaseEndReadForOrg(ORG, { v3, item }), expected);
  assert.equal(await fullBillReadForOrg(ORG, on), true);
  assert.equal(await fullBillReadForOrg(ORG, async () => "true"), false);
  assert.equal(await fullBillReadForOrg("x", down), false);
  // The two readers take the strict one by default: the tests above hand them their lookup.
  for (const file of ["b3-tenant-one", "mgt180-lease-page"]) assert.match(readFileSync(`src/server/${file}.ts`, "utf8"), /\(deps\.leaseEnd \?\? leaseEndReadForOrg\)\(admitted\.orgId\)/);
});
