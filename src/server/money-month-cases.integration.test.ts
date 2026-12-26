// One company with every kind of lease, bill, payment and report that the money page's month knows, by name: the amounts are written out, and the
// statements answer the same as in their plain form, for staff and for people who may see a part of the rows or none. Synthetic data only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { Client } from "pg";
import { B124_BILL_CURSOR_SQL_FOR_TEST, B124_BILLS_LIST_SQL_FOR_TEST, B124_BILLS_SUMMARY_SQL_FOR_TEST, B124_REPORTS_LIST_SQL_FOR_TEST, B124_REPORTS_SUMMARY_SQL_FOR_TEST,
  BILL_CURSOR_SQL_FOR_TEST, BILLS_LIST_SQL_FOR_TEST, BILLS_SUMMARY_SQL_FOR_TEST, MONEY_MONTH_FILTER_STATUSES, type MoneyFilteredTotal, type MoneyMonthBill, moneyMonthBills, moneyMonthReports, moneyMonthStatus, REPORTS_LIST_SQL_FOR_TEST, REPORTS_SUMMARY_SQL_FOR_TEST } from "./b3-money-month";
import { brandProperty } from "./b3-property";
import { filteredMoneyTotal } from "../components/v3/m/money/wide-money";
import { rowUrgencies } from "../components/v3/m/properties/overview-rules";
import { roomCells, todoRows } from "../components/v4/property-rules";
import { decisionSession } from "./b062-owner-payments.test.fixture";
import { tx } from "./db";
import { moneyLabel } from "./format";
import { MONEY_MONTH_BEFORE, type MonthStatement } from "./fixtures/money-month-before";
import { readMgt172RoomRows } from "./mgt172-room-rows";
import { moneyBillMatchesTab, moneyReadStatus, readMoneyPage, type MoneyParams, type MoneyTab } from "./money-page";
import { propertyDetail, rentRoll } from "./queries";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
type Way = "off" | "on";
const WAYS = ["off", "on"] as const, KINDS = ["sums", "list", "reportSums", "reportList", "place"] as const;
const NOW: Record<Way, Record<MonthStatement, string>> = {
  off: { sums: BILLS_SUMMARY_SQL_FOR_TEST, list: BILLS_LIST_SQL_FOR_TEST, reportSums: REPORTS_SUMMARY_SQL_FOR_TEST, reportList: REPORTS_LIST_SQL_FOR_TEST, place: BILL_CURSOR_SQL_FOR_TEST },
  on: { sums: B124_BILLS_SUMMARY_SQL_FOR_TEST, list: B124_BILLS_LIST_SQL_FOR_TEST, reportSums: B124_REPORTS_SUMMARY_SQL_FOR_TEST, reportList: B124_REPORTS_LIST_SQL_FOR_TEST, place: B124_BILL_CURSOR_SQL_FOR_TEST },
};
/** While this is on, the page gets the statements in their plain form. */
let plainForm: number | null = null;
const was = new Map(WAYS.flatMap((way) => KINDS.map((kind) => [NOW[way][kind], MONEY_MONTH_BEFORE[way][kind]] as const)));
type Query = (this: Client, ...args: unknown[]) => unknown;
const proto = Client.prototype as unknown as { query: Query }, realQuery = proto.query;
proto.query = function (...args) {
  const old = typeof args[0] === "string" ? was.get(args[0]) : undefined;
  if (plainForm !== null && old) { plainForm++; args[0] = old; }
  return realQuery.apply(this, args);
};

let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
type Row = Record<string, unknown>;
const q = <T extends object = Row>(sql: string, values: unknown[] = []) => db.query(sql, values).then((r) => r.rows as T[]);
const TABLES = ["properties", "units", "rooms", "contacts", "leases", "lease_parties", "property_owners", "invoices", "invoice_lines", "payments", "payment_allocations"] as const;
type Table = (typeof TABLES)[number];
const MONTH = "2026-12-01", AT = "2026-12-10T04:00:00.000Z";
const OURS = randomUUID(), OTHER = randomUUID();

type Home = { p: string; u: string; r: string | null; l: string; c: string; name: string };
/** Rows of one company, written in one go. */
function company(org_id: string, name: string, unit: number) {
  const out = Object.fromEntries(TABLES.map((t) => [t, []])) as unknown as Record<Table, Row[]>;
  const contact = (label: string, more: Row = {}) => { const id = randomUUID(); out.contacts.push({ id, org_id, display_name: `${name} ${label}`, is_tenant: true, is_owner: false, user_id: null, archived_at: null, ...more }); return id; };
  const party = (l: string, c: string, role: string, more: Row = {}) => out.lease_parties.push({ id: randomUUID(), org_id, lease_id: l, contact_id: c, role, ...more });
  const home = (label: string, more: { property?: Row; unit?: Row; room?: Row; lease?: Row; tenant?: Row } = {}): Home => {
    const p = randomUUID(), u = randomUUID(), r = more.room ? randomUUID() : null, l = randomUUID(), c = contact(`${label} tenant`, more.tenant);
    out.properties.push({ id: p, org_id, name: `${name} ${label}`, country_code: "TW", currency: "TWD", timezone: "Asia/Taipei", archived_at: null, ...more.property });
    out.units.push({ id: u, org_id, property_id: p, label: "A", rental_mode: r ? "by_room" : "whole_unit", archived_at: null, ...more.unit });
    if (r) out.rooms.push({ id: r, org_id, unit_id: u, label: "1", archived_at: null, ...more.room });
    out.leases.push({ id: l, org_id, property_id: p, unit_id: u, target_unit_id: r ? null : u, target_room_id: r, status: "active", esign_status: "imported", start_date: "2026-01-01", end_date: null, moved_out_on: null, terminated_on: null, currency: "TWD", rent_amount_minor: 0, ...more.lease });
    party(l, c, "primary"); return { p, u, r, l, c, name: `${name} ${label}` };
  };
  /** Amounts are given in units, so that the two companies never share one. */
  const bill = (h: Home, month = MONTH, units = 12, more: Row = {}) => {
    const id = randomUUID(); out.invoices.push({ id, org_id, property_id: h.p, lease_id: h.l, invoice_number: id, currency: "TWD", issue_date: "2026-10-01", due_date: `${month.slice(0, 8)}20`, period_start: month, status: "open", total_minor: units * unit, paid_minor: 0, deposit_settled_minor: 0, source: "recurring", einvoice_status: "not_applicable", void_reason: null, created_at: "2026-10-01", updated_at: "2026-12-02", ...more });
    out.invoice_lines.push({ id: randomUUID(), org_id, invoice_id: id, line_no: 1, charge_type: "rent", description: "Synthetic", quantity: 1, unit_amount_minor: 1, amount_minor: 1 }); return id;
  };
  const share = (payment_id: string, invoice_id: string, units: number, more: Row = {}) => out.payment_allocations.push({ id: randomUUID(), org_id, payment_id, invoice_id, amount_minor: units * unit, created_at: "2026-12-01", ...more });
  const money = (h: Home, units: number, shares: [string, number][], more: Row) => {
    const id = randomUUID(); out.payments.push({ id, org_id, property_id: h.p, lease_id: h.l, payer_contact_id: h.c, currency: "TWD", amount_minor: units * unit, paid_on: "2026-12-03", method: "bank_transfer", is_deposit: false, created_at: "2026-12-01", updated_at: "2026-12-01", submitted_at: "2026-12-03T01:02:03.123456Z", ...more });
    for (const [i, n] of shares) share(id, i, n); return id;
  };
  const pay = (h: Home, units: number, shares: [string, number][], more: Row = {}) => money(h, units, shares, { status: "confirmed", source: "manager_entry", confirmed_by: ADMIN, confirmed_at: "2026-12-05", ...more });
  const report = (h: Home, units: number, shares: [string, number][] = [], more: Row = {}) => money(h, units, shares, { status: "submitted", source: "tenant_portal", confirmed_by: null, confirmed_at: null, ...more });
  return { out, contact, party, home, bill, share, pay, report };
}
/** Rows only: no notices, no money postings, no checks of the app. */
async function write(all: Record<Table, Row[]>) {
  for (const t of TABLES) await q(`ALTER TABLE ${t} DISABLE TRIGGER USER`);
  try {
    for (const t of TABLES) if (all[t].length) { const columns = Object.keys(all[t][0]).join(","); await q(`INSERT INTO ${t}(${columns}) SELECT ${columns} FROM jsonb_populate_recordset(NULL::${t},$1::jsonb)`, [JSON.stringify(all[t])]); }
  } finally { for (const t of TABLES) await q(`ALTER TABLE ${t} ENABLE TRIGGER USER`); }
  for (const t of TABLES) await q(`ANALYZE ${t}`);
}
const ADMIN = randomUUID();
/** Who looks: staff of ours, and people who see a part of our rows or none. The administrator belongs to both companies. */
const PEOPLE = { admin: ADMIN, manager: randomUUID(), accountant: randomUUID(), maintenance: randomUUID(), suspended: randomUUID(), tenant: randomUUID(), "second tenant": randomUUID(), "tenant of an ended lease": randomUUID(),
  owner: randomUUID(), "owner until November": randomUUID(), "administrator of the other company": randomUUID(), "tenant of the other company": randomUUID(), stranger: randomUUID() };
type Person = keyof typeof PEOPLE;
const sessions = {} as Record<"admin" | "manager" | "accountant" | "maintenance", Session>;
type Cases = ReturnType<typeof cases>;
function cases(org: string, name: string, unit: number, people: boolean) {
  const x = company(org, name, unit), user = (who: Person, other?: Person) => ({ user_id: people ? PEOPLE[who] : other ? PEOPLE[other] : null }), h: Record<string, Home> = {};
  h.ended = x.home("ended", { lease: { status: "ended", end_date: "2026-12-05", moved_out_on: "2026-12-05" }, tenant: user("tenant of an ended lease") }); x.bill(h.ended);
  h.stopped = x.home("stopped"); x.bill(h.stopped); x.bill(h.stopped, MONTH, 3, { status: "written_off" }); x.bill(h.stopped, MONTH, 2, { status: "void", void_reason: "Synthetic" });
  h.voided = x.home("voided"); x.bill(h.voided, MONTH, 12, { status: "void", void_reason: "Synthetic" });
  h.part = x.home("part", { tenant: user("tenant", "tenant of the other company") }); x.pay(h.part, 5, [[x.bill(h.part, MONTH, 12, { status: "partially_paid", paid_minor: 5 * unit }), 5]]);
  h.two = x.home("two bills"); x.pay(h.two, 20, [[x.bill(h.two, "2026-11-01", 12, { status: "paid", paid_minor: 12 * unit }), 12], [x.bill(h.two, MONTH, 12, { status: "partially_paid", paid_minor: 8 * unit }), 8]]);
  h.older = x.home("older month"); x.bill(h.older, "2026-10-01"); x.bill(h.older); x.report(h.older, 12);
  h.named = x.home("named bill"); x.bill(h.named, "2026-10-01"); const november = x.bill(h.named, "2026-11-01"); x.bill(h.named); x.report(h.named, 12, [[november, 12]]);
  h.waiting = x.home("waiting"); x.bill(h.waiting); x.report(h.waiting, 12);
  h.nowhere = x.home("nowhere"); x.pay(h.nowhere, 12, [[x.bill(h.nowhere, MONTH, 12, { status: "paid", paid_minor: 12 * unit }), 12]]); x.report(h.nowhere, 1);
  h.couple = x.home("couple"); x.bill(h.couple); x.party(h.couple.l, x.contact("couple second", user("second tenant")), "co_tenant");
  h.currencies = x.home("currencies"); x.bill(h.currencies, "2026-11-01", 4, { currency: "USD" }); x.bill(h.currencies);
  h.archivedRoom = x.home("archived room", { room: { archived_at: "2026-06-01" } }); x.bill(h.archivedRoom);
  h.onlyArchived = x.home("only archived rooms", { unit: { rental_mode: "by_room" } }); x.out.rooms.push({ id: randomUUID(), org_id: org, unit_id: h.onlyArchived.u, label: "1", archived_at: "2026-06-01" }); x.bill(h.onlyArchived);
  h.room = x.home("room", { room: {} }); x.bill(h.room);
  h.archivedUnit = x.home("archived unit", { unit: { archived_at: "2026-06-01" } }); x.bill(h.archivedUnit);
  h.archivedHome = x.home("archived home", { property: { archived_at: "2026-06-01" } }); x.bill(h.archivedHome);
  // Noon of the tenth in Taipei is still the ninth in Honolulu, where the lease's own property is.
  const far = x.home("far", { property: { timezone: "Pacific/Honolulu" } });
  h.elsewhere = x.home("elsewhere", { lease: { property_id: far.p } }); x.bill(h.elsewhere, MONTH, 12, { due_date: "2026-12-09", property_id: far.p });
  // Leases that are over, with money that was received (MGT-157-AC15).
  const over = { status: "ended", end_date: "2026-12-05", moved_out_on: "2026-12-05" }, half = { paid_minor: 5 * unit };
  h.endedPaid = x.home("ended paid", { lease: over }); x.pay(h.endedPaid, 12, [[x.bill(h.endedPaid, MONTH, 12, { status: "paid", paid_minor: 12 * unit }), 12]]);
  h.endedPart = x.home("ended part", { lease: { ...over, status: "terminated" } }); x.pay(h.endedPart, 5, [[x.bill(h.endedPart, MONTH, 12, { status: "partially_paid", ...half }), 5]]);
  h.writtenOff = x.home("written off", { lease: over }); x.pay(h.writtenOff, 5, [[x.bill(h.writtenOff, MONTH, 12, { status: "written_off", ...half }), 5]]);
  h.writtenOpen = x.home("written off and open", { lease: over }); x.pay(h.writtenOpen, 5, [[x.bill(h.writtenOpen, MONTH, 12, { status: "written_off", ...half }), 5]]); x.bill(h.writtenOpen, MONTH, 1);
  h.endedArchived = x.home("ended archived", { property: { archived_at: "2026-12-06" }, room: { archived_at: "2026-12-06" }, lease: over }); x.pay(h.endedArchived, 12, [[x.bill(h.endedArchived, MONTH, 12, { status: "paid", paid_minor: 12 * unit }), 12]]);
  h.onlyMarked = x.home("only marked as paid", { lease: over }); x.bill(h.onlyMarked, MONTH, 12, { status: "paid", paid_minor: 12 * unit });
  // Settled from the deposit (MGT-157-AC9): the whole bill, the rest of a part-paid one, and 12 corrected to 4. The last two leases have moved out and still run.
  const settled = (home: Home, paid: number, taken: number, status: string) => { const id = x.bill(home, MONTH, 12, { status, paid_minor: paid * unit, deposit_settled_minor: taken * unit }); if (paid) x.pay(home, paid, [[id, paid]]); };
  h.settledWhole = x.home("settled whole", { lease: over }); settled(h.settledWhole, 0, 12, "paid");
  h.settledRest = x.home("settled rest", { lease: over }); settled(h.settledRest, 5, 7, "paid");
  h.settledCorrected = x.home("settled corrected", { lease: over }); settled(h.settledCorrected, 0, 4, "open");
  h.movedWhole = x.home("moved out, settled whole", { lease: { moved_out_on: "2026-12-05" } }); settled(h.movedWhole, 0, 12, "paid");
  h.movedRest = x.home("moved out, settled rest", { lease: { moved_out_on: "2026-12-05" } }); settled(h.movedRest, 5, 7, "paid");
  if (people) for (const [who, from, to] of [["owner", "2026-01-01", null], ["owner until November", "2026-01-01", "2026-11-30"]] as const)
    x.out.property_owners.push({ id: randomUUID(), org_id: org, property_id: h.part.p, owner_contact_id: x.contact(who, { is_tenant: false, is_owner: true, user_id: PEOPLE[who] }), effective_from: from, effective_to: to });
  // More than one page of overdue bills, and more than one page of reports.
  for (let n = 0; n < 60; n++) x.bill(x.home(`late ${n}`), MONTH, 12, { due_date: `2026-12-0${1 + n % 9}` });
  for (let n = 0; n < 55; n++) { const late = x.home(`reported ${n}`); x.bill(late); x.report(late, 12, [], { submitted_at: `2026-12-04T00:${String(n).padStart(2, "0")}:00.000001Z` }); }
  return { ...x, h };
}
let ours: Cases, theirs: Cases;
test.before(async () => {
  clone = await cloneTestDatabase(); db = new Client({ connectionString: clone.url }); await db.connect();
  for (const id of Object.values(PEOPLE)) {
    await q("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [id, `${id}@example.invalid`]);
    await q("INSERT INTO profiles(id,display_name) VALUES($1,'Synthetic') ON CONFLICT(id) DO NOTHING", [id]);
  }
  for (const org of [OURS, OTHER]) await q("INSERT INTO organizations(id,name,country_code,default_currency,timezone,feature_flags) VALUES($1,'Synthetic','TW','TWD','Asia/Taipei','{\"brand_v2\":true,\"brand_v3\":true}')", [org]);
  for (const key of ["brand_v2", "brand_v3"]) await q("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, OURS]);
  for (const [org, who, role, status] of [[OURS, "admin", "admin", "active"], [OTHER, "admin", "admin", "active"], [OURS, "manager", "manager", "active"], [OURS, "accountant", "accountant", "active"], [OURS, "maintenance", "maintenance", "active"],
    [OURS, "suspended", "admin", "suspended"], [OTHER, "administrator of the other company", "admin", "active"]] as const) await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3,$4)", [org, PEOPLE[who], role, status]);
  ours = cases(OURS, "Ours", 100_000, true); theirs = cases(OTHER, "Theirs", 777, false); await write(ours.out); await write(theirs.out);
  for (const role of ["admin", "manager", "accountant", "maintenance"] as const) sessions[role] = await decisionSession(db, PEOPLE[role], "staff", role, OURS);
});
test.after(async () => { proto.query = realQuery; try { await db?.end(); } finally { await clone?.cleanup(); } });

type Ask = (sql: string, values: unknown[]) => Promise<Row[]>;
/** The settings of the page's own reads. */
const as = <T>(user: string, org: string, work: (ask: Ask) => Promise<T>) => tx(user, async (client) => {
  await client.query("SET LOCAL enable_seqscan = off"); await client.query("SET LOCAL statement_timeout = '30s'");
  return work(async (sql, values) => (await client.query(sql, values)).rows as Row[]);
}, { orgId: org, environment: "live" });
/** The owner of the tables sees every company's rows: only the statement itself holds the companies apart. */
async function asOwner<T>(work: (ask: Ask) => Promise<T>) {
  await q("BEGIN READ ONLY"); await q("SET LOCAL enable_seqscan = off"); await q("SET LOCAL statement_timeout = '60s'");
  try { return await work((sql, values) => q(sql, values)); } finally { await q("ROLLBACK"); }
}
/** A name of the other company, or an amount that its rows had a part in: ours are whole hundred thousands, theirs are not. */
const theirsShown = (text: string) => text.includes("Theirs") || /Minor":"\d*[1-9]\d{0,4}"/.test(text);
/** Every way to ask: each filter, page by page (the page's own 50 rows and 3), and a link to a bill. */
async function compare(about: string, user: string | null, scope: string, org: string, months: readonly string[]) {
  let statements = 0; const shown = { bills: 0, reports: 0, text: "" };
  await (user ? (work: (ask: Ask) => Promise<void>) => as(user, scope, work) : asOwner)(async (ask) => {
    for (const way of WAYS) for (const month of months) {
      const base = [org, month, AT];
      const same = async (kind: MonthStatement, more: unknown[] = []) => {
        const values = [...base, ...more], old = await ask(MONEY_MONTH_BEFORE[way][kind], values), now = await ask(NOW[way][kind], values); statements++;
        assert.deepEqual(now, old, `${about}, ${kind}, ended leases ${way}, ${month}, ${JSON.stringify(more)}`); shown.text += JSON.stringify(now); return now;
      };
      await same("sums"); await same("reportSums");
      for (const status of [null, ...MONEY_MONTH_FILTER_STATUSES, "stopped"]) for (const size of [50, 3]) {
        let page = await same("list", [status, null, null, size + 1]); if (size === 50 && !status) shown.bills += page.length;
        for (let n = 0; page.length > size && n < 4; n++) page = await same("list", [status, page[size - 1].dueDate, page[size - 1].leaseId, size + 1]);
      }
      for (const size of [50, 3]) {
        let page = await same("reportList", [null, null, null, size + 1]); if (size === 50) shown.reports += page.length;
        for (let n = 0; page.length > size && n < 4; n++) { const at = page[size - 1]; page = await same("reportList", [at.attachment === "other" ? 0 : 1, at.submittedAt, at.id, size + 1]); }
      }
      for (const lease of [ours.h.part.l, ours.h.ended.l, ours.h.voided.l, theirs.h.part.l]) await same("place", [lease]);
    }
  });
  return { statements, ...shown };
}

test("each kind of lease and bill has its amounts, to the cent, with and without ended leases", async () => {
  const U = 100_000, line = (row: Row | undefined) => row ? `${Number(row.totalMinor) / U}/${Number(row.confirmedMinor) / U}/${Number(row.remainingMinor) / U} ${row.currency}${row.has_pending_report ? " reported" : ""}${row.lease_ended ? " ended" : ""}${row.stop_count ? ` ${row.stop_count} stopped ${Number(row.stop_amount) / U}` : ""}` : "none";
  const want: Record<string, [month: string, off: string, on: string]> = {
    ended: [MONTH, "none", "12/0/12 TWD ended"], stopped: [MONTH, "12/0/12 TWD", "12/0/12 TWD 2 stopped 5"], voided: [MONTH, "none", "0/0/0 TWD 1 stopped 12"], part: [MONTH, "12/5/7 TWD", "12/5/7 TWD"], two: [MONTH, "12/8/4 TWD", "12/8/4 TWD"],
    older: [MONTH, "12/0/12 TWD", "12/0/12 TWD"], named: [MONTH, "12/0/12 TWD", "12/0/12 TWD"], waiting: [MONTH, "12/0/12 TWD reported", "12/0/12 TWD reported"], nowhere: [MONTH, "12/12/0 TWD", "12/12/0 TWD"], couple: [MONTH, "12/0/12 TWD", "12/0/12 TWD"],
    currencies: ["2026-11-01", "4/0/4 USD", "4/0/4 USD"], archivedRoom: [MONTH, "none", "none"], onlyArchived: [MONTH, "12/0/12 TWD", "12/0/12 TWD"], room: [MONTH, "12/0/12 TWD", "12/0/12 TWD"], archivedUnit: [MONTH, "12/0/12 TWD", "12/0/12 TWD"], archivedHome: [MONTH, "none", "none"],
    elsewhere: [MONTH, "12/0/12 TWD", "12/0/12 TWD"],
    endedPaid: [MONTH, "none", "12/12/0 TWD ended"], endedPart: [MONTH, "none", "12/5/7 TWD ended"], writtenOff: [MONTH, "none", "5/5/0 TWD ended 1 stopped 7"], writtenOpen: [MONTH, "none", "6/5/1 TWD ended 1 stopped 7"],
    endedArchived: [MONTH, "none", "12/12/0 TWD ended"], onlyMarked: [MONTH, "none", "none"],
    settledWhole: [MONTH, "none", "12/0/0 TWD ended"], settledRest: [MONTH, "none", "12/5/0 TWD ended"], settledCorrected: [MONTH, "none", "12/0/8 TWD ended"], movedWhole: [MONTH, "12/0/0 TWD", "12/0/0 TWD ended"], movedRest: [MONTH, "12/5/0 TWD", "12/5/0 TWD ended"] };
  // Spec-Change: MGT-157-AC9, what the deposit settled is neither due nor received, and a month settled whole, with no payment, is in no count.
  const taken = new Map([["settledRest", 7], ["settledCorrected", 4], ["movedRest", 7]].map(([name, units]) => [ours.h[name].l, Number(units) * U])), whole = [ours.h.settledWhole.l, ours.h.movedWhole.l];
  await as(PEOPLE.accountant, OURS, async (ask) => {
    for (const [n, way] of WAYS.entries()) {
      const month = async (m: string) => new Map((await ask(NOW[way].list, [OURS, m, AT, null, null, null, 501])).map((row) => [row.leaseId, row])), december = await month(MONTH), november = await month("2026-11-01"), october = await month("2026-10-01");
      for (const [name, [m, ...lines]] of Object.entries(want)) assert.equal(line((m === MONTH ? december : november).get(ours.h[name].l)), lines[n], `${name}, ended leases ${way}`);
      assert.equal(line(november.get(ours.h.two.l)), "12/12/0 TWD"); assert.equal(line(october.get(ours.h.older.l)), "12/0/12 TWD reported"); assert.equal(line(october.get(ours.h.named.l)), "12/0/12 TWD"); assert.equal(line(november.get(ours.h.named.l)), "12/0/12 TWD reported");
      assert.equal(december.get(ours.h.couple.l)!.tenantName, "Ours couple tenant"); assert.equal(december.get(ours.h.elsewhere.l)!.propertyToday, "2026-12-09"); assert.equal(december.get(ours.h.part.l)!.propertyToday, "2026-12-10");
      const reports = new Map((await ask(NOW[way].reportList, [OURS, "2026-10-01", AT, null, null, null, 501])).map((row) => [row.leaseId, row]));
      assert.deepEqual([reports.get(ours.h.older.l)!.attachment, reports.get(ours.h.older.l)!.billRows], ["oldest_unpaid", [{ leaseId: ours.h.older.l, month: "2026-10" }]]);
      assert.deepEqual([reports.get(ours.h.nowhere.l)!.attachment, reports.get(ours.h.nowhere.l)!.billRows], ["other", []]);
      const [sums] = await ask(NOW[way].sums, [OURS, MONTH, AT]), all = [...december.values()].filter((row) => !whole.includes(row.leaseId as string) && (way === "off" || row.counted || Number(row.confirmedMinor) > 0));
      const rowOf = (r: Row, ended: boolean) => ({ ...r, status: ended && !r.counted ? "stopped" : moneyMonthStatus(r.totalMinor as string, r.confirmedMinor as string, r.has_pending_report as boolean, r.dueDate as string, r.propertyToday as string, r.remainingMinor as string) }) as unknown as MoneyMonthBill;
      // The last row of the wide table adds up the rows above it, in every tab: a stopped month shows no amount due, only what was received.
      for (const tab of ["all", "paid", "overdue"] as const) {
        const seen = [...december.values()].filter((row) => (way === "off" || row.counted || Number(row.confirmedMinor) > 0) && moneyBillMatchesTab(rowOf(row, way === "on"), tab)), foot = filteredMoneyTotal(sums.filtered_totals as MoneyFilteredTotal[], tab)!;
        const add = (of: (row: Row) => unknown) => BigInt(seen.reduce((s, r) => s + Number(of(r)), 0));
        assert.deepEqual(foot, { count: seen.length, due: add((r) => way === "off" || r.counted ? r.totalMinor : r.confirmedMinor), paid: add((r) => r.confirmedMinor), remaining: add((r) => r.remainingMinor) }, `${tab}, ended leases ${way}`);
        assert.equal(seen.some((r) => whole.includes(r.leaseId as string)), tab === "all"); if (tab !== "overdue") assert.ok(seen.some((r) => r.leaseId === ours.h.movedRest.l));
      }
      assert.equal(sums.all_count, all.length); assert.deepEqual((sums.totals as Row[]).map((t) => [t.currency, t.totalMinor, t.confirmedMinor]), [["TWD", String(all.reduce((s, r) => s + Number(r.totalMinor) - (taken.get(r.leaseId as string) ?? 0), 0)), String((5 + 8 + 12 + 5 + (way === "on" ? 12 + 5 + 5 + 5 + 12 + 5 : 0)) * U)]]);
      assert.equal((sums.totals as Row[])[0].billedRows, all.length); assert.equal((sums.totals as Row[])[0].paidRows, all.filter((r) => r.remainingMinor === "0").length); assert.equal((sums.counts as Row).paid, (sums.totals as Row[])[0].paidRows);
    }
  });
});

const MONTHS = ["2026-10-01", "2026-11-01", MONTH, "2027-01-01"] as const;
test("both forms answer the same for staff, for people who see a part of the rows and for people who see none; the other company's rows never come along", async (t) => {
  const seen = {} as Record<Person, { bills: number; reports: number }>; let statements = 0;
  for (const who of Object.keys(PEOPLE) as Person[]) {
    const mine = await compare(who, PEOPLE[who], OURS, OURS, who === "admin" ? MONTHS : ["2026-11-01", MONTH]);
    seen[who] = { bills: mine.bills, reports: mine.reports }; statements += mine.statements;
    assert.ok(!theirsShown(mine.text) && !mine.text.includes(theirs.h.part.l), `${who} sees the other company`);
    // The other company is asked for, while the request belongs to ours.
    const other = await compare(`${who}, asking for the other company`, PEOPLE[who], OURS, OTHER, [MONTH]); statements += other.statements;
    assert.ok(!other.text.includes("Ours"), who); if (who !== "tenant of the other company") assert.deepEqual([other.bills, other.reports], [0, 0], `${who} reads the other company`);
  }
  // The check itself: whoever works in the other company sees its names and amounts, and none of ours.
  const there = await compare("inside the other company", PEOPLE["administrator of the other company"], OTHER, OTHER, [MONTH]); statements += there.statements; assert.ok(there.bills > 50 && theirsShown(there.text) && !there.text.includes("Ours"));
  t.diagnostic(`${statements} statements compared; rows shown: ${JSON.stringify(seen)}`);
  for (const who of ["suspended", "owner until November", "administrator of the other company", "tenant of the other company", "stranger"] as const) assert.deepEqual(seen[who], { bills: 0, reports: 0 }, who);
  for (const who of ["tenant", "second tenant", "owner"] as const) assert.ok(seen[who].bills > 0 && seen[who].bills < 10, `${who}: ${seen[who].bills} bills, a part of the rows`);
  for (const who of ["manager", "accountant"] as const) assert.ok(seen[who].bills > 100 && seen[who].reports > 100, who);
});

test("the page is the same for each role: filters, both pages of a filter, both pages of the reports", async (t) => {
  const visits: MoneyParams[] = ["all", "yours", "overdue", "future", "paid", "needs_overdue", "needs_reported", "needs_due_today"].map((tab) => ({ month: "2026-12", tab })); let second = 0;
  for (const role of ["admin", "manager", "accountant", "maintenance"] as const) for (const leaseEnd of [false, true]) {
    const read = (params: MoneyParams) => readMoneyPage(sessions[role], params, { leaseEnd, now: () => new Date(AT), fullBill: async () => false });
    const both = async (params: MoneyParams) => { const now = await read(params); plainForm = 0; const old = await read(params).finally(() => { if (role !== "maintenance") assert.ok(plainForm! >= 4); plainForm = null; }); assert.deepEqual(now, old, `${role}, ${JSON.stringify(params)}, ended leases ${leaseEnd}`); return now; };
    for (const params of visits) {
      const first = await both(params); if (role === "maintenance") { assert.deepEqual([first.bills.state, first.reports.state], ["forbidden", "forbidden"]); continue; }
      assert.ok(first.bills.state === "ready" && first.reports.state === "ready", `${role}, ${params.tab}`);
      const cursor = params.tab === "yours" ? first.reports.nextCursor : first.bills.nextCursor; if (!cursor) continue;
      const next = await both({ ...params, cursor }); second++; assert.ok(next.bills.state === "ready" && next.reports.state === "ready");
      if (params.tab === "yours") { assert.ok(next.reports.attached.length + next.reports.other.length > 0); continue; }
      const ids = [...first.bills.rows, ...next.bills.rows].map((row) => row.leaseId); assert.equal(new Set(ids).size, ids.length); if (params.tab === "overdue" || params.tab === "needs_overdue") assert.equal(ids.length, first.bills.counts.overdue);
    }
  }
  t.diagnostic(`${second} second pages`); assert.ok(second >= 3 * 2 * 3, `only ${second} second pages`);
});

test("the number on a tab is the number of its rows, on every tab, with and without ended leases", async () => {
  const COUNTED = ["needs_overdue", "needs_reported", "needs_due_today", "future", "paid"] as const satisfies MoneyTab[];
  for (const leaseEnd of [false, true]) {
    const rowsOf = async (tab: MoneyTab) => {
      const rows = []; let cursor: string | undefined, counts: Record<string, number> = {}, all = 0;
      do {
        const page = await readMoneyPage(sessions.admin, { month: "2026-12", tab, cursor }, { leaseEnd, now: () => new Date(AT), fullBill: async () => false }); assert.ok(page.bills.state === "ready", tab);
        rows.push(...page.bills.rows); counts = page.bills.counts; all = page.bills.counts.all; cursor = page.bills.nextCursor ?? undefined;
      } while (cursor);
      return { rows, shown: rows.filter((row) => moneyBillMatchesTab(row, tab)), counts, all };
    };
    const said = `ended leases ${leaseEnd}`, all = await rowsOf("all"); let sum = 0;
    for (const tab of [...COUNTED, "overdue"] as const) {
      const one = await rowsOf(tab), key = moneyReadStatus(tab)!; assert.equal(one.shown.length, one.counts[key], `${tab}, ${said}`); assert.equal(one.rows.length, one.shown.length, `${tab}, ${said}: nothing is read and then left out`);
      assert.deepEqual(one.shown.map((row) => row.leaseId).sort(), all.rows.filter((row) => moneyBillMatchesTab(row, tab)).map((row) => row.leaseId).sort(), `${tab}, ${said}`); if (tab !== "overdue") sum += one.shown.length;
    }
    // 「全部」 also lists what is in no count: a bill that was stopped or settled from the deposit with nothing received.
    assert.equal(all.all, sum, said); const none = all.rows.filter((row) => !COUNTED.some((tab) => moneyBillMatchesTab(row, tab)));
    for (const row of none) assert.ok(["stopped", "settled"].includes(row.status) && row.confirmedMinor === "0", `${row.place}, ${said}`);
    const paid = (await rowsOf("paid")).shown.map((row) => row.leaseId); assert.ok(none.some((row) => row.leaseId === ours.h.movedWhole.l)); assert.ok(paid.includes(ours.h.movedRest.l)); assert.equal(paid.includes(ours.h.settledRest.l), leaseEnd);
  }
});

/** The property page's figures as they were read until now: the whole company's rents and bills, page by page, and then this home's own. */
async function fromTheWholeCompany(session: Session, home: string) {
  const roll = (await rentRoll(session)).filter((row) => row.property_id === home), open = new Set(roll.flatMap((row) => row.lease_id ? [row.lease_id] : [])), words = new Map<string, [string, string, string]>(), sent = new Map<string, Set<string>>();
  let page = await readMoneyPage(session, {}, { bills: moneyMonthBills, fullBill: async () => false }), pages = 1, unread = false;
  while (page.bills.state === "ready") {
    unread ||= page.reports.state === "unavailable";
    if (page.reports.state === "ready") for (const report of page.reports.attached) for (const target of report.billRows) if (target.month === page.month)
      sent.set(target.leaseId, (sent.get(target.leaseId) ?? new Set()).add(`${report.id} ${report.amountMinor}`));
    for (const bill of page.bills.rows) if (open.delete(bill.leaseId) && (bill.status !== "reported" || page.reports.state === "ready"))
      words.set(bill.leaseId, [bill.status === "partial" ? moneyBillMatchesTab(bill, "future") ? "future" : "due_today" : bill.status, bill.dueDate, bill.remainingMinor]);
    if (!open.size || !page.bills.nextCursor) break;
    page = await readMoneyPage(session, { month: page.month, cursor: page.bills.nextCursor }, { bills: moneyMonthBills, fullBill: async () => false }); pages++;
  }
  return { unread: unread || page.bills.state === "unavailable", pages, rows: roll.map((row) => ({ space: row.space_id, lease: row.lease_id, rent: row.rent, currency: row.currency, word: words.get(row.lease_id ?? "")?.[0] ?? null, due: words.get(row.lease_id ?? "")?.[1], rest: words.get(row.lease_id ?? "")?.[2], sent: [...sent.get(row.lease_id ?? "") ?? []].map((one) => one.split(" ")[1]) })) };
}
async function propertyPage(session: Session, home: string) {
  const data = await brandProperty(session, home); assert.ok(data.state === "ready");
  const rows = await readMgt172RoomRows(session, data, (await propertyDetail(session, home, true))!, true); assert.ok(rows);
  const cells = roomCells(data.rows, rows, { locale: "zh-TW", today: AT.slice(0, 10) });
  return { ...rows, todos: todoRows(rowUrgencies(rows), cells, rows, { confirm: "", record: "", create: "", room: "", lease: "" }, "zh-TW") };
}
const switched = async (key: string, on: boolean) => {
  await q("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, OURS]);
  await q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1", [OURS, key, on]);
};

test("one home alone has the figures it had when the whole company was read: each kind of lease and bill, for each role", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date(AT) }); await switched("room_invite_v1", true);
  // A home with two leases, one of them reported; one where the next lease is signed already; one without a bill.
  const extra = company(OURS, "Ours", 100_000), pair = extra.home("two leases", { room: {} }), beside = extra.home("beside", { room: { label: "2" } });
  Object.assign(extra.out.rooms[1], { unit_id: pair.u }); Object.assign(extra.out.leases[1], { property_id: pair.p, unit_id: pair.u }); beside.p = pair.p;
  extra.bill(pair, MONTH, 12, { due_date: "2026-12-05" }); extra.bill(beside); extra.report(beside, 12);
  const next = extra.home("next signed", { lease: { end_date: "2026-12-31" } }); extra.bill(next, MONTH, 12, { due_date: "2026-12-10" });
  extra.out.leases.push({ ...extra.out.leases[2], id: randomUUID(), status: "pending_signature", start_date: "2027-01-01", end_date: "2027-12-31" });
  const bare = extra.home("no bill");
  // Settled from the deposit while the room is still this tenant's: possible from the move-out day on, and the room is free only from the day after (MGT-202-AC5c).
  // Tomorrow by the database's own calendar, the one that says who has left, so that midnight during the test changes nothing.
  const [{ day }] = await q<{ day: string }>("SELECT ((now() AT TIME ZONE 'Asia/Taipei')::date + 1)::text AS day");
  const leaving = extra.home("leaving, settled whole", { lease: { moved_out_on: day } }); extra.bill(leaving, MONTH, 12, { status: "paid", deposit_settled_minor: 12 * 100_000 });
  // Overdue: a part of the month is paid; a month that also holds the deposit, with a part paid; and two months. Reported: a part of the month.
  const rent = { lease: { rent_amount_minor: 12 * 100_000 } }, latePart = extra.home("late, part paid", rent); extra.pay(latePart, 5, [[extra.bill(latePart, MONTH, 12, { due_date: "2026-12-05", status: "partially_paid", paid_minor: 5 * 100_000 }), 5]]);
  const lateFirst = extra.home("late, with the deposit", rent); extra.pay(lateFirst, 10, [[extra.bill(lateFirst, MONTH, 36, { due_date: "2026-12-05", status: "partially_paid", paid_minor: 10 * 100_000 }), 10]]);
  const lateTwice = extra.home("late, two months", rent); extra.bill(lateTwice, "2026-11-01", 12); extra.pay(lateTwice, 3, [[extra.bill(lateTwice, MONTH, 12, { due_date: "2026-12-05", status: "partially_paid", paid_minor: 3 * 100_000 }), 3]]);
  const partSent = extra.home("a part reported", rent); extra.report(partSent, 4, [[extra.bill(partSent, MONTH, 12, { due_date: "2026-12-05" }), 4]]);
  // Reported by the tenant of one home, for the bill of another.
  const friend = extra.home("pays for another"), paidFor = extra.home("paid for by another"); extra.report(friend, 12, [[extra.bill(paidFor), 12]]); await write(extra.out);
  // 58 bills due earlier stand before these in the company's list: it takes a second page to find them.
  const homes = { ...ours.h, pair, next, bare, leaving, paidFor, latePart, lateFirst, lateTwice, partSent }, lines: string[] = [], words = new Set<string>(), waits = new Map<string, string>(); let furthest = 0, compared = 0;
  for (const leaseEnd of [false, true]) {
    await switched("lease_end_invoices", leaseEnd);
    for (const role of ["admin", "manager", "accountant"] as const) for (const [name, home] of Object.entries(homes)) {
      if (name === "archivedHome" || name === "endedArchived") continue; // An archived home has no such page.
      if (role !== "admin" && !["stopped", "part", "waiting", "pair"].includes(name)) continue;
      const before = await fromTheWholeCompany(sessions[role], home.p), now = await propertyPage(sessions[role], home.p); furthest = Math.max(furthest, before.pages);
      assert.deepEqual([now.money, now.month, now.moneyUnread], [true, "12", undefined], `${name}, ${role}`); assert.equal(before.unread, false);
      for (const room of now.rows) {
        const old = before.rows.find((row) => row.space === room.id && row.lease === room.leaseId), said = `${name}, ${role}, ended leases ${leaseEnd}`; compared++;
        if (!room.leaseId) { assert.ok(!old || old.word === null, said); continue; }
        assert.deepEqual([room.rent?.amount, room.rent?.currency, room.rent?.status, room.rent?.dueDate], [old!.rent, old!.currency, old!.word, old!.due], said);
        // 待你處理 in 4.0 names what waits: the open rest of an overdue bill as 收款 has it, never the rent.
        // A reported payment has the amount that the tenant reported.
        const waiting = old!.word === "overdue" ? old!.rest : old!.word === "reported" && old!.sent.length === 1 ? old!.sent[0] : undefined, line = now.todos.find((todo) => todo.roomId === room.id);
        const shown = line?.detail.match(/(?:^|，)(NT\$[\d,]+)$/)?.[1]; assert.equal(shown, waiting && moneyLabel(waiting, old!.currency!, "zh-TW"), `${said}: ${line?.text} ${line?.detail}`);
        if (line && waiting) { assert.match(line.text, /的 12 月租金逾期未繳。$|回報/); waits.set(name, waiting); }
        if (old!.word) words.add(old!.word); if (role === "admin") lines.push(`${name}${leaseEnd ? " (ended leases on)" : ""}: ${old!.word} ${old!.due} = ${room.rent?.status} ${room.rent?.dueDate}`);
      }
    }
  }
  t.diagnostic(`${compared} rooms compared, the company's list up to page ${furthest}`); for (const line of lines) t.diagnostic(line);
  assert.deepEqual(["latePart", "lateFirst", "lateTwice", "partSent"].map((name) => waits.get(name)), ["700000", "2600000", "900000", "400000"], "less than the rent, more than it, December alone, the reported part");
  assert.ok(furthest > 1); for (const word of ["overdue", "reported", "due_today", "future", "paid", "stopped", "settled"]) assert.ok(words.has(word), `no home reads ${word}`);
  // The statements themselves, for one home and for all of them at once, more than one page: the same rows as in the company's list, in its order.
  const all = async (leaseEnd: boolean) => { const rows = []; let cursor: string | undefined; do { const page = await moneyMonthBills(sessions.admin, { month: "2026-12", cursor }, { leaseEnd: async () => leaseEnd }); assert.ok(page.state === "ready"); rows.push(...page.rows); cursor = page.nextCursor ?? undefined; } while (cursor); return rows; };
  const allReports = async (leaseEnd: boolean) => { const rows = []; let cursor: string | undefined; do { const page = await moneyMonthReports(sessions.admin, { month: "2026-12", cursor }, { leaseEnd: async () => leaseEnd }); assert.ok(page.state === "ready"); rows.push(...page.other, ...page.attached); cursor = page.nextCursor ?? undefined; } while (cursor); return rows; };
  for (const leaseEnd of [false, true]) {
    const bills = await all(leaseEnd), reports = await allReports(leaseEnd), many = bills.map((row) => row.leaseId); assert.ok(many.length > 100 && reports.length > 50);
    for (const leaseIds of [...Object.values(homes).map((home) => [home.l]), [pair.l, beside.l], many, []]) {
      const some = await moneyMonthBills(sessions.admin, { month: "2026-12", leaseIds }, { leaseEnd: async () => leaseEnd }), told = await moneyMonthReports(sessions.admin, { month: "2026-12", leaseIds }, { leaseEnd: async () => leaseEnd });
      assert.ok(some.state === "ready" && told.state === "ready"); assert.equal(some.nextCursor, null);
      assert.deepEqual(some.rows, bills.filter((row) => leaseIds.includes(row.leaseId)));
      const mine = reports.filter((row) => leaseIds.includes(row.leaseId) || row.billRows.some((bill) => leaseIds.includes(bill.leaseId)));
      assert.equal(told.yourTurn, mine.length); assert.deepEqual([...told.other, ...told.attached], mine.slice(0, 50));
    }
  }
  // Leases of the other company in the list bring nothing.
  const foreign = [theirs.h.part.l, theirs.h.waiting.l], none = await moneyMonthBills(sessions.admin, { month: "2026-12", leaseIds: foreign }), nothing = await moneyMonthReports(sessions.admin, { month: "2026-12", leaseIds: foreign });
  assert.ok(none.state === "ready" && nothing.state === "ready"); assert.deepEqual([none.rows, nothing.yourTurn], [[], 0]);
  // Who may not open the page is still refused.
  await assert.rejects(propertyPage(sessions.maintenance, ours.h.waiting.p), { key: "errors.forbidden" });
  await switched("lease_end_invoices", false); await switched("room_invite_v1", false);
});

test("a month of one lease with bills in two currencies: both forms count it, and the reports are unavailable as before", async (t) => {
  const extra = company(OURS, "Ours", 100_000); extra.bill(ours.h.couple, "2026-09-01"); extra.bill(ours.h.couple, "2026-09-01", 1, { currency: "USD" }); await write(extra.out);
  const seen = await compare("two currencies", PEOPLE.accountant, OURS, OURS, ["2026-09-01", MONTH]); assert.ok(seen.statements > 40);
  await as(PEOPLE.accountant, OURS, async (ask) => { for (const way of WAYS) for (const month of ["2026-09-01", MONTH]) {
    assert.equal((await ask(NOW[way].reportSums, [OURS, month, AT]))[0].invalid_currencies, 1); assert.equal((await ask(NOW[way].sums, [OURS, month, AT]))[0].invalid_currencies, month === MONTH ? 0 : 1); } });
  // The one difference on the property page: such a month hides a report of its own home, and no longer those of every other home.
  const beside = company(OURS, "Ours", 100_000); beside.report(ours.h.couple, 12, [[ours.out.invoices.find((bill) => bill.lease_id === ours.h.couple.l)!.id as string, 12]]); await write(beside.out);
  t.mock.timers.enable({ apis: ["Date"], now: new Date(AT) }); await switched("room_invite_v1", true);
  assert.equal((await fromTheWholeCompany(sessions.admin, ours.h.waiting.p)).unread, true);
  const other = await propertyPage(sessions.admin, ours.h.waiting.p), own = await propertyPage(sessions.admin, ours.h.couple.p);
  assert.deepEqual([other.moneyUnread, other.rows[0].rent?.status, own.moneyUnread], [undefined, "reported", true]);
  await switched("room_invite_v1", false);
});

test("a row of another company never counts, even if one of our rows were linked to it", async (t) => {
  // The database refuses such rows: every link between these tables carries the company.
  const LINKS = [["units", "properties"], ["rooms", "units"], ["leases", "properties"], ["leases", "units"], ["leases", "rooms"], ["lease_parties", "leases"], ["lease_parties", "contacts"], ["invoices", "leases"], ["invoice_lines", "invoices"], ["payments", "leases"], ["payments", "contacts"], ["payment_allocations", "payments"], ["payment_allocations", "invoices"]];
  for (const [from, to] of LINKS) assert.equal((await q("SELECT 1 FROM pg_constraint c JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=ANY(c.conkey) AND a.attname='org_id' WHERE c.contype='f' AND c.conrelid=$1::regclass AND c.confrelid=$2::regclass AND c.convalidated", [from, to])).length > 0, true, `${from} to ${to}`);
  // Without that check, in this copy of the database only, the statements still compare the company of every row they reach.
  for (const { t: table, c } of await q<{ t: string; c: string }>("SELECT conrelid::regclass::text t,quote_ident(conname) c FROM pg_constraint WHERE contype='f' AND conrelid=ANY($1::regclass[])", [TABLES])) await q(`ALTER TABLE ${table} DROP CONSTRAINT ${c}`);
  await q("DELETE FROM invoices WHERE org_id=$1 AND period_start='2026-09-01'", [OURS]);
  const a = company(OURS, "Ours", 100_000), b = company(OTHER, "Theirs", 777), far = b.home("far");
  const paid = a.home("x1"); const x1 = a.bill(paid); b.share(a.pay(paid, 3, []), x1, 3);
  const foreign = a.home("x2"); a.share(b.pay(far, 4, []), a.bill(foreign), 4);
  const report = a.home("x3"); a.bill(report, "2026-11-01"); b.share(a.report(report, 12), a.bill(report), 12);
  const unit = a.home("x4", { unit: { rental_mode: "by_room" } }); a.bill(unit); b.out.rooms.push({ id: randomUUID(), org_id: OTHER, unit_id: unit.u, label: "1", archived_at: null });
  const room = randomUUID(), inRoom = a.home("x5", { unit: { rental_mode: "by_room" }, lease: { target_unit_id: null, target_room_id: room } }); a.bill(inRoom); a.report(inRoom, 1); b.out.rooms.push({ id: room, org_id: OTHER, unit_id: inRoom.u, label: "2", archived_at: null });
  const theirUnit = randomUUID(), home = a.home("x6", { lease: { unit_id: theirUnit, target_unit_id: theirUnit } }); a.bill(home); a.report(home, 1); b.out.units.push({ id: theirUnit, org_id: OTHER, property_id: home.p, label: "B", rental_mode: "whole_unit", archived_at: null });
  const property = a.home("x7", { unit: { property_id: far.p, label: "C" }, lease: { property_id: far.p } }); a.bill(property); a.report(property, 1);
  const calendar = a.home("x8", { lease: { property_id: far.p } }); a.bill(calendar);
  const bills = a.home("x9"); a.bill(bills); b.bill(bills); b.bill(bills, MONTH, 5, { status: "void", void_reason: "Synthetic" });
  const ended = a.home("x10", { lease: { status: "ended", end_date: "2026-12-05", moved_out_on: "2026-12-05" } }); a.bill(ended, MONTH, 12, { status: "paid", paid_minor: 1_200_000 }); b.bill(ended); // No confirmed payment: only an open bill would make it count.
  const lines = a.home("x11"); b.out.invoice_lines.push({ id: randomUUID(), org_id: OTHER, invoice_id: a.bill(lines), line_no: 2, charge_type: "utility", description: "Synthetic", quantity: 1, unit_amount_minor: 1, amount_minor: 1 });
  b.out.invoice_lines.push({ id: randomUUID(), org_id: OTHER, invoice_id: a.bill(lines, MONTH, 1, { status: "void", void_reason: "Synthetic" }), line_no: 2, charge_type: "utility", description: "Synthetic", quantity: 1, unit_amount_minor: 1, amount_minor: 1 });
  const people = a.home("x12"); a.bill(people); b.party(people.l, a.contact("not the tenant"), "primary", { id: "00000000-0000-4000-8000-000000000001" });
  const stranger = b.contact("contact"), named = a.home("x13"); a.bill(named); a.out.lease_parties.find((p) => p.lease_id === named.l)!.contact_id = stranger; a.report(named, 12, [], { payer_contact_id: stranger });
  const stop = a.home("x14", { lease: { status: "ended", end_date: "2026-12-05", moved_out_on: "2026-12-05" } }); a.bill(stop); b.report(stop, 1);
  await write(a.out); await write(b.out);
  for (const [who, user] of [["an administrator", PEOPLE.admin], ["the owner of the tables", null]] as const) { const seen = await compare(`linked rows, ${who}`, user, OURS, OURS, ["2026-11-01", MONTH]); assert.ok(seen.bills > 50 && !theirsShown(seen.text), `${who}: a row of the other company is shown`); }
  // Each comparison of the company is needed where the database hides nothing: without it one of the answers changes. For an administrator
  // none changes, as the access rules of the tables hide the other company's rows by themselves.
  const drop: Record<string, [string, string][]> = {
    "shares of a report": [["pa ON pa.org_id = $1", "pa ON true"]], "a report's own shares": [["pa WHERE pa.org_id = $1)\n), selected_bill_facts", "pa)\n), selected_bill_facts"]], "shares of a bill": [["pa.org_id = $1 AND pa.invoice_id = i.id", "pa.invoice_id = i.id"]], "payments of a bill": [["ON p.org_id = $1 AND p.status", "ON p.status"]],
    "the lease's room": [["ON r.org_id = $1 AND r.archived_at", "ON r.archived_at"], ["ON r.org_id = $1 AND (r.archived_at", "ON (r.archived_at"]], "the lease's unit": [["u ON u.org_id = $1\n", "u ON true\n"]], "the unit's property": [["ON pr.org_id = $1 AND pr.archived_at", "ON pr.archived_at"], ["ON pr.org_id = $1 AND (pr.archived_at", "ON (pr.archived_at"]], "the lease's property": [["ON lp.org_id = $1\n", "ON true\n"], ["OR lp.org_id = $1)", "OR lp.org_id IS NOT NULL)"]],
    "rooms of a unit": [["rx WHERE rx.org_id = $1 AND", "rx WHERE"]], "bills of a lease": [["i ON i.org_id = $1", "i ON true"], ["   WHERE i.org_id = $1\n     AND i.status NOT IN", "   WHERE i.status NOT IN"]], "bills of an ended month": [["x WHERE x.org_id = $1\n", "x WHERE true\n"]], "lines of a bill": [["il WHERE il.org_id = $1 AND", "il WHERE"]],
    "the one bill of a row": [["         WHERE i.org_id = $1\n", "         WHERE true\n"]], "people of a lease": [["WHERE lp.org_id = $1 AND lp.role", "WHERE lp.role"]], "names": [["c ON c.org_id = $1", "c ON true"]], "a report's home": [["pr ON pr.org_id = $1", "pr ON true"]], "reports that hold a stop": [["sp WHERE sp.org_id = $1 AND", "sp WHERE"]] };
  const without = async (ask: Ask) => {
    const out: Record<string, number> = {};
    for (const [name, steps] of Object.entries(drop)) { out[name] = 0; let met = 0;
      for (const way of WAYS) for (const kind of ["sums", "list", "reportList"] as const) {
        const wrong = steps.reduce((sql, [from, to]) => sql.replaceAll(from, to), NOW[way][kind]); if (wrong === NOW[way][kind]) continue; met++;
        for (const month of ["2026-11-01", MONTH]) { const values = [OURS, month, AT, ...(kind === "sums" ? [] : [null, null, null, 501])]; if (!isDeepStrictEqual(await ask(wrong, values), await ask(NOW[way][kind], values))) out[name]++; }
      }
      assert.ok(met > 0, `${name}: no statement has this comparison`); }
    return out;
  };
  const open = await asOwner(without), hidden = await as(PEOPLE.admin, OURS, without);
  t.diagnostic(`answers that change without a comparison: ${JSON.stringify(open)}`);
  for (const [name, n] of Object.entries(open)) assert.ok(n > 0, `${name}: the company is not needed there?`);
  assert.deepEqual(Object.values(hidden).filter(Boolean), []);
});
