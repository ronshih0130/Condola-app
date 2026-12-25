import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { Client } from "pg";
import { MonthCloseChecklist } from "../components/v3/m/month-close";
import { leaseEndReadForOrg } from "./b124-lease-end";
import { BANK_ADMISSION_SQL_FOR_TEST } from "./b3-bank-month";
import { B124_LEASE_MONTHS_SQL, B124_TENANT_MONTHS_SQL_FOR_TEST, LEASE_MONTHS_SQL, TENANT_MONTHS_SQL_FOR_TEST } from "./b3-money-month";
import { OVERVIEW_ADMISSION_SQL, OVERVIEW_CONTACT_SQL, OVERVIEW_LEASE_IDS_SQL, tenantOverview } from "./b3-tenant-one";
import { closeStatus, monthCloseReadiness } from "./b3-month-close";
import { fullBillReadForOrg } from "./j32-full-bill-preview";
import { readMgt180Bills } from "./mgt180-lease-page";
import { readTodayMonthlyTurn } from "./today-v3";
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
  const code = ts.transpileModule(readFileSync(file, "utf8"), { fileName: file, compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } }).outputText;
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

const RENTED = { lease_id: LEASE, currency: "TWD", due: "900000", received: "0" }, ENDED = { lease_id: id(6), currency: "TWD", due: "560000", received: "560000" };
test("今天, the number read alone: the lease-end setting can't be read: no number; off: the rented homes' bills, on: the ended leases' too", async () => {
  const read = (lookup: () => Promise<boolean>) => {
    const { readEndedBills } = load("src/server/today-ended-bills.ts", {
      "./b124-lease-end": setting("leaseEndReadForOrg", "leaseEndEnabledForOrg", lookup), "./b017-custom-role-governance": { guardEffectiveSession: async (s: Session) => s },
      "./db": { tx: async () => [ENDED] },
    }) as typeof import("./today-ended-bills");
    return readTodayMonthlyTurn(session, { context: async () => ({ period: "2030-12", currency: "TWD" }), rows: async () => [RENTED] as never, ended: readEndedBills });
  };
  assert.deepEqual(await read(down), { state: "unavailable" });
  const plain = await read(off), all = await read(on);
  assert.deepEqual([plain, all].map(turn => turn.state === "ready" && turn.data.rows), [[RENTED], [RENTED, ENDED]]);
});

test("今天, the page: the company's settings can't be read: the number stands as unread and its statement isn't sent; off and on as before", async () => {
  const page = async (switches: () => Promise<object>) => {
    const asked: string[] = [], client = { query: async (sql: string) => {
      asked.push(sql);
      if (sql.includes("AS period") && sql.includes("AS books")) return { rows: [{ money: true, lead: true, books: true, live: true, bank: false, period: "2030-12", currency: "TWD" }] };
      if (sql.includes("AS interim")) return { rows: [{ interim: { tickets: 1, rooms: 2, occupied: 1 } }] };
      if (sql.includes("AS bills")) return { rows: [{ bills: [RENTED], ...(sql.includes("AS ended") ? { ended: [ENDED] } : {}) }] };
      return { rows: [] };
    } };
    const run = async (_client: unknown, _user: string, work: () => Promise<unknown>) => work(), read = { status: "fulfilled", value: off };
    const { readTodayPage } = load("src/server/today-page-load.ts", {
      "./company-switches": { readCompanySwitches: switches }, "./b017-custom-role-governance": { guardEffectiveSession: async (s: Session) => s, customRolesAdmitted: () => false },
      "./page-connection": { PageConnection: class { use(work: (on: object) => Promise<unknown>) { return work({ opening: client, client, opened: async () => {} }); } async close() {} } },
      "./db": { txOn: run, svcOn: run }, "./b169-bills": { todayBillsNotice: async () => undefined },
      "./esign/today-reads": { readTodaySignings: async () => ({ signings: read, leaseSteps: read, inviteFailures: read, reminders: read }) },
    }) as typeof import("./today-page-load");
    return { data: await readTodayPage(session), sent: asked.filter(sql => sql.includes("AS bills")).length };
  };
  const failed = await page(down);
  assert.deepEqual([failed.data.monthly, failed.data.failed, failed.sent], [undefined, { monthly: true, interim: false }, 0]);
  assert.deepEqual(failed.data.interim, { tickets: 1, rooms: 2, occupied: 1 }, "the small numbers stay");
  for (const [ended, rows] of [[false, [RENTED]], [true, [RENTED, ENDED]]] as const) {
    const { data, sent } = await page(async () => ({ on: { lease_end_invoices: ended }, flags: { brand_v3: true }, today: false }));
    assert.deepEqual([data.monthly?.rows, data.failed, sent], [rows, { monthly: false, interim: false }, 1]);
  }
});

type Total = { currency: string; billed: string; confirmed: string; open: string; issues: string[] };
/** 月結 of one month: its checks and the page they make. Every other check is clear. */
async function close(lookup: () => Promise<boolean>, totals: Total[], month: { closedAt?: string; v3?: boolean } = {}) {
  const transaction = (async (_user: string, run: (client: Client) => Promise<unknown>) => run({ query: async (sql: string, args: string[]) => {
    if (sql.includes("brand_v3")) return { rows: [{ v2: true, v3: month.v3 ?? true }] };
    if (sql.includes("public.org_members")) return { rowCount: 1 };
    if (sql.includes("month_closes")) return { rows: [{ closedAt: month.closedAt ?? null, notEnded: false, earlier: null }] };
    if (sql === BANK_ADMISSION_SQL_FOR_TEST) return { rows: [{ valid_session: true, valid_scope: true, enabled: false }] };
    if (sql.includes("platform_settings")) return { rows: [{ value: { enabled: false, allowed_org_ids: [] }, feature_flags: { [args[1]]: false } }] };
    if (sql.includes("public.invoices") && sql.includes("public.payment_allocations")) return { rows: totals };
    return { rows: [{ count: 0, repairId: null }] };
  } } as never)) as never;
  const checks = await monthCloseReadiness(session, "2030-11", transaction, lookup);
  return { checks, html: checks && renderToStaticMarkup(<MonthCloseChecklist month="2030-11" today="2030-12" locale="zh-TW" checks={checks} action={async () => {}} />) };
}
const canClose = (html: string | null) => !/<button[^>]*data-testid="close-month-submit"[^>]*disabled/.test(html!);

test("月結: the lease-end setting can't be read: amounts that depend on it are a failed read, and closing is held up exactly as with the setting off", async () => {
  // A draft bill: the sums agree, and the row lists what was billed and received.
  const draft: Total = { currency: "TWD", billed: "900000", confirmed: "400000", open: "500000", issues: ["DRAFT-1"] };
  const plain = await close(off, [draft]), failed = await close(down, [draft]);
  assert.match(plain.html!, /NT\$9,000[^]*NT\$4,000/);
  assert.equal(failed.checks?.totals, null);
  assert.match(failed.html!, /data-check="totals" data-passed="false"[^]*?<p role="alert">/);
  assert.doesNotMatch(failed.html!, /NT\$/);
  assert.deepEqual([plain, failed].map(({ html }) => canClose(html)), [false, false]);
  // Nothing on the page depends on the setting: the month can be closed, as the action allows without asking for the setting.
  const clear: Total = { ...draft, issues: [] };
  assert.deepEqual(await close(down, [clear]), await close(off, [clear]));
  const { checks, html } = await close(down, [clear]);
  assert.ok(closeStatus(checks!).enabled && canClose(html));
  // A closed month stays closed, and a company without 3.0 keeps its page.
  assert.match((await close(down, [], { closedAt: "2030-12-01 08:09" })).html!, /11 月已月結。/);
  assert.equal((await close(down, [draft], { v3: false })).checks, null);
});

test("月結: closing the month itself never asks for the setting", () => {
  const source = readFileSync("src/server/b3-month-close.ts", "utf8"), action = source.slice(source.indexOf("export async function assertMonthCloseReadyOn("));
  assert.match(action, /const checks = await checksOn\(client, session, month\);/);
  assert.doesNotMatch(action.split("\n}")[0], /leaseEnd/);
});

test("the strict readers throw when a lookup fails, and answer like the others when it doesn't", async () => {
  await assert.rejects(fullBillReadForOrg(ORG, down), /connection refused/);
  await assert.rejects(leaseEndReadForOrg(ORG, { v3: down, item: on }), /connection refused/);
  await assert.rejects(leaseEndReadForOrg(ORG, { v3: on, item: down }), /connection refused/);
  for (const [v3, item, expected] of [[on, on, true], [on, off, false], [off, on, false]] as const) assert.equal(await leaseEndReadForOrg(ORG, { v3, item }), expected);
  assert.equal(await fullBillReadForOrg(ORG, on), true);
  assert.equal(await fullBillReadForOrg(ORG, async () => "true"), false);
  assert.equal(await fullBillReadForOrg("x", down), false);
  // These readers take the strict one by default: the tests above hand them their lookup.
  for (const file of ["b3-tenant-one", "mgt180-lease-page"]) assert.match(readFileSync(`src/server/${file}.ts`, "utf8"), /\(deps\.leaseEnd \?\? leaseEndReadForOrg\)\(admitted\.orgId\)/);
  assert.match(readFileSync("src/server/b3-month-close.ts", "utf8"), /leaseEnds: \(orgId: string\) => Promise<boolean> = leaseEndReadForOrg\)/);
});
