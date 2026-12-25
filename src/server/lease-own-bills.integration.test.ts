// The lease page reads the bills of its one lease, and the payments of those bills. Months, amounts, stops and reports are the same as in the
// plain form of the statement, and the rows that are read do not grow with the company. Synthetic data only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { Client } from "pg";
import React, { createElement } from "react";
import { prerenderToNodeStream } from "react-dom/static";
import { B124_LEASE_MONTHS_SQL, LEASE_MONTHS_SQL } from "./b3-money-month";
import { decisionSession } from "./b062-owner-payments.test.fixture";
import { tx } from "./db";
import { LEASE_MONTHS_BEFORE } from "./fixtures/lease-months-before";
import { readMgt180Bills } from "./mgt180-lease-page";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const WAYS = ["off", "on"] as const;
/** As the page sends it now, without and with ended leases. */
const NOW = { off: LEASE_MONTHS_SQL, on: B124_LEASE_MONTHS_SQL };
/** While this is a number, the page gets the plain form; it counts how often. */
let plainForm: number | null = null;
type Query = (this: Client, ...args: unknown[]) => unknown;
const proto = Client.prototype as unknown as { query: Query }, realQuery = proto.query;
proto.query = function (...args) {
  const way = plainForm === null ? undefined : WAYS.find((w) => args[0] === NOW[w]);
  if (way) { plainForm!++; args[0] = LEASE_MONTHS_BEFORE[way]; }
  return realQuery.apply(this, args);
};

let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
type Row = Record<string, unknown>;
const q = <T extends object = Row>(sql: string, values: unknown[] = []) => db.query(sql, values).then((r) => r.rows as T[]);
const TABLES = ["properties", "units", "rooms", "contacts", "leases", "lease_parties", "property_owners", "invoices", "invoice_lines", "payments", "payment_allocations"] as const;
type Table = (typeof TABLES)[number];
const AT = "2026-12-10T04:00:00.000Z", OURS = randomUUID(), OTHER = randomUUID(), ADMIN = randomUUID();
/** Who looks. The administrator belongs to both companies. No role of the app is limited to some properties: maintenance staff can be given
 * single homes and never sees bills, and an owner sees the bills of the own property only. */
const PEOPLE = { admin: ADMIN, manager: randomUUID(), accountant: randomUUID(), maintenance: randomUUID(), suspended: randomUUID(), tenant: randomUUID(), "second tenant": randomUUID(),
  "tenant of an ended lease": randomUUID(), "owner of one property": randomUUID(), "administrator of the other company": randomUUID(), stranger: randomUUID() };
type Person = keyof typeof PEOPLE;

type Home = { p: string; u: string; r: string | null; l: string; c: string };
/** Rows of one company, written in one go. Amounts are given in units, so that the two companies never share one. */
function company(org_id: string, name: string, unit: number) {
  const out = Object.fromEntries(TABLES.map((t) => [t, []])) as unknown as Record<Table, Row[]>;
  const contact = (label: string, more: Row = {}) => { const id = randomUUID(); out.contacts.push({ id, org_id, display_name: `${name} ${label}`, is_tenant: true, is_owner: false, user_id: null, ...more }); return id; };
  const party = (l: string, c: string, role: string) => out.lease_parties.push({ id: randomUUID(), org_id, lease_id: l, contact_id: c, role });
  const lease = (label: string, at: { p: string; u: string; r: string | null }, more: Row = {}, tenant: Row = {}): Home => {
    const l = randomUUID(), c = contact(`${label} tenant`, tenant); party(l, c, "primary");
    out.leases.push({ id: l, org_id, property_id: at.p, unit_id: at.u, target_unit_id: at.r ? null : at.u, target_room_id: at.r, status: "active", esign_status: "imported", start_date: "2026-01-01", end_date: null, moved_out_on: null, terminated_on: null, currency: "TWD", rent_amount_minor: 0, ...more });
    return { ...at, l, c };
  };
  const home = (label: string, more: { property?: Row; unit?: Row; room?: Row; lease?: Row; tenant?: Row } = {}): Home => {
    const p = randomUUID(), u = randomUUID(), r = more.room ? randomUUID() : null;
    out.properties.push({ id: p, org_id, name: `${name} ${label}`, country_code: "TW", currency: "TWD", timezone: "Asia/Taipei", archived_at: null, ...more.property });
    out.units.push({ id: u, org_id, property_id: p, label: "A", rental_mode: r ? "by_room" : "whole_unit", ...more.unit });
    if (r) out.rooms.push({ id: r, org_id, unit_id: u, label: "1", archived_at: null, ...more.room });
    return lease(label, { p, u, r }, more.lease, more.tenant);
  };
  const line = (invoice_id: string, line_no: number, charge_type: string, more: Row = {}) => out.invoice_lines.push({ id: randomUUID(), org_id, invoice_id, line_no, charge_type, description: "Synthetic", quantity: 1, unit_amount_minor: 1, amount_minor: 1, ...more });
  const bill = (h: Home, month: string, units = 12, more: Row = {}, charge = "rent") => {
    const id = randomUUID(); out.invoices.push({ id, org_id, property_id: h.p, lease_id: h.l, invoice_number: id, currency: "TWD", issue_date: "2026-10-01", due_date: `${month}-20`, period_start: `${month}-01`, status: "open", total_minor: units * unit, paid_minor: 0, deposit_settled_minor: 0, source: "recurring", void_reason: null, created_at: "2026-10-01", updated_at: "2026-12-02", ...more });
    line(id, 1, charge); return id;
  };
  const share = (payment_id: string, invoice_id: string, units: number) => out.payment_allocations.push({ id: randomUUID(), org_id, payment_id, invoice_id, amount_minor: units * unit, created_at: "2026-12-01" });
  const money = (h: Home, units: number, shares: [string, number][], more: Row) => {
    const id = randomUUID(); out.payments.push({ id, org_id, property_id: h.p, lease_id: h.l, payer_contact_id: h.c, currency: "TWD", amount_minor: units * unit, paid_on: "2026-12-03", method: "bank_transfer", is_deposit: false, created_at: "2026-12-01", updated_at: "2026-12-01", submitted_at: "2026-12-03T01:02:03.123456Z", ...more });
    for (const [i, n] of shares) share(id, i, n); return id;
  };
  const pay = (h: Home, units: number, shares: [string, number][], more: Row = {}) => money(h, units, shares, { status: "confirmed", source: "manager_entry", confirmed_by: ADMIN, confirmed_at: "2026-12-05", ...more });
  const report = (h: Home, units: number, shares: [string, number][] = [], more: Row = {}) => money(h, units, shares, { status: "submitted", source: "tenant_portal", confirmed_by: null, confirmed_at: null, ...more });
  return { out, contact, party, lease, home, line, bill, share, pay, report };
}
/** Rows only: no notices, no money postings, no checks of the app. No statistics either, as right after an import. */
async function plain<T>(work: () => Promise<T>) {
  for (const t of TABLES) await q(`ALTER TABLE ${t} DISABLE TRIGGER USER`);
  try { return await work(); } finally { for (const t of TABLES) await q(`ALTER TABLE ${t} ENABLE TRIGGER USER`); }
}
const write = (all: Record<Table, Row[]>) => plain(async () => {
  for (const t of TABLES) if (all[t].length) { const columns = Object.keys(all[t][0]).join(","); await q(`INSERT INTO ${t}(${columns}) SELECT ${columns} FROM jsonb_populate_recordset(NULL::${t},$1::jsonb)`, [JSON.stringify(all[t])]); }
});

const LEFT = { status: "ended", end_date: "2026-12-05", moved_out_on: "2026-12-05" }, STOP = { status: "void", void_reason: "Synthetic" };
function cases(org: string, name: string, unit: number, people: boolean) {
  const x = company(org, name, unit), user = (who: Person) => ({ user_id: people ? PEOPLE[who] : null }), h: Record<string, Home> = {}, paid = (n = 12) => ({ status: "paid", paid_minor: n * unit });
  h.ended = x.home("ended", { lease: LEFT, tenant: user("tenant of an ended lease") }); x.pay(h.ended, 12, [[x.bill(h.ended, "2026-10", 12, paid()), 12]]); x.bill(h.ended, "2026-11"); x.bill(h.ended, "2026-12", 5);
  h.part = x.home("part", { tenant: user("tenant") }); x.pay(h.part, 20, [[x.bill(h.part, "2026-11", 12, paid()), 12], [x.bill(h.part, "2026-12", 12, { status: "partially_paid", paid_minor: 8 * unit }), 8]]);
  h.stopped = x.home("stopped"); x.bill(h.stopped, "2026-12"); x.bill(h.stopped, "2026-12", 3, { status: "written_off", updated_at: "2026-12-04" }, "utility"); x.bill(h.stopped, "2026-12", 2, STOP); x.bill(h.stopped, "2026-11", 7, { status: "written_off" });
  // A share of a bill that was written off later stays with that bill.
  x.pay(h.stopped, 4, [[x.bill(h.stopped, "2026-10", 9, { status: "written_off" }), 4]]);
  // Money that went back: the payment was reversed. A credit lowers the bill, and the money paid is then more than the bill.
  h.back = x.home("back"); x.pay(h.back, 12, [[x.bill(h.back, "2026-12"), 12]], { status: "reversed" });
  h.credit = x.home("credit"); const credit = x.bill(h.credit, "2026-12", 10, { status: "partially_paid", paid_minor: 4 * unit }); x.line(credit, 2, "credit", { unit_amount_minor: -2 * unit, amount_minor: -2 * unit }); x.pay(h.credit, 4, [[credit, 4]]);
  const less = x.bill(h.credit, "2026-11", 10, paid(10)); x.line(less, 2, "credit"); x.pay(h.credit, 12, [[less, 12]]);
  h.couple = x.home("couple"); const second = x.contact("couple second", user("second tenant")); x.party(h.couple.l, second, "co_tenant"); const shared = x.bill(h.couple, "2026-12"); x.pay(h.couple, 5, [[shared, 5]], { payer_contact_id: second }); x.report(h.couple, 7, [], { payer_contact_id: second });
  // Two leases in one room, one after the other, with bills of the same month.
  h.before = x.home("room", { room: {}, lease: LEFT }); x.bill(h.before, "2026-12", 2); h.after = x.lease("room after", h.before, { start_date: "2026-12-06" }); x.bill(h.after, "2026-12", 10); x.pay(h.after, 10, [[x.bill(h.after, "2026-11", 10, paid(10)), 10]]); x.report(h.after, 10);
  // A report waits for the oldest unpaid bill, or for the bill it names, which can be another lease's.
  h.older = x.home("older"); x.bill(h.older, "2026-10"); x.bill(h.older, "2026-12"); x.report(h.older, 12);
  h.named = x.home("named"); x.bill(h.named, "2026-10"); const november = x.bill(h.named, "2026-11"); x.report(h.named, 12, [[november, 12]]);
  h.payer = x.home("payer"); x.bill(h.payer, "2026-12"); h.helped = x.home("helped"); x.report(h.payer, 12, [[x.bill(h.helped, "2026-12"), 12]]);
  h.dollars = x.home("dollars"); x.bill(h.dollars, "2026-11", 4, { currency: "USD" }); x.bill(h.dollars, "2026-12"); x.report(h.dollars, 4, [], { currency: "USD" });
  h.archived = x.home("archived", { property: { archived_at: "2026-12-06" }, room: { archived_at: "2026-12-06" }, lease: LEFT }); x.bill(h.archived, "2026-12");
  h.waiting = x.home("waiting for a signature", { lease: { status: "pending_signature" } }); x.bill(h.waiting, "2027-01"); h.draft = x.home("draft", { lease: { status: "draft" } }); x.bill(h.draft, "2026-12", 12, { status: "draft" });
  // Noon of the tenth in Taipei is still the ninth in Honolulu, where the lease's own property is.
  const far = x.home("far", { property: { timezone: "Pacific/Honolulu" } }); h.elsewhere = x.home("elsewhere", { lease: { property_id: far.p } }); x.bill(h.elsewhere, "2026-12", 12, { property_id: far.p });
  h.none = x.home("no bills");
  // Money received stays in its month when the lease is over (MGT-157-AC15): bills of earlier months that were paid after the move-out, one of them in part
  // before the rest was written off, one that is only marked as paid; and homes that were archived or let by the room since.
  h.late = x.home("late", { lease: LEFT }); const after = { paid_on: "2026-12-08", confirmed_at: "2026-12-09" }; x.pay(h.late, 12, [[x.bill(h.late, "2026-10", 12, paid()), 12]], after); x.pay(h.late, 4, [[x.bill(h.late, "2026-11", 9, { status: "written_off", paid_minor: 4 * unit }), 4]], after); x.bill(h.late, "2026-09", 12, paid());
  h.gone = x.home("gone", { property: { archived_at: "2026-12-09" }, lease: LEFT }); x.pay(h.gone, 12, [[x.bill(h.gone, "2026-10", 12, paid()), 12]], after);
  h.rooms = x.home("rooms since", { unit: { rental_mode: "by_room" }, lease: LEFT }); x.out.rooms.push({ id: randomUUID(), org_id: org, unit_id: h.rooms.u, label: "1", archived_at: null }); x.pay(h.rooms, 8, [[x.bill(h.rooms, "2026-10", 12, { status: "partially_paid", paid_minor: 8 * unit }), 8]], after);
  // A sent 退租結算 took bills from the deposit (MGT-157-AC9): one completely, one after a payment, and a part of one that is still owed and gets the report.
  h.settled = x.home("settled", { lease: LEFT }); const fromDeposit = (n: number, paidUnits: number, status: string) => ({ status, paid_minor: paidUnits * unit, deposit_settled_minor: n * unit });
  x.bill(h.settled, "2026-10", 12, fromDeposit(12, 0, "paid")); x.pay(h.settled, 8, [[x.bill(h.settled, "2026-11", 12, fromDeposit(3, 4, "partially_paid")), 4], [x.bill(h.settled, "2026-12", 12, fromDeposit(8, 4, "paid")), 4]]); x.report(h.settled, 5);
  // One of which a part was paid and a part taken from the deposit, and the rest written off.
  x.pay(h.settled, 4, [[x.bill(h.settled, "2026-09", 12, fromDeposit(3, 4, "written_off")), 4]]);
  if (people) x.out.property_owners.push({ id: randomUUID(), org_id: org, property_id: h.part.p, owner_contact_id: x.contact("owner", { is_tenant: false, is_owner: true, ...user("owner of one property") }), effective_from: "2026-01-01" });
  return { ...x, h };
}
let ours: ReturnType<typeof cases>, theirs: ReturnType<typeof cases>;
const sessions = {} as Record<"admin" | "manager" | "accountant" | "maintenance", Session>;
const setting = async (key: string, on: boolean) => {
  await q("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, OURS]);
  await q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,$3::boolean) WHERE id=$1", [OURS, key, on]);
};
const runtime = globalThis as typeof globalThis & { React?: typeof React }, previousReact = runtime.React;
test.before(async () => {
  runtime.React = React; createRequire(import.meta.url).extensions[".css"] = () => {};
  clone = await cloneTestDatabase(); db = new Client({ connectionString: clone.url }); await db.connect();
  for (const { t } of await q<{ t: string }>("SELECT c.oid::regclass::text t FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='r' AND n.nspname IN ('app','public')")) await q(`ALTER TABLE ${t} SET (autovacuum_enabled=false)`);
  for (const id of Object.values(PEOPLE)) {
    await q("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [id, `${id}@example.invalid`]);
    await q("INSERT INTO profiles(id,display_name) VALUES($1,'Synthetic') ON CONFLICT(id) DO NOTHING", [id]);
  }
  for (const org of [OURS, OTHER]) await q("INSERT INTO organizations(id,name,country_code,default_currency,timezone) VALUES($1,'Synthetic','TW','TWD','Asia/Taipei')", [org]);
  for (const key of ["brand_v2", "brand_v3", "billing_previews", "deposit_settlement", "record_history", "move_out_notice", "lease_renewal"]) await setting(key, true);
  for (const [org, who, role, status] of [[OURS, "admin", "admin", "active"], [OTHER, "admin", "admin", "active"], [OURS, "manager", "manager", "active"], [OURS, "accountant", "accountant", "active"], [OURS, "maintenance", "maintenance", "active"],
    [OURS, "suspended", "admin", "suspended"], [OTHER, "administrator of the other company", "admin", "active"]] as const) await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,$3,$4)", [org, PEOPLE[who], role, status]);
  ours = cases(OURS, "Ours", 100_000, true); theirs = cases(OTHER, "Theirs", 777, false); await write(ours.out); await write(theirs.out);
  // October is closed.
  await q("INSERT INTO month_closes(org_id,period_month,closed_by) VALUES($1,'2026-10-01',$2)", [OURS, ADMIN]);
  await q("INSERT INTO app.b059_unit_assignments(org_id,member_id,unit_id,created_by) SELECT $1,id,$2,$3 FROM org_members WHERE org_id=$1 AND user_id=$4", [OURS, ours.h.part.u, ADMIN, PEOPLE.maintenance]);
  for (const role of ["admin", "manager", "accountant", "maintenance"] as const) sessions[role] = { ...await decisionSession(db, PEOPLE[role], "staff", role, OURS), locale: "zh-TW" };
});
test.after(async () => { proto.query = realQuery; runtime.React = previousReact; try { await db?.end(); } finally { await clone?.cleanup(); } });

type Ask = (sql: string, values: unknown[]) => Promise<Row[]>;
/** The settings of the page's own read. */
const as = <T>(user: string, org: string, work: (ask: Ask) => Promise<T>) => tx(user, async (client) => {
  await client.query("SET LOCAL enable_seqscan = off"); await client.query("SET LOCAL statement_timeout = '60s'");
  return work(async (sql, values) => (await client.query(sql, values)).rows as Row[]);
}, { orgId: org, environment: "live" });
/** The owner of the tables sees every company's rows: only the statement itself holds the companies apart. */
async function asOwner<T>(work: (ask: Ask) => Promise<T>) {
  await q("BEGIN READ ONLY"); await q("SET LOCAL enable_seqscan = off"); await q("SET LOCAL statement_timeout = '60s'");
  try { return await work((sql, values) => q(sql, values)); } finally { await q("ROLLBACK"); }
}
const valuesOf = (lease: string, org: string = OURS) => [org, "2026-12-01", AT, lease];
/** An amount that the other company's rows had a part in: ours are whole hundred thousands, theirs are not. */
const theirsShown = (text: string) => /(Minor|Amount)":"\d*[1-9]\d{0,4}"/.test(text);
async function compare(about: string, user: string | null, scope: string, org: string, leases: string[]) {
  let rows = 0, text = "";
  await (user ? (work: (ask: Ask) => Promise<void>) => as(user, scope, work) : asOwner)(async (ask) => {
    for (const way of WAYS) for (const lease of leases) {
      const old = await ask(LEASE_MONTHS_BEFORE[way], valuesOf(lease, org)), now = await ask(NOW[way], valuesOf(lease, org));
      assert.deepEqual(now, old, `${about}, ended leases ${way}, ${Object.entries({ ...ours.h }).find(([, h]) => h.l === lease)?.[0] ?? lease}`); rows += now.length; text += JSON.stringify(now);
    }
  });
  return { rows, text };
}
const leasesOf = (x: { h: Record<string, Home> }) => Object.values(x.h).map((h) => h.l);

test("each kind of lease has its months and amounts, to the cent, without and with ended leases", async () => {
  // Spec-Change: MGT-157-AC15. What was received before a bill was written off is in its month ("stopped" 10 and "late" 11: 4/4/0, it was 0/0/0).
  // month total/confirmed/remaining, "reported" with a report that waits, the stopped bills with their amount
  const want: Record<string, [off: string, on?: string]> = {
    ended: ["12 5/0/5, 11 12/0/12, 10 12/12/0", "12 5/0/5 ended, 11 12/0/12 ended, 10 12/12/0 ended"], part: ["12 12/8/4, 11 12/12/0"],
    stopped: ["12 12/0/12", "12 12/0/12 2 stopped 5 written_off, 11 0/0/0 1 stopped 7 written_off, 10 4/4/0 1 stopped 9 written_off"], back: ["12 12/0/12"], credit: ["12 10/4/6, 11 10/12/0"], couple: ["12 12/5/7 reported"],
    before: ["12 2/0/2", "12 2/0/2 ended"], after: ["12 10/0/10 reported, 11 10/10/0"], older: ["12 12/0/12, 10 12/0/12 reported"], named: ["11 12/0/12 reported, 10 12/0/12"], payer: ["12 12/0/12"], helped: ["12 12/0/12 reported"],
    dollars: ["12 12/0/12, 11 4/0/4 USD reported"], archived: ["12 12/0/12", "12 12/0/12 ended"], waiting: ["01 12/0/12"], draft: [""], elsewhere: ["12 12/0/12"], none: [""],
    late: ["10 12/12/0, 09 12/0/12", "11 4/4/0 ended 1 stopped 5 written_off, 10 12/12/0 ended, 09 12/0/12 ended"], gone: ["10 12/12/0", "10 12/12/0 ended"], rooms: ["10 12/8/4", "10 12/8/4 ended"],
    settled: ["12 12/4/0, 11 12/4/5 reported, 10 12/0/0", "12 12/4/0 ended, 11 12/4/5 reported ended, 10 12/0/0 ended, 09 7/4/0 ended 1 stopped 5 written_off"] };
  const U = 100_000, n = (value: unknown) => Number(value) / U;
  await as(PEOPLE.accountant, OURS, async (ask) => {
    for (const [i, way] of WAYS.entries()) for (const [name, lines] of Object.entries(want)) {
      const rows = await ask(NOW[way], valuesOf(ours.h[name].l));
      assert.equal(rows.map((r) => `${String(r.month).slice(5)} ${n(r.totalMinor)}/${n(r.confirmedMinor)}/${n(r.remainingMinor)}${r.currency === "TWD" ? "" : ` ${r.currency}`}${r.has_pending_report ? " reported" : ""}${r.leaseEnded ? " ended" : ""}${r.stopCount ? ` ${r.stopCount} stopped ${n(r.stopAmount)} ${r.stopKind}` : ""}`).join(", "), lines[i] ?? lines[0], `${name}, ended leases ${way}`);
      assert.ok(rows.every((r) => Boolean(r.reportId) === r.has_pending_report && r.currentMonth === "2026-12" && r.propertyToday === (name === "elsewhere" ? "2026-12-09" : "2026-12-10")), name);
    }
  });
  assert.deepEqual(Object.keys(want).sort(), Object.keys(ours.h).sort());
});

test("both forms answer the same for staff, for people who see a part of the rows and for people who see none", async (t) => {
  const seen = {} as Record<Person, number>;
  for (const who of Object.keys(PEOPLE) as Person[]) {
    const mine = await compare(who, PEOPLE[who], OURS, OURS, leasesOf(ours)); seen[who] = mine.rows; assert.ok(!theirsShown(mine.text), `${who} sees the other company`);
    // A lease of the other company, asked for in ours; and the other company asked for, while the request belongs to ours.
    assert.equal((await compare(`${who}, their leases`, PEOPLE[who], OURS, OURS, leasesOf(theirs))).rows, 0, who); assert.equal((await compare(`${who}, their company`, PEOPLE[who], OURS, OTHER, leasesOf(theirs))).rows, 0, who);
  }
  // The check itself: inside the other company its amounts are seen.
  assert.ok(theirsShown((await compare("inside the other company", PEOPLE["administrator of the other company"], OTHER, OTHER, leasesOf(theirs))).text));
  t.diagnostic(`rows shown: ${JSON.stringify(seen)}`);
  for (const who of ["suspended", "administrator of the other company", "stranger"] as const) assert.equal(seen[who], 0, who);
  for (const who of ["tenant", "second tenant", "tenant of an ended lease", "owner of one property"] as const) assert.ok(seen[who] > 0 && seen[who] < 10, `${who}: ${seen[who]} rows, a part of them`);
  for (const who of ["manager", "accountant"] as const) assert.equal(seen[who], seen.admin, who);
});

/** The page as the browser gets it, with everything it waits for. */
async function pageOf(session: Session, id: string, tab: string) {
  const { mgt180LeasePage } = await import("../components/v3/m/leases/mgt180-page");
  const element = await mgt180LeasePage({ session, id, query: { tab } }); assert.ok(element);
  const router = { push() {}, replace() {}, refresh() {}, prefetch() {}, back() {}, forward() {} } as never; let html = "";
  for await (const part of (await prerenderToNodeStream(createElement(AppRouterContext.Provider, { value: router }, element))).prelude) html += part; return html;
}
test("every tab of the page is the same, in 3.0 and in 4.0, for each role, without and with ended leases", async (t) => {
  let pages = 0, amounts = 0;
  for (const v4 of [false, true]) for (const leaseEnd of [false, true]) {
    await setting("brand_v4", v4); await setting("lease_end_invoices", leaseEnd);
    for (const role of ["admin", "manager", "accountant"] as const) for (const name of role === "admin" ? ["part", "ended", "stopped", "couple", "after", "late", "settled"] : ["part", "ended"]) for (const tab of ["", "pay", "fees", "deposit", "handover", "settlement"]) {
      const id = ours.h[name].l, about = `${role}, ${name}, ${tab || "summary"}, ${v4 ? "4.0" : "3.0"}, ended leases ${leaseEnd}`, now = await pageOf(sessions[role], id, tab);
      plainForm = 0; const old = await pageOf(sessions[role], id, tab).finally(() => { assert.ok(plainForm! >= 1, `${about}: the statement is used`); plainForm = null; });
      assert.equal(now, old, about); pages++; if (tab === "pay" && name === "settled") assert.match(now, /已用押金扣抵/, about); if (tab === "pay" && name === "part") { assert.match(now, /8,000/, about); amounts++; }
    }
    // Maintenance staff, also with this home given to them, never read a bill; the other company's lease is not found.
    assert.deepEqual(await readMgt180Bills(sessions.maintenance, ours.h.part.l), { state: "forbidden" });
    const foreign = await readMgt180Bills(sessions.admin, theirs.h.part.l); assert.ok(foreign.state === "ready" && !foreign.months.length);
  }
  t.diagnostic(`${pages} pages compared, ${amounts} with the paid amount looked up`); await setting("brand_v4", false);
});

/** Homes with one lease and twelve bills each, all paid but the last two; every fifth has a report that waits. */
async function homes(count: number, name: string, org: string = OURS) {
  await plain(async () => {
    await q(`CREATE TABLE app.${name} AS SELECT n,gen_random_uuid() p,gen_random_uuid() u,gen_random_uuid() l,gen_random_uuid() c FROM generate_series(1,${count}) n`);
    await q(`CREATE TABLE app.${name}_months AS SELECT h.*,m,gen_random_uuid() i,gen_random_uuid() y,(date '2026-12-01'-m*interval '1 month')::date d FROM app.${name} h,generate_series(0,11) m`);
    await q(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone) SELECT p,$1,'Synthetic '||n,'TW','TWD','Asia/Taipei' FROM app.${name}`, [org]);
    await q(`INSERT INTO units(id,org_id,property_id,label) SELECT u,$1,p,'A' FROM app.${name}`, [org]);
    await q(`INSERT INTO contacts(id,org_id,display_name,is_tenant) SELECT c,$1,'Synthetic '||n,true FROM app.${name}`, [org]);
    await q(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor) SELECT l,$1,p,u,u,'active','imported','2026-01-01','TWD',0 FROM app.${name}`, [org]);
    await q(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) SELECT $1,l,c,'primary' FROM app.${name}`, [org]);
    await q(`INSERT INTO invoices(id,org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status,total_minor,paid_minor) SELECT i,$1,p,l,i::text,'TWD',d+4,d,(CASE WHEN m>1 THEN 'paid' ELSE 'open' END)::invoice_status,1200000,CASE WHEN m>1 THEN 1200000 ELSE 0 END FROM app.${name}_months`, [org]);
    await q(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) SELECT $1,i,1,'rent','Synthetic',1200000,1200000 FROM app.${name}_months`, [org]);
    await q(`INSERT INTO payments(id,org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,confirmed_by,confirmed_at) SELECT y,$1,p,l,c,'TWD',1200000,d+4,'bank_transfer','confirmed','manager_entry',$2,d+4 FROM app.${name}_months WHERE m>1`, [org, ADMIN]);
    await q(`INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) SELECT $1,y,i,1200000 FROM app.${name}_months WHERE m>1`, [org]);
    await q(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_at) SELECT $1,p,l,c,'TWD',1200000,'2026-12-06','bank_transfer','submitted','tenant_portal','2026-12-06' FROM app.${name} WHERE n%5=0`, [org]);
  });
  return (await q<{ l: string }>(`SELECT l::text FROM app.${name} WHERE n=5`))[0].l;
}
/** Rows that each statement read, by the database's own count inside the one transaction. */
const readBy = (statements: typeof NOW, leases: string[]) => as(ADMIN, OURS, async (ask) => {
  const count = async () => new Map((await ask("SELECT relname::text t,(coalesce(seq_tup_read,0)+coalesce(idx_tup_fetch,0))::float8 n FROM pg_stat_xact_all_tables WHERE schemaname IN ('app','public')", [])).map((r) => [String(r.t), Number(r.n)]));
  const out: Record<string, number> = {};
  for (const way of WAYS) for (const [i, lease] of leases.entries()) {
    const from = await count(); await ask(statements[way], valuesOf(lease)); const to = await count(); const by = (t: string) => (to.get(t) ?? 0) - (from.get(t) ?? 0);
    out[`${way}${i} others`] = [...to.keys()].reduce((sum, t) => sum + (t === "contacts" ? 0 : by(t)), 0); out[`${way}${i} money`] = ["leases", "invoices", "invoice_lines", "payments", "payment_allocations"].reduce((sum, t) => sum + by(t), 0);
    out[`${way}${i} contacts`] = by("contacts");
  }
  return out;
});
test("60 and 600 leases, right after an import and with statistics: the same answers, and one lease's page reads no more rows in the larger company", async (t) => {
  const first = await homes(60, "zz_first"), named = [ours.h.ended.l, ours.h.part.l, ours.h.stopped.l, ours.h.credit.l, ours.h.before.l, ours.h.after.l, ours.h.late.l, first], read: Record<string, Record<string, number>> = {}, before: Record<string, Record<string, number>> = {};
  const measure = async (state: string) => {
    // Every kind of lease as the owner of the tables, and the ones with bills of each kind with the access rules.
    await compare(state, null, OURS, OURS, [...leasesOf(ours), first]); await compare(`${state}, administrator`, ADMIN, OURS, OURS, named);
    read[state] = await readBy(NOW, [first, ours.h.part.l]); before[state] = await readBy(LEASE_MONTHS_BEFORE, [first]);
  };
  const contactsNow = async () => Number((await q("SELECT count(*) n FROM contacts WHERE org_id=$1", [OURS]))[0].n), contacts = { 60: await contactsNow(), 600: 0 };
  await measure("60 after import"); await homes(540, "zz_more"); await homes(300, "zz_others", OTHER); contacts[600] = await contactsNow(); await measure("600 after import");
  await q("ANALYZE"); await measure("600 with statistics");
  await plain(async () => { await q("DELETE FROM payment_allocations WHERE payment_id IN (SELECT y FROM app.zz_more_months)"); await q("DELETE FROM payments WHERE lease_id IN (SELECT l FROM app.zz_more)");
    await q("DELETE FROM invoice_lines WHERE invoice_id IN (SELECT i FROM app.zz_more_months)"); await q("DELETE FROM invoices WHERE lease_id IN (SELECT l FROM app.zz_more)"); await q("DELETE FROM lease_parties WHERE lease_id IN (SELECT l FROM app.zz_more)"); await q("DELETE FROM leases WHERE id IN (SELECT l FROM app.zz_more)"); });
  await q("ANALYZE"); await measure("60 with statistics");
  t.diagnostic(`rows read now: ${JSON.stringify(read)}`); t.diagnostic(`rows read by the plain form: ${JSON.stringify(before)}`);
  for (const when of ["after import", "with statistics"]) for (const [key, small] of Object.entries(read[`60 ${when}`])) {
    const large = read[`600 ${when}`][key];
    // Without statistics the access rule of a payment looks its payer up among all contacts of the company (app.f20_owns_lease_party), once for each row it
    // is asked about. That lookup is the rule's own and not part of this statement; what counts here is that it is not asked more often.
    if (key.endsWith("contacts") && when === "after import") { assert.ok(large / contacts[600] <= small / contacts[60] + 1, `${key}, ${when}: from ${small} of ${contacts[60]} to ${large} of ${contacts[600]}`); continue; }
    assert.ok(large <= small * 1.1 + 20, `${key}, ${when}: ${small} rows with 60 leases, ${large} with 600`);
    // The first lease has 12 bills, 10 payments with a share each, and a report.
    if (key.endsWith("money")) assert.ok(large <= 150, `${key}, ${when}: ${large} rows of bills and payments for one lease`);
  }
});

test("a row of another company never counts, even if one of our rows were linked to it", async (t) => {
  // The database refuses such rows. Without that check, in this copy of the database only, the statement still compares the company of every row it reaches.
  for (const { t: table, c } of await q<{ t: string; c: string }>("SELECT conrelid::regclass::text t,quote_ident(conname) c FROM pg_constraint WHERE contype='f' AND conrelid=ANY($1::regclass[])", [TABLES])) await q(`ALTER TABLE ${table} DROP CONSTRAINT ${c}`);
  const a = company(OURS, "Ours", 100_000), b = company(OTHER, "Theirs", 777), far = b.home("far"), h: Record<string, Home> = {}, M = "2026-12";
  h.share = a.home("x1"); b.share(a.pay(h.share, 3, []), a.bill(h.share, M), 3);
  h.payment = a.home("x2"); a.share(b.pay(far, 4, []), a.bill(h.payment, M), 4);
  h.reportShare = a.home("x3"); a.bill(h.reportShare, "2026-11"); b.share(a.report(h.reportShare, 12), a.bill(h.reportShare, M), 12);
  h.report = a.home("x4"); a.bill(h.report, M); b.report(h.report, 12);
  h.namedReport = a.home("x5"); a.share(b.report(far, 12), a.bill(h.namedReport, M), 12);
  h.theirShare = a.home("x6"); b.share(a.report(a.home("x6 payer"), 12), a.bill(h.theirShare, M), 12);
  const room = randomUUID(); h.room = a.home("x7", { unit: { rental_mode: "by_room" }, lease: { target_unit_id: null, target_room_id: room } }); a.bill(h.room, M); b.out.rooms.push({ id: room, org_id: OTHER, unit_id: h.room.u, label: "2", archived_at: null });
  const unit = randomUUID(); h.unit = a.home("x8", { lease: { unit_id: unit, target_unit_id: unit } }); a.bill(h.unit, M); b.out.units.push({ id: unit, org_id: OTHER, property_id: h.unit.p, label: "B", rental_mode: "whole_unit" });
  h.property = a.home("x9", { unit: { property_id: far.p, label: "C" }, lease: { property_id: far.p } }); a.bill(h.property, M);
  h.calendar = a.home("x10", { lease: { property_id: far.p } }); a.bill(h.calendar, M);
  h.bills = a.home("x11"); a.bill(h.bills, M); b.bill(h.bills, M); b.bill(h.bills, M, 5, STOP); b.report(h.bills, 1);
  h.lines = a.home("x12"); b.line(a.bill(h.lines, M, 1, STOP), 2, "utility"); h.lease = b.lease("x13", a.home("x13", { lease: { status: "draft" } })); a.bill(h.lease, M);
  await write(a.out); await write(b.out); const linked = leasesOf({ h });
  for (const [who, user] of [["an administrator", ADMIN], ["the owner of the tables", null]] as const) { const seen = await compare(`linked rows, ${who}`, user, OURS, OURS, linked); assert.ok(seen.rows > 10 && !theirsShown(seen.text), `${who}: a row of the other company is shown`); }
  // Each comparison is needed where the database hides nothing: without it one of the answers changes. For an administrator none changes, as the access rules hide the other company by themselves.
  const drop: Record<string, [string, string][]> = {
    "the lease": [["   WHERE l.org_id = $1 AND l.status", "   WHERE l.status"]], "the lease's room": [["ON r.org_id = $1\n", "ON true\n"]], "the lease's unit": [["u ON u.org_id = $1\n", "u ON true\n"]], "the unit's property": [["ON pr.org_id = $1\n", "ON true\n"]],
    "the lease's property": [["ON lp.org_id = $1\n", "ON true\n"], ["OR lp.org_id = $1)", "OR lp.org_id IS NOT NULL)"]], "bills of the lease": [["i ON i.org_id = $1", "i ON true"], ["   WHERE i.org_id = $1\n     AND i.status NOT IN", "   WHERE i.status NOT IN"]],
    "shares of a bill": [["pa.org_id = $1 AND pa.invoice_id = i.id", "pa.invoice_id = i.id"]], "payments of a bill": [["ON p.org_id = $1 AND p.status", "ON p.status"]], "reports": [["p.org_id = $1 AND p.source", "p.source"]], "shares of a report": [["pa ON pa.org_id = $1", "pa ON true"]],
    "a report's own shares": [["pa WHERE pa.org_id = $1)\n), selected_bill_facts", "pa)\n), selected_bill_facts"]], "lines of a stopped bill": [["il WHERE il.org_id = $1 AND", "il WHERE"]] };
  const without = async (ask: Ask) => {
    const out: Record<string, number> = {};
    for (const [name, steps] of Object.entries(drop)) { out[name] = 0; let met = 0;
      for (const way of WAYS) { const wrong = steps.reduce((sql, [from, to]) => sql.replaceAll(from, to), NOW[way]); if (wrong === NOW[way]) continue; met++;
        for (const lease of linked) if (!isDeepStrictEqual(await ask(wrong, valuesOf(lease)), await ask(NOW[way], valuesOf(lease)))) out[name]++; }
      assert.ok(met > 0, `${name}: the statement has no such comparison`); }
    return out;
  };
  const open = await asOwner(without), hidden = await as(ADMIN, OURS, without); t.diagnostic(`answers that change without a comparison: ${JSON.stringify(open)}`);
  for (const [name, n] of Object.entries(open)) assert.ok(n > 0, `${name}: the company is not needed there?`);
  assert.deepEqual(Object.values(hidden).filter(Boolean), []);
});
