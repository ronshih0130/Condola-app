// The money page reads a month step by step: each step looks its rows up by their own key. Sums, rows, their order and the pending reports
// are the same as before, and the number of rows read does not depend on what the database knows about its tables.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { Client } from "pg";
import * as month from "./b3-money-month";
import { B124_BILLS_LIST_SQL_FOR_TEST, B124_BILLS_SUMMARY_SQL_FOR_TEST, B124_REPORTS_LIST_SQL_FOR_TEST, B124_REPORTS_SUMMARY_SQL_FOR_TEST,
  BILL_CURSOR_SQL_FOR_TEST, BILLS_LIST_SQL_FOR_TEST, BILLS_SUMMARY_SQL_FOR_TEST, MONEY_MONTH_FILTER_STATUSES, REPORTS_LIST_SQL_FOR_TEST, REPORTS_SUMMARY_SQL_FOR_TEST } from "./b3-money-month";
import { decisionSession } from "./b062-owner-payments.test.fixture";
import { tx } from "./db";
import { LEASE_MONTHS_BEFORE } from "./fixtures/lease-months-before";
import { MONEY_MONTH_BEFORE, type MonthStatement } from "./fixtures/money-month-before";
import { ORG2_ID, ORG_ID, USERS } from "./ids";
import { readMoneyPage, type MoneyParams } from "./money-page";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
type Way = "off" | "on";
const WAYS = ["off", "on"] as const, KINDS = ["sums", "list", "reportSums", "reportList", "place"] as const;
/** As the page sends them now, without and with ended leases. */
const NOW: Record<Way, Record<MonthStatement, string>> = {
  off: { sums: BILLS_SUMMARY_SQL_FOR_TEST, list: BILLS_LIST_SQL_FOR_TEST, reportSums: REPORTS_SUMMARY_SQL_FOR_TEST, reportList: REPORTS_LIST_SQL_FOR_TEST, place: BILL_CURSOR_SQL_FOR_TEST },
  on: { sums: B124_BILLS_SUMMARY_SQL_FOR_TEST, list: B124_BILLS_LIST_SQL_FOR_TEST, reportSums: B124_REPORTS_SUMMARY_SQL_FOR_TEST, reportList: B124_REPORTS_LIST_SQL_FOR_TEST,
    // This one has a name of its own only since the step by step form; the first test says that it is that form.
    place: (month as { B124_BILL_CURSOR_SQL_FOR_TEST?: string }).B124_BILL_CURSOR_SQL_FOR_TEST ?? MONEY_MONTH_BEFORE.on.place },
};
/** While this is on, the page gets the statements from before. */
let before: string[] | null = null;
const was = new Map(WAYS.flatMap((way) => KINDS.map((kind) => [NOW[way][kind], MONEY_MONTH_BEFORE[way][kind]] as const)));
type Query = (this: Client, ...args: unknown[]) => unknown;
const proto = Client.prototype as unknown as { query: Query }, plainQuery = proto.query;
proto.query = function (...args) {
  const old = typeof args[0] === "string" ? was.get(args[0]) : undefined;
  if (before && old) { before.push(old); args[0] = old; }
  return plainQuery.apply(this, args);
};

let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client, admin: Session;
const q = <T extends object>(sql: string, values: unknown[] = []) => db.query(sql, values).then((r) => r.rows as T[]);
const TABLES = ["organizations", "org_members", "properties", "units", "rooms", "contacts", "leases", "lease_parties", "invoices", "invoice_lines", "payments", "payment_allocations"];
/** Rows only: no notices, no money postings, no checks of the app. */
async function plain<T>(work: () => Promise<T>) {
  for (const t of TABLES) await q(`ALTER TABLE ${t} DISABLE TRIGGER USER`);
  try { return await work(); } finally { for (const t of TABLES) await q(`ALTER TABLE ${t} ENABLE TRIGGER USER`); }
}
test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  for (const { t } of await q<{ t: string }>("SELECT c.oid::regclass::text t FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='r' AND n.nspname IN ('app','public')")) await q(`ALTER TABLE ${t} SET (autovacuum_enabled=false)`);
  const name = new URL(clone.url).pathname.slice(1);
  await q(`ALTER DATABASE "${name}" SET track_functions='all'`);
  admin = await decisionSession(db, USERS.admin, "staff", "admin");
});
test.after(async () => { proto.query = plainQuery; try { await db?.end(); } finally { await clone?.cleanup(); } });

const MONTH = "2026-12", AT = "2026-12-10T04:00:00.000Z";
/** Homes with one lease each and one bill a month up to MONTH, all paid but the last two. Every fifth home has a report that waits: for the
 * older unpaid bill, or for MONTH's when the older one is paid (every tenth). The first tenth of the leases has ended. */
const months = (homes: number, count: number, name: string, org = ORG_ID) => plain(async () => {
  await q(`CREATE TABLE app.${name} AS SELECT n,gen_random_uuid() p,gen_random_uuid() u,gen_random_uuid() l,gen_random_uuid() c FROM generate_series(1,${homes}) n`);
  await q(`CREATE TABLE app.${name}_months AS SELECT h.*,m,gen_random_uuid() i,gen_random_uuid() y,(date '2026-12-01'-m*interval '1 month')::date d,(m>1 OR m=1 AND n%10=0) AS paid FROM app.${name} h,generate_series(0,${count - 1}) m`);
  await q(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone) SELECT p,$1,'Synthetic '||n,'TW','TWD','Asia/Taipei' FROM app.${name}`, [org]);
  await q(`INSERT INTO units(id,org_id,property_id,label) SELECT u,$1,p,'A' FROM app.${name}`, [org]);
  await q(`INSERT INTO contacts(id,org_id,display_name,is_tenant) SELECT c,$1,'Synthetic '||n,true FROM app.${name}`, [org]);
  await q(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,moved_out_on,currency,rent_amount_minor)
    SELECT l,$1,p,u,u,(CASE WHEN n<=$2::int/10 THEN 'ended' ELSE 'active' END)::lease_status,'imported','2025-01-01','2030-01-01',CASE WHEN n<=$2::int/10 THEN date '2026-12-05' END,'TWD',0 FROM app.${name}`, [org, homes]);
  await q(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) SELECT $1,l,c,'primary' FROM app.${name}`, [org]);
  await q(`INSERT INTO invoices(id,org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status,total_minor,paid_minor) SELECT i,$1,p,l,i::text,'TWD',d+4,d,(CASE WHEN paid THEN 'paid' ELSE 'open' END)::invoice_status,1200000,CASE WHEN paid THEN 1200000 ELSE 0 END FROM app.${name}_months`, [org]);
  await q(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) SELECT $1,i,1,'rent','Synthetic',1200000,1200000 FROM app.${name}_months`, [org]);
  await q(`INSERT INTO payments(id,org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,confirmed_by,confirmed_at) SELECT y,$1,p,l,c,'TWD',1200000,d+4,'bank_transfer','confirmed','manager_entry',$2,d+4 FROM app.${name}_months WHERE paid`, [org, USERS.admin]);
  await q(`INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) SELECT $1,y,i,1200000 FROM app.${name}_months WHERE paid`, [org]);
  await q(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_at) SELECT $1,p,l,c,'TWD',1200000,'2026-12-06','bank_transfer','submitted','tenant_portal','2026-12-06'::timestamptz+n*interval '1 minute' FROM app.${name} WHERE n%5=0`, [org]);
});
/** The settings of the page's own reads. */
const staff = <T>(org: string, work: (client: Client) => Promise<T>) => tx(admin.userId, async (client) => { await client.query("SET LOCAL enable_seqscan = off"); return work(client as unknown as Client); }, { orgId: org, environment: "live" });
const valuesFor = (kind: MonthStatement, org: string, lease: string) => kind === "place" ? [org, `${MONTH}-01`, AT, lease] : kind === "list" || kind === "reportList" ? [org, `${MONTH}-01`, AT, null, null, null, 51] : [org, `${MONTH}-01`, AT];
/** How often each statement asked for the permission of a row, as staff. Before and after in one transaction: the counter also holds what
 * the connection did earlier. */
async function permissions(statements: Record<MonthStatement, string>): Promise<Record<MonthStatement, number>> {
  const [{ l }] = await q<{ l: string }>("SELECT lease_id::text l FROM invoices WHERE org_id=$1 AND period_start=$2 ORDER BY due_date,lease_id OFFSET 9 LIMIT 1", [ORG_ID, `${MONTH}-01`]);
  return staff(ORG_ID, async (client) => {
    const calls = async () => Number((await client.query("SELECT coalesce(sum(calls),0) AS n FROM pg_stat_xact_user_functions WHERE schemaname='app' AND funcname='is_member'")).rows[0].n);
    const out = {} as Record<MonthStatement, number>;
    for (const kind of KINDS) { const from = await calls(); await client.query(statements[kind], valuesFor(kind, ORG_ID, l)); out[kind] = await calls() - from; }
    return out;
  });
}
const leasesNow = async () => Number((await q<{ n: string }>("SELECT count(*) AS n FROM leases WHERE org_id=$1 AND status<>'draft'", [ORG_ID]))[0].n);

// These cases come first, while the database has the few rows of the demo data: its statistics know almost none, as right after an import.
test("statistics that know almost no rows: twice the homes, twice the rows read; the statements from before read four times as many", async (t) => {
  await q("ANALYZE");
  await months(30, 12, "zz_first"); const few = await leasesNow(), first = { off: await permissions(NOW.off), on: await permissions(NOW.on) }, old = await permissions(MONEY_MONTH_BEFORE.on);
  await months(few, 12, "zz_second"); const second = { off: await permissions(NOW.off), on: await permissions(NOW.on) };
  t.diagnostic(`${few} leases: before ${JSON.stringify(old)}, now ${JSON.stringify(first)}; ${few * 2} leases: now ${JSON.stringify(second)}`);
  for (const way of WAYS) for (const kind of KINDS) {
    // One lease of the month: its own row, its home, its property, the month's bill with the share and the payment that paid it. A list adds up to 51 rows' details.
    assert.ok(second[way][kind] <= few * 2 * 16 + 1_000, `${kind}, ended leases ${way}: the permission of a row was asked ${second[way][kind]} times for ${few * 2} leases`);
    assert.ok(second[way][kind] <= first[way][kind] * 2.2 + 50, `${kind}, ended leases ${way}: from ${first[way][kind]} to ${second[way][kind]} times`);
    assert.ok(old[kind] > few * 16 + 1_000, `${kind}: the statement from before stays within the limit too: ${old[kind]}`);
    assert.notEqual(NOW[way][kind], MONEY_MONTH_BEFORE[way][kind]);
  }
});

test("a longer history, and many rows of another company, change nothing: only the shown month is read", async (t) => {
  await q("ANALYZE"); const now = { off: await permissions(NOW.off), on: await permissions(NOW.on) }, leases = await leasesNow();
  await months(300, 12, "zz_others", ORG2_ID); await q("ANALYZE"); const others = { off: await permissions(NOW.off), on: await permissions(NOW.on) };
  // Three more years of paid bills for every home of this company that has no pending report.
  await plain(async () => {
    await q("CREATE TABLE app.zz_years AS SELECT x.*,gen_random_uuid() bill,gen_random_uuid() pay,(date '2025-01-01'-k*interval '1 month')::date old FROM (SELECT * FROM app.zz_first UNION ALL SELECT * FROM app.zz_second) x,generate_series(1,36) k WHERE n%5<>0");
    await q("INSERT INTO invoices(id,org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status,total_minor,paid_minor) SELECT bill,$1,p,l,bill::text,'TWD',old+4,old,'paid',1200000,1200000 FROM app.zz_years", [ORG_ID]);
    await q("INSERT INTO payments(id,org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,confirmed_by,confirmed_at) SELECT pay,$1,p,l,c,'TWD',1200000,old+4,'bank_transfer','confirmed','manager_entry',$2,old+4 FROM app.zz_years", [ORG_ID, USERS.admin]);
    await q("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) SELECT $1,pay,bill,1200000 FROM app.zz_years", [ORG_ID]);
  });
  await q("ANALYZE"); const years = { off: await permissions(NOW.off), on: await permissions(NOW.on) }, old = await permissions(MONEY_MONTH_BEFORE.off);
  t.diagnostic(`${leases} leases: ${JSON.stringify(now)}; with 3,600 bills of others ${JSON.stringify(others)}; with three more years ${JSON.stringify(years)}, before ${JSON.stringify(old)}`);
  for (const way of WAYS) for (const kind of KINDS) {
    assert.ok(others[way][kind] <= now[way][kind] + 50, `${kind}, ended leases ${way}: rows of others are read, ${now[way][kind]} to ${others[way][kind]}`);
    assert.ok(years[way][kind] <= now[way][kind] + 2_500, `${kind}, ended leases ${way}: the older bills are read, ${now[way][kind]} to ${years[way][kind]}`);
    assert.ok(old[kind] > now.off[kind] + 2_500, `${kind}: the statement from before stays within the limit too: ${old[kind]}`);
  }
});

test("the page shows the same as before: every tab, both pages, a link to one bill, the default month, with and without ended leases", async (t) => {
  await q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object('brand_v3',true,'brand_v2',true) WHERE id=$1", [ORG_ID]);
  // Without the three years again: the statements from before have to answer within the page's own time limit.
  await plain(async () => { await q("DELETE FROM payment_allocations WHERE payment_id IN (SELECT pay FROM app.zz_years)"); await q("DELETE FROM payments WHERE id IN (SELECT pay FROM app.zz_years)"); await q("DELETE FROM invoices WHERE id IN (SELECT bill FROM app.zz_years)"); }); await q("ANALYZE");
  for (const key of ["brand_v2", "brand_v3"]) await q("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, ORG_ID]);
  const last = (await q<{ l: string }>("SELECT lease_id::text l FROM invoices i JOIN leases x ON x.id=i.lease_id WHERE i.org_id=$1 AND i.period_start=$2 AND x.status='active' ORDER BY i.due_date DESC,i.lease_id DESC LIMIT 1", [ORG_ID, `${MONTH}-01`]))[0].l;
  const visits: MoneyParams[] = [{ month: MONTH }, {}, { month: "2026-11" }, { month: "2027-01" }, { month: MONTH, bill: last }, ...["yours", "overdue", "future", "paid", "needs_overdue", "needs_reported", "needs_due_today"].map((tab) => ({ month: MONTH, tab }))];
  // The end of November in Taipei is still its last day in UTC: the page asks for one month, learns the date and asks for the next.
  const read = (params: MoneyParams, leaseEnd: boolean) => readMoneyPage(admin, params, { leaseEnd, now: () => new Date("2026-11-30T17:00:00.000Z"), fullBill: async () => false });
  let reports = 0, bills = 0;
  for (const leaseEnd of [false, true]) for (const params of visits) {
    const about = `${JSON.stringify(params)}, ended leases ${leaseEnd}`, now = await read(params, leaseEnd), seen: string[] = []; before = seen;
    const old = await read(params, leaseEnd).finally(() => { before = null; });
    assert.ok(seen.length >= 4, `${about}: four statements or more`); assert.deepEqual(now, old, about);
    assert.ok(now.bills.state === "ready" && now.reports.state === "ready", about);
    reports += now.reports.attachedCount; bills += now.bills.rows.length;
    if (now.bills.nextCursor && params.month) { const next = { ...params, bill: undefined, cursor: now.bills.nextCursor }, page = await read(next, leaseEnd); before = []; assert.deepEqual(page, await read(next, leaseEnd).finally(() => { before = null; }), `${about}, second page`); bills += page.bills.state === "ready" ? page.bills.rows.length : 0; }
  }
  t.diagnostic(`${visits.length * 2} visits, ${bills} bills and ${reports} reports attached to the shown month`); assert.ok(reports > 20 && bills > 300);
});

type Step = [from: string, to: string];
/** Mistakes that a change of these statements could make. Each of them has to be noticed. */
const WRONG: Record<string, { step: Step; kinds: readonly MonthStatement[] }> = {
  "a payment that is not confirmed counts": { step: ["AND p.status = 'confirmed'", ""], kinds: ["sums", "list"] },
  "the bills of the next month's first day count": { step: ["i.period_start < ($2::date + interval '1 month')::date", "i.period_start <= ($2::date + interval '1 month')::date"], kinds: ["list"] },
  "the month begins a day late": { step: ["i.period_start >= $2::date", "i.period_start > $2::date"], kinds: ["sums", "list"] },
  "older months of a lease with a report are not read": { step: ["OR i.lease_id = ANY(ARRAY(SELECT r.lease_id FROM report_leases r))", ""], kinds: ["sums", "list"] },
  "the lease of a bill that a report is allocated to is not read": { step: ["SELECT i.lease_id FROM pending_reports p\n", "SELECT i.lease_id FROM (SELECT * FROM pending_reports WHERE false) p\n"], kinds: ["reportList"] },
  "leases with bills in two currencies are not looked for": { step: ["i.currency <> l.currency", "false"], kinds: ["reportSums"] },
  "the day of the home's property decides, not of the lease's": { step: ["CASE WHEN t.lease_property_id = pr.id THEN pr.timezone ELSE lp.timezone END", "pr.timezone"], kinds: ["sums"] },
  "a whole home with rooms counts": { step: ["WHERE rx.org_id = $1 AND rx.archived_at IS NULL", "WHERE false"], kinds: ["sums"] },
  "a report's own shares are not looked at": { step: ["pa WHERE pa.org_id = $1)\n), selected_bill_facts", "pa WHERE false)\n), selected_bill_facts"], kinds: ["reportList"] },
  "the page begins with the row it ended on": { step: ["(b.due_date, b.lease_id) > (", "(b.due_date, b.lease_id) >= ("], kinds: ["list"] },
  "the tenant is any person of the lease": { step: ["AND lp.role = 'primary'", ""], kinds: ["list"] },
};
const WRONG_ENDED: typeof WRONG = {
  "an archived room counts for a lease that runs": { step: ["(r.archived_at IS NULL OR", "(true OR"], kinds: ["sums"] },
  "an archived property counts for a lease that runs": { step: ["(pr.archived_at IS NULL OR", "(true OR"], kinds: ["sums"] },
  "a month of an ended lease goes with its archived property": { step: ["pr.archived_at IS NULL OR t.lease_status IN ('ended','terminated','cancelled')", "pr.archived_at IS NULL"], kinds: ["sums"] },
  "what was received on an ended lease does not count": { step: [" OR coalesce(a.confirmed, 0) + i.deposit_settled_minor > 0)\n", ")\n"], kinds: ["sums"] },
  "what was received before a write-off does not count": { step: ["CASE WHEN i.status = 'written_off' THEN coalesce(a.confirmed, 0) ELSE 0 END AS received", "0 AS received"], kinds: ["sums"] },
  "what was received on a voided bill counts": { step: ["CASE WHEN i.status = 'written_off' THEN coalesce(a.confirmed, 0) ELSE 0 END AS received", "coalesce(a.confirmed, 0) AS received"], kinds: ["sums"] },
  "a stopped bill of another month counts": { step: ["AND i.period_start >= $2::date AND i.period_start < ($2::date + interval '1 month')::date OFFSET 0) i ON", "OFFSET 0) i ON"], kinds: ["list"] },
  "a bill that is paid can still be collected": { step: ["i.status IN ('open','partially_paid') AND i.balance_minor > 0 AND i.total_minor > 0\n     AND i.period_start IS NOT NULL AND date_trunc", "i.status <> 'draft' AND i.total_minor > 0\n     AND i.period_start IS NOT NULL AND date_trunc"], kinds: ["list"] },
  "a bill of an ended lease that is only marked as paid counts": { step: ["AND x.period_start IS NOT NULL AND", "OR x.period_start IS NOT NULL AND"], kinds: ["sums"] },
  "a report on the lease does not keep its bill from being stopped": { step: ["WHERE sp.org_id = $1 AND sp.status = 'submitted'", "WHERE false"], kinds: ["list"] },
};
/** Without lease_end_invoices. */
const WRONG_OFF: typeof WRONG = {
  "an archived room counts": { step: ["ON r.org_id = $1 AND r.archived_at IS NULL", "ON r.org_id = $1"], kinds: ["sums"] },
  "an archived property counts": { step: ["ON pr.org_id = $1 AND pr.archived_at IS NULL", "ON pr.org_id = $1"], kinds: ["sums"] },
};
/** The same for the statement of the lease page: every bill of one lease. */
const LEASE_NOW = { off: month.LEASE_MONTHS_SQL, on: month.B124_LEASE_MONTHS_SQL };
const WRONG_LEASE: Record<string, { step: Step; on?: true }> = {
  "a payment that is not confirmed counts for the lease": { step: ["AND p.status = 'confirmed'", ""] },
  "a stopped bill counts": { step: ["i.status NOT IN ('draft','void','written_off')", "i.status <> 'draft'"] },
  "a bill of nothing counts": { step: ["AND i.total_minor > 0 AND i.period_start IS NOT NULL\n), bill_rows", "AND i.period_start IS NOT NULL\n), bill_rows"] },
  "a bill without a month counts": { step: ["AND i.total_minor > 0 AND i.period_start IS NOT NULL\n), bill_rows", "AND i.total_minor > 0\n), bill_rows"] },
  "the lease's own reports are not looked for": { step: ["WHERE p.lease_id = $4::uuid OFFSET 0) p WHERE", "WHERE p.lease_id = $4::uuid OFFSET 0) p WHERE false AND"] },
  "a report of another lease for a bill of this one is not looked for": { step: ["p ON p.lease_id IS DISTINCT FROM $4::uuid", "p ON false"] },
  "a report that no longer waits counts": { step: ["AND p.status = 'submitted'", ""] },
  "a payment that staff recorded counts as a report": { step: ["AND p.source = 'tenant_portal'", ""] },
  "a report's own shares are not looked at on the lease page": { step: ["pa WHERE pa.org_id = $1)\n), selected_bill_facts", "pa WHERE false)\n), selected_bill_facts"] },
  "a report waits for a paid bill": { step: ["AND b.confirmed + b.settled < b.total\n       ORDER BY", "\n       ORDER BY"] },
  "a report waits for a bill in another currency": { step: ["AND b.currency = p.currency ", ""] },
  "a report waits for the last bill": { step: ["ORDER BY b.due_date, b.month, b.lease_id LIMIT 1", "ORDER BY b.due_date DESC, b.month, b.lease_id LIMIT 1"] },
  "an ended lease has no bills": { step: ["l.status IN ('pending_signature','active','ended','terminated','cancelled')", "l.status IN ('pending_signature','active')"] },
  "an archived room hides the bills": { step: ["r\n      ON r.org_id = $1\n", "r\n      ON r.org_id = $1 AND r.archived_at IS NULL\n"] },
  "an archived property hides the bills": { step: ["pr\n      ON pr.org_id = $1\n", "pr\n      ON pr.org_id = $1 AND pr.archived_at IS NULL\n"] },
  "the day of the home's property decides on the lease page": { step: ["CASE WHEN t.lease_property_id = pr.id THEN pr.timezone ELSE lp.timezone END", "pr.timezone"] },
  "only void bills are stopped": { step: ["WHERE i.status IN ('void','written_off')", "WHERE i.status = 'void'"], on: true },
  "a stopped bill of nothing counts": { step: ["WHERE i.status IN ('void','written_off') AND i.total_minor > 0", "WHERE i.status IN ('void','written_off')"], on: true },
  "a stopped bill without a month counts": { step: ["AND i.period_start IS NOT NULL OFFSET 0) i ON", "OFFSET 0) i ON"], on: true },
  "what was received before a write-off does not count on the lease page": { step: ["CASE WHEN i.status = 'written_off' THEN coalesce(a.confirmed, 0) ELSE 0 END AS received", "0 AS received"], on: true },
  "what was received on a voided bill counts on the lease page": { step: ["CASE WHEN i.status = 'written_off' THEN coalesce(a.confirmed, 0) ELSE 0 END AS received", "coalesce(a.confirmed, 0) AS received"], on: true },
  "the first stop names the month": { step: ["ORDER BY s.updated_at DESC, s.id DESC", "ORDER BY s.updated_at, s.id"], on: true },
  "the lines of a stopped bill are not looked at": { step: ["il WHERE il.org_id = $1 AND il.charge_type", "il WHERE false AND il.charge_type"], on: true },
};

test("random companies: the same sums to the cent, rows, order and reports as before, for staff", async (t) => {
  const seed = process.env.MONEY_MONTH_SEED ? Number(process.env.MONEY_MONTH_SEED) : 812_1223; let state = seed, count = 0;
  const pick = (n: number) => { state = (state * 1103515245 + 12345) % 2147483648; return Math.floor(state / 65536) % n; }, one = <T>(from: readonly T[]) => from[pick(from.length)];
  const told = new Map([...Object.keys(WRONG), ...Object.keys(WRONG_ENDED), ...Object.keys(WRONG_OFF), ...Object.keys(WRONG_LEASE)].map((name) => [name, 0])), met = { bills: 0, reports: 0, stopped: 0, currencies: 0, unavailable: 0, ended: 0, leaseMonths: 0, leaseReports: 0, leaseStops: 0 }, slowest = { before: 0, now: 0 };
  // Every row of the random companies: written as lists, one statement for each table.
  const rows = async (table: string, columns: string, list: unknown[]) => { if (list.length) await q(`INSERT INTO ${table}(${columns}) SELECT ${columns} FROM jsonb_populate_recordset(NULL::${table},$1::jsonb)`, [JSON.stringify(list)]); };
  // The old statements are slow, so there are few companies, and what is rare is placed on purpose: every kind of lease, each time zone,
  // an archived property, bills in two currencies, a lease and its home in properties where the date differs, an archived room and a home
  // with rooms that both have a running lease, a report for another lease's bill, and the four moments around midnight. MONEY_MONTH_COMPANIES=24 compares as many as at first.
  const COMPANIES = Number(process.env.MONEY_MONTH_COMPANIES ?? 4), ZONES = ["Asia/Taipei", "Pacific/Honolulu", "Pacific/Kiritimati"], perCompany: string[] = [];
  for (let round = 0; round < COMPANIES; round++) {
    const began = performance.now(), toldBefore = [...told.values()].reduce((a, b) => a + b, 0);
    const org = randomUUID(), other = randomUUID(), about = `round ${round}, MONEY_MONTH_SEED=${seed}`;
    // Before and after midnight in Taipei, where Honolulu is a day behind and Kiritimati a day ahead.
    const at = ["2026-12-09T15:59:59.999Z", "2026-12-09T16:00:00.000Z", "2026-12-10T09:59:00.000Z", "2026-12-10T10:00:00.000Z"][round % 4];
    const day = (p: { timezone: string }) => new Date(at).toLocaleDateString("en-CA", { timeZone: p.timezone });
    await plain(async () => {
      for (const org_id of [org, other]) {
        const properties = [0, 1, 2].map((n) => ({ id: randomUUID(), org_id, name: `Synthetic ${n}`, country_code: "TW", currency: "TWD", timezone: ZONES[(n + round) % 3], archived_at: n < 2 || round % 2 === 0 && pick(8) ? null : "2026-06-01" }));
        const units = properties.flatMap((p, n) => ["A", "B"].map((label) => ({ id: randomUUID(), org_id, property_id: p.id, label, rental_mode: ["whole_unit", "by_room", one(["whole_unit", "by_room"])][n] })));
        const rooms = units.flatMap((u) => ["1", "2"].slice(u === units[2] || u === units[3] ? 0 : pick(3)).map((label) => ({ id: randomUUID(), org_id, unit_id: u.id, label, archived_at: label === "1" && u === units[2] || !(label === "1" && u === units[3]) && !pick(3) ? "2026-06-01" : null })));
        // One lease after the other for each home or room; only two of them can be running or waiting for a signature at once.
        const leases = [...units.map((u) => ({ u, room: null as string | null })), ...rooms.map((r) => ({ u: units.find((u) => u.id === r.unit_id)!, room: r.id as string | null }))].flatMap(({ u, room }, k) => [0, 1].map((n) => {
          const status = n ? ["active", "active", "pending_signature", "draft"][(k + round) % 4] : ["ended", "terminated", "cancelled"][(k + round) % 3], left = !n && pick(2) ? `2026-1${pick(3)}-0${1 + pick(9)}` : null;
          return { id: randomUUID(), org_id, property_id: pick(8) ? u.property_id : one(properties).id, unit_id: u.id, target_unit_id: room ? null : u.id, target_room_id: room, status, esign_status: "imported", start_date: n ? "2026-10-01" : "2026-01-01", end_date: n ? null : "2026-09-30",
            terminated_on: status === "terminated" ? left : null, moved_out_on: status === "terminated" ? null : left, currency: pick(5) ? "TWD" : "USD", rent_amount_minor: 0 };
        }));
        // The running leases of the first two homes. The first belongs to a property where it is another day: its bills are due on the earlier of both.
        const away = leases[1], both = leases[3], shutRoom = rooms.find((r) => r.unit_id === units[2].id)!, shut = leases.filter((l) => l.target_room_id === shutRoom.id)[1], roomed = leases[7], elsewhere = properties.find((p) => day(p) !== day(properties[0]))!; for (const l of [away, both, shut, roomed]) l.status = "active"; away.property_id = elsewhere.id;
        const dueAway = [day(properties[0]), day(elsewhere)].sort()[0];
        const contacts = leases.flatMap((l) => ["primary", "co_tenant"].slice(pick(3)).map((role) => ({ id: randomUUID(), org_id, display_name: `Synthetic ${randomUUID()}`, is_tenant: true, lease_id: l.id, role })));
        // Every other company has months with bills in two currencies, which makes the page unavailable; the others have none.
        const two = round % 2 === 1;
        const invoices = leases.flatMap((l) => Array.from({ length: l === away ? 2 : l === both && two ? 6 : 3 + pick(6) }, (_, n) => {
          const status = one(["open", "open", "open", "partially_paid", "paid", "paid", "draft", "void", "written_off"]), total_minor = one([1200000, 1200000, 85000, 33333, 1, 0, "9007199254740993"]), start = one(["2026-10-01", "2026-10-31", "2026-11-01", "2026-11-15", "2026-11-30", "2026-12-01", "2026-12-01", "2026-12-15", "2026-12-31", "2027-01-01", "2027-01-31", null]);
          return { id: randomUUID(), org_id, property_id: l.property_id, lease_id: l.id, invoice_number: randomUUID(), currency: two && !pick(12) ? (l.currency === "TWD" ? "USD" : "TWD") : l.currency, issue_date: "2026-10-01", due_date: one(["2026-11-05", "2026-12-01", "2026-12-09", "2026-12-10", "2026-12-10", "2026-12-11", "2027-01-05"]), period_start: start, status,
            total_minor, paid_minor: status === "paid" ? total_minor : status === "partially_paid" || !pick(6) ? 1 : 0, source: one(["recurring", "recurring", "utility", "one_off"]), einvoice_status: pick(8) ? "not_applicable" : one(["issued", "allowance_issued", "voided"]), void_reason: status === "void" ? "Synthetic" : null, created_at: "2026-10-01", updated_at: `2026-12-0${1 + pick(9)}`,
            ...(l === away ? { status: "open", total_minor: 1200000, paid_minor: 0, void_reason: null, currency: l.currency, period_start: ["2026-11-01", "2026-12-01"][n], due_date: dueAway } : {}),
            ...((l === shut || l === roomed) && n < 2 ? { status: "open", total_minor: 85000, paid_minor: 0, void_reason: null, currency: l.currency, period_start: ["2026-11-01", "2026-12-01"][n] } : {}),
            ...(l === both && two ? { status: "open", total_minor: 85000, paid_minor: 0, void_reason: null, currency: ["TWD", "USD"][n % 2], period_start: ["2026-10-01", "2026-12-01", "2027-01-01"][n >> 1] } : {}) };
        }));
        const lines = invoices.flatMap((i) => Array.from({ length: pick(3) }, (_, n) => ({ id: randomUUID(), org_id, invoice_id: i.id, line_no: n + 1, charge_type: one(["rent", "rent", "utility", "add_on", "credit"]), description: "Synthetic", quantity: 1, unit_amount_minor: 1, amount_minor: 1 })));
        const payments = leases.flatMap((l) => Array.from({ length: 2 + pick(5) }, () => {
          const source = one(["tenant_portal", "tenant_portal", "manager_entry", "bank_import"]), status = source === "tenant_portal" ? one(["submitted", "submitted", "confirmed", "confirmed", "rejected", "reversed", "withdrawn", "replaced"]) : one(["confirmed", "confirmed", "confirmed", "reversed", "submitted"]), sure = status === "confirmed" || status === "reversed";
          return { id: randomUUID(), org_id, property_id: l.property_id, lease_id: l.id, payer_contact_id: contacts.find((c) => c.lease_id === l.id)?.id ?? null, currency: pick(6) ? l.currency : one(["TWD", "USD"]), amount_minor: one([1200000, 85000, 33333, 1]), paid_on: `2026-1${1 + pick(2)}-0${1 + pick(9)}`, method: "bank_transfer", status, source, is_deposit: false,
            submitted_at: `2026-12-0${1 + pick(4)}T0${pick(3)}:00:00.123456Z`, confirmed_by: sure ? USERS.admin : null, confirmed_at: sure ? "2026-12-05" : null, rejected_reason: status === "rejected" ? "Synthetic" : null, tenant_changed_at: status === "withdrawn" || status === "replaced" ? "2026-12-05" : null, created_at: "2026-12-01", updated_at: "2026-12-01" };
        }));
        // A share can pay a bill in full, in part or too much, of any month, and now and then a bill of another lease.
        const seen = new Set<string>(), shares = payments.flatMap((p) => Array.from({ length: p.status === "submitted" && pick(3) ? 0 : pick(4) }, () => {
          const own = invoices.filter((i) => i.lease_id === p.lease_id), i = pick(7) ? one(own) : one(invoices), key = `${p.id} ${i.id}`; if (seen.has(key)) return []; seen.add(key);
          return [{ id: randomUUID(), org_id, payment_id: p.id, invoice_id: i.id, amount_minor: one([1200000, 600000, 85000, 33333, 1]), created_at: "2026-12-01" }];
        }).flat());
        // November's bill of `away` has no report of its own lease, only one of the lease next door.
        const next = payments.find((p) => p.lease_id === both.id)!; for (const p of payments) if (p.lease_id === away.id) p.lease_id = both.id;
        Object.assign(next, { status: "submitted", source: "tenant_portal", currency: away.currency, confirmed_by: null, confirmed_at: null, rejected_reason: null, tenant_changed_at: null });
        for (let i = shares.length - 1; i >= 0; i--) if (shares[i].payment_id === next.id || invoices.some((v) => v.lease_id === away.id && v.id === shares[i].invoice_id)) shares.splice(i, 1);
        shares.push({ id: randomUUID(), org_id, payment_id: next.id, invoice_id: invoices.find((i) => i.lease_id === away.id && i.period_start === "2026-11-01")!.id, amount_minor: 85000, created_at: "2026-12-01" });
        await q("INSERT INTO organizations(id,name,country_code,default_currency,timezone) VALUES($1,'Synthetic','TW','TWD',$2)", [org_id, one(["Asia/Taipei", "UTC"])]);
        await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')", [org_id, USERS.admin]);
        const keys = (list: object[]) => Object.keys(list[0]).join(",");
        await rows("properties", keys(properties), properties); await rows("units", keys(units), units);
        if (rooms.length) await q("INSERT INTO rooms(id,org_id,unit_id,label,archived_at) SELECT id,org_id,unit_id,label,archived_at FROM jsonb_populate_recordset(NULL::rooms,$1::jsonb)", [JSON.stringify(rooms)]);
        await rows("leases", keys(leases), leases); await rows("contacts", "id,org_id,display_name,is_tenant", contacts);
        await q("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) SELECT org_id,lease_id,contact_id,role FROM jsonb_populate_recordset(NULL::lease_parties,$1::jsonb)", [JSON.stringify(contacts.map((c) => ({ org_id, lease_id: c.lease_id, contact_id: c.id, role: c.role })))]);
        await rows("invoices", keys(invoices), invoices); await rows("invoice_lines", keys(lines), lines); await rows("payments", keys(payments), payments); await rows("payment_allocations", keys(shares), shares);
      }
    });
    for (const table of TABLES) await q(`ANALYZE ${table}`);
    await staff(org, async (client) => {
      await client.query("SET LOCAL statement_timeout = '30s'");
      const ask = async (sql: string, values: unknown[]) => (await client.query(sql, values)).rows as Record<string, unknown>[];
      const timed = async (which: "before" | "now", sql: string, values: unknown[]) => { const from = performance.now(), out = await ask(sql, values); slowest[which] = Math.max(slowest[which], Math.round(performance.now() - from)); return out; };
      for (const way of WAYS) for (const month of ["2026-10-01", "2026-11-01", "2026-12-01", "2027-01-01", "2027-02-01"]) {
        const base = [org, month, at], all: { kind: MonthStatement; values: unknown[]; old: Record<string, unknown>[] }[] = [];
        const same = async (kind: MonthStatement, values: unknown[]) => {
          const old = await timed("before", MONEY_MONTH_BEFORE[way][kind], values), now = await timed("now", NOW[way][kind], values); count++;
          assert.deepEqual(now, old, `${about}, ${kind}, ended leases ${way}, ${month}, ${JSON.stringify(values.slice(3))}`); all.push({ kind, values, old }); return old;
        };
        const [sums] = await same("sums", base), [waiting] = await same("reportSums", base);
        met.bills += Number(sums.all_count); met.unavailable += Number(sums.invalid_currencies) + Number(waiting.invalid_currencies) ? 1 : 0; met.currencies += (sums.totals as unknown[]).length > 1 ? 1 : 0;
        const list = await same("list", [...base, null, null, null, 51]);
        met.stopped += list.filter((row) => row.stop_count).length; met.ended += list.filter((row) => row.lease_ended).length;
        for (const status of [...MONEY_MONTH_FILTER_STATUSES, "stopped"]) await same("list", [...base, status, null, null, 51]);
        // Page by page, three rows at a time.
        for (let row = list[2], n = 0; row && n < 4; n++) { const next = await same("list", [...base, null, row.dueDate, row.leaseId, 3]); row = next[2]; }
        const reports = await same("reportList", [...base, null, null, null, 51]); met.reports += reports.length;
        for (let row = reports[2], n = 0; row && n < 3; n++) { const next = await same("reportList", [...base, row.attachment === "other" ? 0 : 1, row.submittedAt, row.id, 3]); row = next[2]; }
        for (const row of [list[1], list[list.length - 1]]) if (row) await same("place", [...base, row.leaseId]);
        await same("place", [...base, randomUUID()]);
        for (const [name, { step: [from, to], kinds }] of Object.entries(way === "on" ? { ...WRONG, ...WRONG_ENDED } : { ...WRONG, ...WRONG_OFF })) for (const { kind, values, old } of all.filter((x) => kinds.includes(x.kind))) {
          if (told.get(name)! > 3) break; // Noticed often enough: the time goes to the others.
          const wrong = NOW[way][kind].replaceAll(from, to); assert.notEqual(wrong, NOW[way][kind], `${name}: nothing to change in ${kind}`);
          if (!isDeepStrictEqual(await ask(wrong, values), old)) told.set(name, told.get(name)! + 1);
        }
      }
      // The lease page: each lease of the company, and one of the other company.
      const leases = [...await ask("SELECT id::text FROM leases WHERE org_id=$1 ORDER BY id", [org]), ...(await q<{ id: string }>("SELECT id::text FROM leases WHERE org_id=$1 AND status<>'draft' ORDER BY id LIMIT 1", [other]))].map((row) => row.id);
      for (const way of WAYS) for (const lease of leases) {
        const values = [org, "2026-12-01", at, lease], old = await timed("before", LEASE_MONTHS_BEFORE[way], values), now = await timed("now", LEASE_NOW[way], values); count++;
        assert.deepEqual(now, old, `${about}, lease page, ended leases ${way}, ${lease}`); if (lease === leases[leases.length - 1]) assert.deepEqual(now, []);
        met.leaseMonths += old.length; met.leaseReports += old.filter((row) => row.reportId).length; met.leaseStops += old.filter((row) => row.stopCount).length;
        for (const [name, { step: [from, to], on }] of Object.entries(WRONG_LEASE)) {
          if (told.get(name)! > 3 || on && way === "off") continue;
          const wrong = LEASE_NOW[way].replaceAll(from, to); assert.notEqual(wrong, LEASE_NOW[way], `${name}: nothing to change`);
          if (!isDeepStrictEqual(await ask(wrong, values), old)) told.set(name, told.get(name)! + 1);
        }
      }
    });
    perCompany.push(`${Math.round(performance.now() - began)} ms, ${[...told.values()].reduce((a, b) => a + b, 0) - toldBefore} noticed`);
  }
  t.diagnostic(`MONEY_MONTH_SEED=${seed}, ${COMPANIES} companies: ${perCompany.join("; ")}`);
  t.diagnostic(`${count} statements compared, slowest in ms ${JSON.stringify(slowest)}; met: ${JSON.stringify(met)}; mistakes noticed: ${JSON.stringify(Object.fromEntries(told))}`);
  for (const [name, n] of Object.entries(met)) assert.ok(n > 10, `${name}: only ${n} in all companies`);
  for (const [name, times] of told) assert.ok(times > 3, `"${name}" was noticed ${times} times, MONEY_MONTH_SEED=${seed}`);
});
