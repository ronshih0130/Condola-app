// 月結 reads the month's bills with the payments of those bills, and of all other months only which one is still open. Amounts, the open month and
// whether the month can be closed are the same as in the statements from before, on the page and when the month is closed. Synthetic data only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { Client } from "pg";
import { closeStatus, monthCloseReadiness, monthToClose } from "./b3-month-close";
import { decisionSession } from "./b062-owner-payments.test.fixture";
import { tx } from "./db";
import { closeMonth } from "./domain";
import { FlowError } from "./errors";
import { ASKED_BY_EVERY_ROW, knownStates, knowsOnly } from "./fixtures/known-tables";
import { MONTH_CLOSE_BEFORE } from "./fixtures/month-close-before";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
type Kind = keyof typeof MONTH_CLOSE_BEFORE;
/** Which of the three statements this is, by what it answers: the month's money, the state of the month, the month the page opens. */
const kindOf = (sql: unknown): Kind | null => typeof sql !== "string" ? null : sql.includes("reviewed GROUP BY currency") ? "totals" : sql.includes('AS "notEnded"') ? "state" : /^WITH cal AS[^]*AS month\s+FROM cal$/.test(sql) ? "first" : null;
/** The text that the app sends now, as it was last seen, and while `before` is a list, the statements that were replaced by the earlier ones. */
const now = {} as Record<Kind, string>; let before: Kind[] | null = null, direct = false;
type Query = (this: Client, ...args: unknown[]) => unknown;
const proto = Client.prototype as unknown as { query: Query }, realQuery = proto.query;
proto.query = function (...args) {
  const kind = direct ? null : kindOf(args[0]);
  if (kind && before) { before.push(kind); args[0] = MONTH_CLOSE_BEFORE[kind]; } else if (kind) now[kind] = args[0] as string;
  return realQuery.apply(this, args);
};
const earlier = async <T>(work: () => Promise<T>) => { const list: Kind[] = before = []; try { return { value: await work(), list }; } finally { before = null; } };

let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
/** One person, signed in once, with every company: two sign-ins of one person in the same millisecond would be one consent. */
let signedIn: Session;
type Row = Record<string, unknown>;
const q = <T extends object = Row>(sql: string, values: unknown[] = []) => db.query(sql, values).then((r) => r.rows as T[]);
const TABLES = ["properties", "units", "contacts", "leases", "lease_parties", "invoices", "payments", "payment_allocations", "expenses", "ledger_transactions", "month_closes"] as const;
type Books = Record<(typeof TABLES)[number], Row[]>;
const ADMIN = randomUUID(), AT = "2026-06-10T04:00:00.000Z";
test.before(async () => {
  clone = await cloneTestDatabase(); db = new Client({ connectionString: clone.url }); await db.connect();
  for (const { t } of await q<{ t: string }>("SELECT c.oid::regclass::text t FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='r' AND n.nspname IN ('app','public')")) await q(`ALTER TABLE ${t} SET (autovacuum_enabled=false)`);
  await q("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [ADMIN, `${ADMIN}@example.invalid`]);
  await q("INSERT INTO profiles(id,display_name) VALUES($1,'Synthetic') ON CONFLICT(id) DO NOTHING", [ADMIN]);
  signedIn = { ...await decisionSession(db, ADMIN, "staff", "admin"), locale: "zh-TW" };
  for (const key of ["brand_v2", "brand_v3"]) await q("INSERT INTO platform_settings(key,value) VALUES($1,'{\"enabled\":true,\"allowed_org_ids\":[]}') ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key]);
});
test.after(async () => { proto.query = realQuery; try { await db?.end(); } finally { await clone?.cleanup(); } });

/** A company with brand 3.0 whose administrator is ADMIN. */
async function company(org = randomUUID(), timezone = "Asia/Taipei") {
  await q("INSERT INTO organizations(id,name,country_code,default_currency,timezone,feature_flags) VALUES($1,'Synthetic','TW','TWD',$2,'{\"brand_v2\":true,\"brand_v3\":true}')", [org, timezone]);
  await q("UPDATE platform_settings SET value=jsonb_set(value,'{allowed_org_ids}',value->'allowed_org_ids'||to_jsonb($1::text)) WHERE key IN ('brand_v2','brand_v3')", [org]);
  await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')", [org, ADMIN]);
  return { ...signedIn, orgId: org, liveOrgId: org };
}
/** Rows only: no notices, no postings, no checks of the app, no check that a row's partner is in the same company. */
async function plain<T>(work: () => Promise<T>) {
  try {
    for (const t of TABLES) await q(`ALTER TABLE ${t} DISABLE TRIGGER ALL`);
    return await work();
  } finally { for (const t of TABLES) await q(`ALTER TABLE ${t} ENABLE TRIGGER ALL`); }
}
const write = (all: Books) => plain(async () => {
  for (const t of TABLES) if (all[t].length) { const columns = Object.keys(all[t][0]).join(","); await q(`INSERT INTO ${t}(${columns}) SELECT ${columns} FROM jsonb_populate_recordset(NULL::${t},$1::jsonb)`, [JSON.stringify(all[t])]); }
});
/** The rows of one company with one home and two leases. */
function books(org_id: string, currency = "TWD", timezone = "Asia/Taipei") {
  const out = Object.fromEntries(TABLES.map((t) => [t, []])) as unknown as Books, p = randomUUID(), u = randomUUID(), c = randomUUID(), l = randomUUID(), l2 = randomUUID();
  out.properties.push({ id: p, org_id, name: "Synthetic", country_code: "TW", currency, timezone }); out.units.push({ id: u, org_id, property_id: p, label: "A" }); out.contacts.push({ id: c, org_id, display_name: "Synthetic", is_tenant: true });
  for (const id of [l, l2]) { out.leases.push({ id, org_id, property_id: p, unit_id: u, target_unit_id: u, status: id === l ? "active" : "ended", esign_status: "imported", start_date: "2026-01-01", currency, rent_amount_minor: 0 }); out.lease_parties.push({ id: randomUUID(), org_id, lease_id: id, contact_id: c, role: "primary" }); }
  const bill = (day: string | null, status = "open", total_minor: number | string = 1200, paid_minor: number | string = status === "paid" ? total_minor : 0, more: Row = {}) => {
    const id = randomUUID(); out.invoices.push({ id, org_id, property_id: p, lease_id: l, invoice_number: id, currency, issue_date: "2026-01-01", due_date: "2026-06-05", period_start: day, status, total_minor, paid_minor, source: "recurring", einvoice_status: "not_applicable", void_reason: status === "void" ? "Synthetic" : null, created_at: "2026-01-01", updated_at: "2026-01-01", ...more }); return id;
  };
  const share = (payment_id: string, invoice_id: string, amount_minor: number | string, more: Row = {}) => out.payment_allocations.push({ id: randomUUID(), org_id, payment_id, invoice_id, amount_minor, created_at: "2026-01-01", ...more });
  const pay = (paid_on: string, shares: [string, number | string][] = [], more: Row = {}) => {
    const id = randomUUID(), status = String(more.status ?? "confirmed"), sure = status === "confirmed" || status === "reversed";
    out.payments.push({ id, org_id, property_id: p, lease_id: l, payer_contact_id: c, currency, amount_minor: 1200, paid_on, report_month: null, method: "bank_transfer", source: "manager_entry", is_deposit: false, confirmed_by: sure ? ADMIN : null, confirmed_at: sure ? "2026-01-01" : null, rejected_reason: status === "rejected" ? "Synthetic" : null, created_at: "2026-01-01", updated_at: "2026-01-01", ...more, status });
    for (const [i, n] of shares) share(id, i, n); return id;
  };
  const cost = (incurred_on: string, status = "approved", report_month: string | null = null) => out.expenses.push({ id: randomUUID(), org_id, property_id: p, category: "repair", currency, amount_minor: 100, incurred_on, report_month, paid_by: "manager_firm", bill_to: "owner", status, reimbursement_status: "not_applicable", created_at: "2026-01-01", updated_at: "2026-01-01" });
  const post = (effective_date: string, kind = "owner_payout", source_table = "b014_owner_transfer_v1") => out.ledger_transactions.push({ id: randomUUID(), org_id, property_id: p, kind, currency, effective_date, source_table, reverses_transaction_id: kind === "reversal" ? randomUUID() : null, reason: kind === "reversal" ? "Synthetic" : null, created_at: "2026-01-01" });
  const closed = (...months: string[]) => out.month_closes.push(...months.map((m) => ({ id: randomUUID(), org_id, period_month: `${m}-01`, closed_by: ADMIN, created_at: "2026-06-01" })));
  const paid = (...months: string[]) => months.forEach((m) => pay(`${m}-05`, [[bill(`${m}-01`, "paid"), 1200]]));
  return { out, l, l2, bill, share, pay, cost, post, closed, paid };
}

/** The page for one month with the statements of now and of before: the same checks and the same answer to "can it be closed". */
async function sameMonth(session: Session, month: string, on: boolean, about: string) {
  const read = () => monthCloseReadiness(session, month, tx, async () => on), checks = await read(), old = await earlier(read);
  assert.ok(checks && old.value, about); assert.ok(old.list.includes("state") && (checks.closedAt || old.list.includes("totals")), `${about}: the earlier statements were sent`);
  assert.deepEqual(checks, old.value, about); assert.deepEqual(closeStatus(checks), closeStatus(old.value), about);
  return checks;
}
async function sameFirst(session: Session, at: string, about: string) {
  const month = await monthToClose(session, new Date(at)), old = await earlier(() => monthToClose(session, new Date(at)));
  assert.deepEqual(old.list, ["first"], about); assert.equal(month, old.value, about); return month;
}
/** Closes the month and takes it back again: what the app answered, and which months were closed then. */
async function tryClose(session: Session, month: string) {
  const closes = () => q<{ id: string; m: string }>("SELECT id::text,to_char(period_month,'YYYY-MM') m FROM month_closes WHERE org_id=$1 ORDER BY period_month", [session.orgId]), was = await closes();
  const answer = await closeMonth(session, month, "").then(String, (error: unknown) => { if (error instanceof FlowError) return error.key; throw error; }), then = await closes();
  await plain(() => q("DELETE FROM month_closes WHERE org_id=$1 AND NOT id=ANY($2::uuid[])", [session.orgId, was.map((r) => r.id)]));
  return { answer, months: then.map((r) => r.m) };
}
async function sameClose(session: Session, month: string, about: string) {
  const out = await tryClose(session, month), old = await earlier(() => tryClose(session, month));
  assert.deepEqual(out, old.value, about); return out;
}

/** Homes with one lease each and a bill for each of twelve months, paid but the last two. */
const homes = (org: string, count: number, name: string) => plain(async () => {
  await q(`CREATE TABLE app.${name} AS SELECT n,gen_random_uuid() p,gen_random_uuid() u,gen_random_uuid() l,gen_random_uuid() c FROM generate_series(1,${count}) n`);
  await q(`CREATE TABLE app.${name}_months AS SELECT h.*,m,gen_random_uuid() i,gen_random_uuid() y,(date '2026-05-01'-m*interval '1 month')::date d FROM app.${name} h,generate_series(0,11) m`);
  await q(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone) SELECT p,$1,'Synthetic '||n,'TW','TWD','Asia/Taipei' FROM app.${name}`, [org]);
  await q(`INSERT INTO units(id,org_id,property_id,label) SELECT u,$1,p,'A' FROM app.${name}`, [org]);
  await q(`INSERT INTO contacts(id,org_id,display_name,is_tenant) SELECT c,$1,'Synthetic '||n,true FROM app.${name}`, [org]);
  await q(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor) SELECT l,$1,p,u,u,'active','imported','2025-01-01','TWD',0 FROM app.${name}`, [org]);
  await q(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) SELECT $1,l,c,'primary' FROM app.${name}`, [org]);
  await q(`INSERT INTO invoices(id,org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status,total_minor,paid_minor) SELECT i,$1,p,l,i::text,'TWD',d+4,d,(CASE WHEN m>1 THEN 'paid' ELSE 'open' END)::invoice_status,1200000,CASE WHEN m>1 THEN 1200000 ELSE 0 END FROM app.${name}_months`, [org]);
  await q(`INSERT INTO payments(id,org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,confirmed_by,confirmed_at) SELECT y,$1,p,l,c,'TWD',1200000,d+4,'bank_transfer','confirmed','manager_entry',$2,d+4 FROM app.${name}_months WHERE m>1`, [org, ADMIN]);
  await q(`INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) SELECT $1,y,i,1200000 FROM app.${name}_months WHERE m>1`, [org]);
});
/** The tables of the statements and of their access rules. */
const READ = ["properties", "property_owners", "contacts", "leases", "lease_parties", "invoices", "payments", "payment_allocations", "expenses", "ledger_transactions", "month_closes", "organizations", "org_members"];
/** The rows that each statement read for the person who opened the page: the database's own count. The contacts
 * stand apart: without statistics, the rule for a payment looks its payer up among all contacts of the company. */
const rowsRead = (session: Session, month: string, known: readonly string[] | null) => tx(session.userId, async (client) => {
  const count = async () => new Map((await client.query("SELECT relname::text t,(coalesce(seq_tup_read,0)+coalesce(idx_tup_fetch,0))::float8 n FROM pg_stat_xact_all_tables WHERE schemaname IN ('app','public')")).rows.map((r) => [String(r.t), Number(r.n)]));
  await client.query("SET LOCAL statement_timeout = '120s'"); const out = {} as Record<Kind, { rows: number; contacts: number; answer: Row }>;
  for (const kind of ["totals", "state", "first"] as const) {
    const from = await count(), [answer] = (await client.query(now[kind], kind === "first" ? [session.orgId, AT] : [session.orgId, `${month}-01`, ...(kind === "totals" ? [true] : [])])).rows as Row[], to = await count();
    const by = new Map([...to].map(([t, n]) => [t, n - (from.get(t) ?? 0)])), contacts = by.get("contacts") ?? 0; out[kind] = { rows: [...by].reduce((sum, [t, n]) => sum + (t === "contacts" || ASKED_BY_EVERY_ROW.includes(t) ? 0 : n), 0), contacts, answer };
  }
  if (known) await client.query("ROLLBACK");
  return out;
}, { orgId: session.orgId, environment: "live" }, known ? { first: (client) => knowsOnly(client, READ, known) } : undefined);

// One company of 60 is there, the database counts its tables, and then the others come: of these it knows nothing yet, large or small.
test("ten times the leases, ten times the rows, whatever the database knew about its tables when the leases came", async (t) => {
  const SIZES = [60, 600] as const, first = await company(), sessions = [await company(), await company()], most = { totals: 0, state: 0, first: 0 };
  await homes(first.orgId, 60, "zz_known"); await q(`ANALYZE ${READ.join(",")}`); for (const [i, size] of SIZES.entries()) await homes(sessions[i].orgId, size, `zz_later_${size}`);
  await monthCloseReadiness(sessions[0], "2026-03", tx, async () => true); await monthToClose(sessions[0], new Date(AT));
  for (const [about, tables] of knownStates(READ)) {
    const [small, large] = [await rowsRead(sessions[0], "2026-03", tables), await rowsRead(sessions[1], "2026-03", tables)];
    for (const kind of ["totals", "state", "first"] as const) {
      assert.ok(large[kind].rows < 10.5 * small[kind].rows + 500, `${kind}, known: ${about}: ${small[kind].rows} rows with 60 leases, ${large[kind].rows} with 600`); most[kind] = Math.max(most[kind], large[kind].rows);
    }
    for (const [i, x] of [small, large].entries()) assert.deepEqual([x.totals.answer.confirmed, x.state.answer.earlier, x.first.answer.month], [String(SIZES[i] * 1200000), "2025-06", "2025-06"], about);
  }
  t.diagnostic(`most rows with 600 leases: ${JSON.stringify(most)}`);
});

test("ten times the leases, ten times the rows: right after an import and with statistics, before the first close and after nine", async (t) => {
  const SIZES = [60, 600] as const, sessions = [await company(), await company()];
  for (const [i, size] of SIZES.entries()) await homes(sessions[i].orgId, size, `zz_homes_${size}`);
  for (const about of ["right after an import, no month closed", "with statistics, no month closed", "with statistics, nine months closed"]) {
    if (about.startsWith("with")) await q("ANALYZE");
    const known = about.startsWith("with") ? null : [];
    if (about.endsWith("nine months closed")) for (const { orgId } of sessions) await plain(() => q("INSERT INTO month_closes(org_id,period_month,closed_by) SELECT $1,(date '2025-06-01'+m*interval '1 month')::date,$2 FROM generate_series(0,8) m", [orgId, ADMIN]));
    // The app sends its statements once, so that these are the ones that are counted.
    await monthCloseReadiness(sessions[0], "2026-03", tx, async () => true); await monthToClose(sessions[0], new Date(AT));
    const [small, large] = [await rowsRead(sessions[0], "2026-03", known), await rowsRead(sessions[1], "2026-03", known)]; t.diagnostic(`${about}: ${JSON.stringify([small, large].map((x) => Object.fromEntries(Object.entries(x).map(([kind, r]) => [kind, `${r.rows} + ${r.contacts} contacts`]))))}`);
    for (const kind of ["totals", "state", "first"] as const) {
      assert.ok(large[kind].rows < 10.5 * small[kind].rows + 500, `${kind}, ${about}: ${small[kind].rows} rows with 60 leases, ${large[kind].rows} with 600`);
      // Each payment of the month is asked for twice, by its own rule and by the rule of its share.
      assert.ok(large[kind].contacts <= (kind === "totals" ? 2 * 600 * 600 : 600) + 600, `${kind}, ${about}: ${large[kind].contacts} contacts with 600 leases`);
    }
    // Spec-Change: MGT-157-AC9, the statement also answers what was taken from the deposit; here nothing was.
    for (const [i, size] of SIZES.entries()) { const open = about.startsWith("with statistics, nine"), x = [small, large][i]; assert.deepEqual(x.totals.answer, { currency: "TWD", billed: String(size * 1200000), confirmed: String(size * 1200000), deducted: "0", open: "0", issues: [] }); assert.deepEqual([x.state.answer.earlier, x.first.answer.month], open ? [null, "2026-03"] : ["2025-06", "2025-06"], about); }
  }
});

type Case = { build: (x: ReturnType<typeof books>) => void; currency?: string; timezone?: string; property?: string; at?: string;
  /** The month the page opens, and for a month that is asked for the earlier one that has to be closed first; "closed" when it is closed itself. */
  first: string | null; open: Record<string, string | null | "closed"> };
const CASES: Record<string, Case> = {
  "never closed": { build: (x) => x.paid("2026-01", "2026-02", "2026-03"), first: "2026-01", open: { "2026-01": null, "2026-03": "2026-01", "2026-05": "2026-01" } },
  "closed in order": { build: (x) => { x.paid("2026-01", "2026-02", "2026-03", "2026-04"); x.closed("2026-01", "2026-02"); }, first: "2026-03", open: { "2026-02": "closed", "2026-03": null, "2026-04": "2026-03" } },
  // One close also closes every month before it.
  "closed out of turn": { build: (x) => { x.paid("2026-01", "2026-02", "2026-03", "2026-04"); x.closed("2026-03"); }, first: "2026-04", open: { "2026-01": "closed", "2026-02": "closed", "2026-04": null, "2026-05": "2026-04" } },
  "a close in the middle taken back": { build: (x) => { x.paid("2026-01", "2026-02", "2026-03", "2026-04"); x.closed("2026-01", "2026-03"); }, first: "2026-04", open: { "2026-02": "closed", "2026-05": "2026-04" } },
  "the last close taken back": { build: (x) => { x.paid("2026-01", "2026-02", "2026-03", "2026-04"); x.closed("2026-01"); }, first: "2026-02", open: { "2026-02": null, "2026-05": "2026-02" } },
  "entered later for a closed month": { build: (x) => { x.closed("2026-03"); x.bill("2026-01-01"); x.pay("2026-02-05"); x.cost("2026-02-09"); x.post("2026-03-31"); }, first: "2026-05", open: { "2026-04": null, "2026-05": null } },
  "months with nothing in them": { build: (x) => { x.paid("2026-01", "2026-04"); x.closed("2026-01"); }, first: "2026-04", open: { "2026-02": null, "2026-03": null, "2026-04": null, "2026-05": "2026-04" } },
  "nothing at all": { build: () => {}, first: null, open: { "2026-05": null } },
  "only a closed month": { build: (x) => x.closed("2026-02"), first: "2026-05", open: { "2026-05": null } },
  "money only from this month on": { build: (x) => { x.paid("2026-06"); x.bill("2026-07-01"); }, first: null, open: { "2026-05": null, "2026-07": "2026-06" } },
  "this month closed already": { build: (x) => { x.paid("2026-04"); x.closed("2026-06"); }, first: "2026-05", open: { "2026-05": "closed" } },
  "all bills void or written off": { build: (x) => { x.bill("2026-02-01", "void"); x.bill("2026-02-01", "written_off"); x.bill("2026-03-01", "written_off"); x.bill("2026-04-01"); }, first: "2026-04", open: { "2026-03": null, "2026-05": "2026-04" } },
  "nothing but bills that are void or written off": { build: (x) => { x.bill("2026-02-01", "void"); x.bill("2026-03-01", "written_off"); }, first: null, open: { "2026-05": null } },
  "money received for a bill that was written off": { build: (x) => { x.pay("2026-02-05", [[x.bill("2026-02-01", "written_off", 900, 400), 400]]); x.bill("2026-04-01"); }, first: "2026-02", open: { "2026-05": "2026-02" } },
  "a draft and a bill without a month": { build: (x) => { x.bill(null); x.bill("2026-03-01", "draft"); }, first: "2026-03", open: { "2026-03": null, "2026-05": "2026-03" } },
  "the last and the first day of a month": { build: (x) => { x.bill("2026-03-31"); x.bill("2026-04-01"); x.pay("2026-03-31"); x.closed("2026-03"); }, first: "2026-04", open: { "2026-04": null, "2026-05": "2026-04" } },
  "payments: a deposit, a report, one refused and one reversed": { build: (x) => { x.pay("2026-01-05", [], { is_deposit: true }); x.pay("2026-01-06", [], { status: "submitted", source: "tenant_portal" }); x.pay("2026-01-07", [], { status: "rejected" }); x.pay("2026-01-08", [], { status: "reversed" }); x.pay("2026-03-05"); }, first: "2026-03", open: { "2026-05": "2026-03" } },
  "a payment that counts in a later month": { build: (x) => { x.pay("2026-01-05", [], { report_month: "2026-03-01" }); x.pay("2026-04-05"); }, first: "2026-03", open: { "2026-02": null, "2026-05": "2026-03" } },
  "a deposit that counts in a later month": { build: (x) => { x.pay("2026-01-05", [], { report_month: "2026-03-01", is_deposit: true }); x.pay("2026-04-05"); }, first: "2026-04", open: { "2026-05": "2026-04" } },
  "costs: void, rejected, a draft that counts later": { build: (x) => { x.cost("2026-01-05", "void"); x.cost("2026-01-05", "rejected"); x.cost("2026-01-05", "draft", "2026-03-01"); x.cost("2026-04-05"); }, first: "2026-03", open: { "2026-02": null, "2026-05": "2026-03" } },
  "a payout to an owner, and other postings before it": { build: (x) => { x.post("2026-01-05", "payment", "payments"); x.post("2026-02-05", "payment"); x.post("2026-03-05", "reversal"); x.post("2026-04-05"); }, first: "2026-03", open: { "2026-05": "2026-03" } },
  "two currencies": { build: (x) => { x.bill("2026-02-01", "open", 700, 0, { currency: "USD" }); x.paid("2026-03"); }, first: "2026-02", open: { "2026-05": "2026-02" } },
  // The same moment is still May in Honolulu and June in Kiritimati. The home's own time zone does not count.
  "a company where the month has not ended": { build: (x) => x.paid("2026-05"), timezone: "Pacific/Honolulu", property: "Pacific/Kiritimati", at: "2026-05-31T20:00:00.000Z", first: null, open: { "2026-05": null } },
  "a company where the month has ended": { build: (x) => x.paid("2026-05"), timezone: "Pacific/Kiritimati", property: "Pacific/Honolulu", at: "2026-05-31T20:00:00.000Z", first: "2026-05", open: { "2026-05": null } },
};
/** Two companies side by side; the other one has open months before ours, and closed ones after. */
const SIDE: Case[] = [
  { build: (x) => { x.paid("2026-03", "2026-04"); x.closed("2026-03"); }, first: "2026-04", open: { "2026-04": null, "2026-05": "2026-04" } },
  { build: (x) => { x.paid("2026-01", "2026-02", "2026-05"); }, first: "2026-01", open: { "2026-01": null, "2026-04": "2026-01" } },
  { build: (x) => { x.paid("2026-02"); x.closed("2026-05"); }, first: "2026-05", open: { "2026-04": "closed" } },
];

test("which earlier month is still open: the same answer as before in every case, on the page and when the month is closed", async (t) => {
  let closes = 0;
  for (const [name, x] of [...Object.entries(CASES), ...SIDE.map((x, n) => [`side by side ${n + 1}`, x] as const)]) {
    const session = await company(undefined, x.timezone), b = books(session.orgId, "TWD", x.property); x.build(b); await write(b.out);
    assert.equal(await sameFirst(session, x.at ?? AT, name), x.first, `${name}: the month the page opens`);
    for (const [month, want] of Object.entries(x.open)) {
      const checks = await sameMonth(session, month, false, `${name}, ${month}`);
      assert.equal(checks.closedAt ? "closed" : checks.earlier, want, `${name}, ${month}`);
      if (want !== "closed") assert.equal(closeStatus(checks).enabled, closeStatus({ ...checks, earlier: null }).enabled && want === null, `${name}, ${month}`);
    }
    const month = Object.keys(x.open).at(-1)!, out = await sameClose(session, month, `${name}: closing ${month}`); if (out.answer === "true") { closes++; assert.equal(x.open[month], null, name); assert.ok(out.months.includes(month), name); }
  }
  // The other companies of this database are all there while each one is asked.
  assert.ok(closes > 3, `${closes} cases closed their month`); t.diagnostic(`${Object.keys(CASES).length + SIDE.length} companies, ${closes} of them closed a month`);
});

test("the month's money: what is received stays with a bill that was written off, two currencies, and rows that are linked with another company", async () => {
  const session = await company(), other = await company(), x = books(session.orgId), y = books(other.orgId), day = "2026-03-01";
  x.pay("2026-03-05", [[x.bill(day, "paid"), 1200]]); x.bill(day); x.bill(day, "void", 77); x.bill(day, "written_off", 5000);
  x.pay("2026-03-06", [[x.bill(day, "partially_paid", 1200, 500), 500]]); x.pay("2026-03-06", [[x.bill(day, "written_off", 900, 400), 400]]);
  x.pay("2026-04-02", [[x.bill("2026-03-31", "paid", 300, 300, { currency: "USD" }), 300]], { currency: "USD" }); x.bill("2026-04-01", "open", 9999); x.bill("2026-02-28", "open", 8888);
  x.pay("2026-03-07", [[x.bill(day, "open", 10), 10]], { status: "reversed" });
  await write(x.out); await write(y.out);
  const TWD = { currency: "TWD", billed: "3610", confirmed: "1700", open: "1910", issues: [] }, USD = { currency: "USD", billed: "300", confirmed: "300", open: "0", issues: [] };
  assert.deepEqual((await sameMonth(session, "2026-03", false, "off")).totals, [TWD, USD]);
  assert.deepEqual((await sameMonth(session, "2026-03", true, "on")).totals, [{ ...TWD, billed: "4010", confirmed: "2100" }, USD]);
  // Each of these bills has to be looked at, and is named.
  const more = books(session.orgId), theirs = books(other.orgId), names = [
    more.bill(day, "draft", 1), more.bill(day, "paid", 1), more.bill(day, "partially_paid", 5, 2), (() => { const i = more.bill(day, "paid", 7); more.pay("2026-03-05", [[i, 7]], { currency: "USD" }); return i; })(),
    (() => { const i = more.bill(day, "paid", 8); more.pay("2026-03-05", [[i, 8]], { lease_id: more.l2 }); return i; })(), (() => { const i = more.bill(day, "paid", 9); more.pay("2026-03-05", [[i, 9]], { status: "reversed" }); return i; })()];
  // A share of ours with a payment of the other company, and a share of theirs with our bill and our payment: neither counts.
  const foreign = theirs.pay("2026-03-05"), linked = more.bill(day, "paid", 6), half = more.bill(day, "paid", 5); more.share(foreign, linked, 6); more.share(more.pay("2026-03-05"), half, 5, { org_id: other.orgId });
  await write(more.out); await write(theirs.out);
  for (const on of [false, true]) {
    const checks = await sameMonth(session, "2026-03", on, `linked, ${on}`), [twd] = checks.totals!;
    assert.deepEqual(twd.issues, [...names, linked, half].sort()); assert.equal(closeStatus(checks).passed.totals, false);
    assert.deepEqual((await sameMonth(other, "2026-03", on, "the other company")).totals, []);
  }
  await sameClose(session, "2026-03", "closing"); await sameClose(other, "2026-03", "closing the other company");
});

/** The owner of the tables sees every company's rows: only the statement itself holds the companies apart. */
const ask = async (sql: string, values: unknown[]) => { direct = true; try { return await q(sql, values); } finally { direct = false; } };
const WRONG: Record<string, [kinds: Kind[], from: string, to: string]> = {
  "a share of another company": [["totals"], "x.org_id=$1 AND x.invoice_id", "x.invoice_id"], "a payment of another company": [["totals"], "p.org_id=$1 AND p.status", "p.status"],
  "a payment that is not confirmed": [["totals"], " AND p.status='confirmed'\n  ) a", "\n  ) a"], "the payment's currency": [["totals"], "p.currency<>i.currency OR ", ""], "the payment's lease": [["totals"], " OR p.lease_id<>i.lease_id", ""],
  "all months of another company": [["state", "first"], "i.org_id=$1", "true OR i.org_id=$1"],
  "another company's closed months": [["state", "first"], "WHERE mc.org_id=$1::uuid) since", ") since"], "a closed month counts as open": [["state", "first"], " + interval '1 month')::date, '-infinity'", ")::date, '-infinity'"], "the first close, not the last": [["state", "first"], "max(mc.period_month)", "min(mc.period_month)"],
  "bills that are void": [["state", "first"], "('void','written_off')", "('written_off')"], "bills that are written off": [["state", "first"], "('void','written_off')", "('void')"], "costs that are rejected": [["state", "first"], "('void','rejected')", "('void')"],
  "a cost by the day it was paid": [["state", "first"], "coalesce(e.report_month, e.incurred_on)", "e.incurred_on"], "a payment by the day it was paid": [["state", "first"], " AND p.report_month IS NULL", ""], "no payment that counts later": [["state", "first"], "p.report_month IS NOT NULL", "false"],
  "deposits": [["state", "first"], " AND NOT p.is_deposit", ""], "any payment": [["state", "first"], "p.status='confirmed'", "true"], "any posting": [["state", "first"], " AND t.kind IN ('owner_payout','reversal')", ""],
};

test("random companies: the same money to the cent, the same open month and the same answer to whether the month can be closed", async (t) => {
  const seed = process.env.MONEY_MONTH_SEED ? Number(process.env.MONEY_MONTH_SEED) : 812_1224; let state = seed;
  const pick = (n: number) => { state = (state * 1103515245 + 12345) % 2147483648; return Math.floor(state / 65536) % n; }, one = <T>(from: readonly T[]) => from[pick(from.length)];
  const met = { bills: 0, issues: 0, currencies: 0, earlier: 0, "no earlier": 0, closed: 0, "can be closed": 0, "never closed": 0 }, told = new Map(Object.keys(WRONG).map((name) => [name, 0])), MONTHS = ["2026-01", "2026-02", "2026-03", "2026-04", "2026-05"];
  for (let round = 0; round < 72; round++) {
    const zone = () => one(["Asia/Taipei", "Pacific/Honolulu", "Pacific/Kiritimati"]), about = `round ${round}, MONEY_MONTH_SEED=${seed}`, sessions = [await company(undefined, zone()), await company(undefined, zone())], both = sessions.map((s) => books(s.orgId, "TWD", zone()));
    // Every third company has clean books, so that its months can be closed; every third has only a few rows, so that each one of them counts.
    const clean = round % 3 === 0, thin = round % 3 === 1, from = pick(4), day = (m = from + pick(5 - from)) => `${MONTHS[m]}-${one(["01", "15", "28"])}`, amounts = [1200000, 85000, 33333, 1, "9007199254740993"];
    for (const x of both) {
      if (thin) for (let n = 0; n < 3; n++) {
        const at = day(pick(5)), later = `${MONTHS[2 + pick(3)]}-01`;
        [() => x.bill(at), () => x.bill(at, "void"), () => x.bill(at, "written_off"), () => x.cost(at), () => x.cost(at, "rejected"), () => x.cost("2026-01-09", "approved", later), () => x.pay(at), () => x.pay(at, [], { is_deposit: true }),
          () => x.pay(at, [], { status: "reversed" }), () => x.pay("2026-01-05", [], { report_month: later }), () => x.post(at), () => x.post(at, "payment")][pick(12)]();
      } else for (let n = 0, list: string[] = []; n < 3 + pick(8); n++) {
        const status = clean ? one(["paid", "open", "void", "written_off"]) : one(["open", "open", "partially_paid", "paid", "paid", "draft", "void", "written_off"]), total = one(amounts), foreign = !pick(8), currency = foreign ? "USD" : "TWD", at = pick(12) ? day() : null;
        const id = x.bill(at, status, total, status === "paid" ? total : status === "partially_paid" || !clean && !pick(9) ? 1 : 0, { currency, lease_id: pick(4) ? x.l : x.l2 }), lease_id = x.out.invoices.at(-1)!.lease_id; list = [...list, id];
        if (clean ? status === "paid" : pick(4)) x.pay(day(), clean ? [[id, total]] : Array.from({ length: 1 + pick(2) }, (_, k) => [k ? one(list) : id, one([total, total, 1])] as [string, number | string]).filter(([i], k, all) => all.findIndex(([j]) => j === i) === k),
          clean ? { currency, lease_id } : { currency: pick(4) ? currency : one(["TWD", "USD"]), lease_id: pick(2) ? lease_id : one([x.l, x.l2]), status: one(["confirmed", "confirmed", "confirmed", "reversed"]), report_month: pick(4) ? null : "2026-06-01", is_deposit: !pick(6) });
      }
      if (thin) { if (!pick(3)) x.closed(one(MONTHS)); continue; }
      for (let n = pick(3); n; n--) x.pay(`${MONTHS[pick(3)]}-05`, [], { report_month: pick(2) ? null : `${MONTHS[3 + pick(2)]}-01`, is_deposit: !pick(3), status: one(["confirmed", "confirmed", "reversed"]) });
      for (let n = pick(3); n; n--) { const later = !pick(3); x.cost(later ? "2026-01-09" : day(), clean ? "posted" : one(["approved", "posted", "void", "rejected", "draft"]), later ? `${MONTHS[1 + pick(4)]}-01` : null); }
      for (let n = pick(2); n; n--) x.post(day(), one(["owner_payout", "reversal", "payment"]));
      const months = MONTHS.filter(() => !pick(4)); if (pick(3)) x.closed(...months);
    }
    // Rows that are linked with the other company.
    if (!clean && !thin) { const [x, y] = both, paid = (z: typeof x) => String(z.out.payments[0]?.id ?? randomUUID()), taken = new Set(x.out.payment_allocations.filter((a) => a.payment_id === paid(x)).map((a) => a.invoice_id)), free = x.out.invoices.find((i) => !taken.has(i.id)); x.share(paid(y), String(one(x.out.invoices).id), 1); if (free) y.share(paid(x), String(free.id), 1); }
    for (const x of both) await write(x.out);
    const [session] = sessions, at = one(["2026-06-10T04:00:00.000Z", "2026-05-31T20:00:00.000Z", "2026-04-30T09:00:00.000Z"]);
    if (!both[0].out.month_closes.length) met["never closed"]++;
    await sameFirst(session, at, about);
    for (const month of MONTHS) for (const on of [false, true]) {
      const checks = await sameMonth(session, month, on, `${about}, ${month}, ${on}`); if (checks.closedAt) { met.closed++; continue; }
      met.bills += Number(checks.totals!.length > 0); met.currencies += Number(checks.totals!.length > 1); met.issues += Number(checks.totals!.some((x) => x.issues.length > 0)); met[checks.earlier ? "earlier" : "no earlier"]++; met["can be closed"] += Number(closeStatus(checks).enabled);
    }
    await sameClose(session, one(MONTHS), `${about}, closing`);
    // Every company's rows, for the one that is asked. Spec-Change: MGT-157-AC9, the statement now also answers what was taken from the deposit.
    // No bill here has such a part: it has to be zero, and everything else is the same as before.
    const answered = async (kind: Kind, sql: string, values: unknown[]) => (await ask(sql, values)).map(({ deducted, ...row }) => { assert.equal(deducted, kind === "totals" ? "0" : undefined, about); return row; });
    for (const month of MONTHS) for (const kind of ["totals", "state", "first"] as const) for (const on of kind === "totals" ? [false, true] : [false]) {
      const values = kind === "first" ? [session.orgId, `${month}-20T04:00:00.000Z`] : [session.orgId, `${month}-01`, ...(kind === "totals" ? [on] : [])], old = await ask(MONTH_CLOSE_BEFORE[kind], values);
      assert.deepEqual(await answered(kind, now[kind], values), old, `${about}, ${kind}, ${month}, ${on}, as the owner of the tables`);
      for (const [name, [kinds, what, to]] of Object.entries(WRONG)) if (kinds.includes(kind) && told.get(name)! < 4) {
        const wrong = now[kind].replaceAll(what, to); assert.notEqual(wrong, now[kind], `${name}: nothing to change in ${kind}`);
        if (!isDeepStrictEqual(await answered(kind, wrong, values), old)) told.set(name, told.get(name)! + 1);
      }
    }
  }
  t.diagnostic(`met: ${JSON.stringify(met)}; mistakes noticed: ${JSON.stringify(Object.fromEntries(told))}`);
  for (const [name, n] of Object.entries(met)) assert.ok(n > 10, `${name}: only ${n} in all companies, ${JSON.stringify(met)}`);
  for (const [name, n] of told) assert.ok(n > 2, `"${name}" was noticed ${n} times, MONEY_MONTH_SEED=${seed}`);
});
