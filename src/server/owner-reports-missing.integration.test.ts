// Which owner reports are due and not made: read step by step, each row by its own number, the statement gives the same rows as before, and ten
// times the owners read ten times the rows. Synthetic data only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { Client } from "pg";
import { decisionSession } from "./b062-owner-payments.test.fixture";
import { tx } from "./db";
import { REPORTS_MISSING_BEFORE } from "./fixtures/owner-reports-missing-before";
import { ownerReportCheck } from "./owner-report-check";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
/** The statement as the app sends it now, and whether the earlier one is sent in its place. */
let now = "", before = false, direct = false, replaced = 0;
type Query = (this: Client, ...args: unknown[]) => unknown;
const proto = Client.prototype as unknown as { query: Query }, realQuery = proto.query;
proto.query = function (...args) {
  if (!direct && typeof args[0] === "string" && args[0].startsWith("WITH money AS MATERIALIZED") && args[0].includes('AS "ownerId"')) {
    if (before) { replaced++; args[0] = REPORTS_MISSING_BEFORE; } else now = args[0];
  }
  return realQuery.apply(this, args);
};

let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
/** One person, signed in once, with every company: two sign-ins of one person in the same millisecond would be one consent. */
let signedIn: Session;
type Row = Record<string, unknown>;
const q = <T extends object = Row>(sql: string, values: unknown[] = []) => db.query(sql, values).then((r) => r.rows as T[]);
const TABLES = ["properties", "contacts", "property_owners", "payments", "payment_allocations", "expenses", "ledger_transactions", "ledger_entries", "owner_statements", "fee_rules", "management_agreements"] as const;
const ADMIN = randomUUID(), MAY = { make: true, setFee: true };
test.before(async () => {
  clone = await cloneTestDatabase(); db = new Client({ connectionString: clone.url }); await db.connect();
  for (const { t } of await q<{ t: string }>("SELECT c.oid::regclass::text t FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='r' AND n.nspname IN ('app','public')")) await q(`ALTER TABLE ${t} SET (autovacuum_enabled=false)`);
  await q("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [ADMIN, `${ADMIN}@example.invalid`]);
  await q("INSERT INTO profiles(id,display_name) VALUES($1,'Synthetic') ON CONFLICT(id) DO NOTHING", [ADMIN]);
  signedIn = { ...await decisionSession(db, ADMIN, "staff", "admin"), locale: "zh-TW" };
});
test.after(async () => { proto.query = realQuery; try { await db?.end(); } finally { await clone?.cleanup(); } });

async function company() {
  const org = randomUUID();
  await q("INSERT INTO organizations(id,name,country_code,default_currency,timezone,feature_flags) VALUES($1,'Synthetic','TW','TWD','Asia/Taipei','{}')", [org]);
  await q("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')", [org, ADMIN]);
  return { ...signedIn, orgId: org, liveOrgId: org };
}
/** Rows only: no notices, no postings, no check that a row's partner is in the same company. */
async function plain<T>(work: () => Promise<T>) {
  try {
    for (const t of [...TABLES, "lease_parties", "app.deposit_report_entries"]) await q(`ALTER TABLE ${t} DISABLE TRIGGER ALL`);
    return await work();
  } finally { for (const t of [...TABLES, "lease_parties", "app.deposit_report_entries"]) await q(`ALTER TABLE ${t} ENABLE TRIGGER ALL`); }
}
const asStaff = <T>(session: Session, work: (client: Client) => Promise<T>) => tx(session.userId, work, { orgId: session.orgId, environment: "live" });

/** Homes, two to an owner, each with a paid bill for ten months and a move-out settlement in the first (MGT-236). */
const homes = (org: string, count: number, name: string) => plain(async () => {
  await q(`CREATE TABLE app.${name} AS SELECT n,gen_random_uuid() p,gen_random_uuid() l,gen_random_uuid() c FROM generate_series(1,${count}) n`);
  await q(`CREATE TABLE app.${name}_owners AS SELECT k,gen_random_uuid() o FROM generate_series(1,${count / 2}) k`);
  await q(`CREATE TABLE app.${name}_months AS SELECT h.*,gen_random_uuid() i,gen_random_uuid() y,(date '2025-07-01'+m*interval '1 month')::date d FROM app.${name} h,generate_series(0,9) m`);
  await q(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone) SELECT p,$1,'Synthetic '||n,'TW','TWD','Asia/Taipei' FROM app.${name}`, [org]);
  await q(`INSERT INTO contacts(id,org_id,display_name,is_tenant) SELECT c,$1,'Synthetic '||n,true FROM app.${name}`, [org]);
  await q(`INSERT INTO contacts(id,org_id,display_name,is_owner) SELECT o,$1,'Synthetic owner '||k,true FROM app.${name}_owners`, [org]);
  await q(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from) SELECT $1,h.p,w.o,'2025-01-01' FROM app.${name} h JOIN app.${name}_owners w ON w.k=(h.n+1)/2`, [org]);
  await q(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) SELECT $1,l,c,'primary' FROM app.${name}`, [org]);
  await q(`INSERT INTO payments(id,org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,confirmed_by,confirmed_at) SELECT y,$1,p,l,c,'TWD',1200000,d+4,'bank_transfer','confirmed','manager_entry',$2,d+4 FROM app.${name}_months`, [org, ADMIN]);
  await q(`INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) SELECT $1,y,i,1200000 FROM app.${name}_months`, [org]);
  await q(`INSERT INTO app.deposit_report_entries(org_id,lease_id,settlement_id,version_no,property_id,source_id,kind,amount_minor,currency,collector,owner_ids,counted_on,first_month)
    SELECT $1,h.l,gen_random_uuid(),1,h.p,gen_random_uuid(),'utility',50000,'TWD','company',ARRAY[w.o],'2025-07-05','2025-07-01' FROM app.${name} h JOIN app.${name}_owners w ON w.k=(h.n+1)/2`, [org]);
});
/** The rows read for the person who opened the page, with those of the access rules: the database's own count. The contacts stand apart: without
 * statistics, the rule for a payment looks its payer up among all contacts of the company. */
const rowsRead = (session: Session, month: string) => asStaff(session, async (client) => {
  const count = async () => new Map((await client.query("SELECT relname::text t,(coalesce(seq_tup_read,0)+coalesce(idx_tup_fetch,0))::float8 n FROM pg_stat_xact_all_tables WHERE schemaname IN ('app','public')")).rows.map((r) => [String(r.t), Number(r.n)]));
  await client.query("SET LOCAL statement_timeout = '120s'"); direct = true;
  try {
    const from = await count(), answers = (await client.query(now, [session.orgId, `${month}-01`, null])).rowCount!, to = await count(), by = new Map([...to].map(([t, n]) => [t, n - (from.get(t) ?? 0)])), contacts = by.get("contacts") ?? 0;
    return { rows: [...by.values()].reduce((a, b) => a + b, 0) - contacts, contacts, answers };
  } finally { direct = false; }
});

// First, while the database has no statistics, as right after an import.
test("ten times the owners, ten times the rows: right after an import and with statistics, for the first month and for the tenth, before and after nine months of reports", async (t) => {
  const SIZES = [60, 600] as const, sessions = [await company(), await company()];
  for (const [i, size] of SIZES.entries()) await homes(sessions[i].orgId, size, `zz_owned_${size}`);
  for (const about of ["right after an import", "nine months of reports", "with statistics"]) {
    if (about === "with statistics") await q("ANALYZE");
    if (about.startsWith("nine")) for (const [i, size] of SIZES.entries()) await plain(() => q(`INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status) SELECT $1,o,'TWD',d,(d+interval '1 month')::date-1,'issued' FROM app.zz_owned_${size}_owners,(SELECT (date '2025-07-01'+m*interval '1 month')::date d FROM generate_series(0,8) m) x`, [sessions[i].orgId]));
    for (const [month, months] of [["2025-07", 1], ["2026-04", 10]] as const) {
      await asStaff(sessions[0], (client) => ownerReportCheck(client, sessions[0].orgId, month, MAY));
      const [small, large] = [await rowsRead(sessions[0], month), await rowsRead(sessions[1], month)], what = `${about}, ${month}`; t.diagnostic(`${what}: ${JSON.stringify([small, large])}`);
      assert.deepEqual([small.answers, large.answers], SIZES.map((size) => size / 2 * (about === "right after an import" ? months : months > 1 ? 1 : 0)), what);
      assert.ok(large.rows < 10.5 * small.rows + 500, `${what}: ${small.rows} rows with 60 leases, ${large.rows} with 600`);
    }
  }
});

/** The owner of the tables sees every company's rows: only the statement itself holds the companies apart. */
const ask = async (sql: string, values: unknown[]) => { direct = true; try { return sorted(await q(sql, values)); } finally { direct = false; } };
/** Two currencies of one owner and month have no order of their own; everything before that has. */
const sorted = (rows: Row[]) => {
  const place = (r: Row) => [r.month, r.owner, r.ownerId].join("\u0001"); assert.deepEqual(rows.map(place), rows.map(place).sort(), "in the order of the months");
  return rows.toSorted((a, b) => { const [x, y] = [a, b].map((r) => `${place(r)}\u0001${r.currency}`); return x < y ? -1 : x > y ? 1 : 0; });
};
const WRONG: Record<string, [from: string, to: string]> = {
  "a share of another company": ["a.org_id=p.org_id AND ", ""], "an owner of another company's row": ["po ON po.org_id=$1\n     WHERE CASE", "po ON true\n     WHERE CASE"],
  "a contact of another company": ["c ON c.org_id=$1 AND", "c ON"], "a contact that is no owner": ["AND c.is_owner ", ""], "an owner in the archive": [" AND c.archived_at IS NULL", ""],
  "a report of another company": ["OFFSET 0) s\n       WHERE s.org_id=$1)", "OFFSET 0) s)"], "a report in another currency": [" AND x.currency=d.currency", ""], "a report of another month": ["x.period_start=d.period", "true"],
  "a report that is void": ["x.status IN ('draft','issued')", "true"], "a draft counts as not made": ["x.status IN ('draft','issued')", "x.status='issued'"], "currencies by another company's row": ["p ON p.org_id=po.org_id\n           WHERE po.org_id=$1", "p ON p.org_id=po.org_id\n           WHERE true"],
  "currencies by another company's home": ["p ON p.org_id=po.org_id\n           WHERE", "p ON true\n           WHERE"], "one currency is mixed": [") > 1 AS mixed", ") > 0 AS mixed"],
  "a deposit": [" AND NOT p.is_deposit", ""], "a payment that is not confirmed": [" AND p.status='confirmed'", ""], "the owner of the month, not of the day": ["CASE WHEN m.day IS NULL", "CASE WHEN true"],
};

test("random companies: the same reports are missing, for everybody and for one owner, as staff and for the owner of the tables", async (t) => {
  const seed = process.env.REPORTS_MISSING_SEED ? Number(process.env.REPORTS_MISSING_SEED) : 1_224_182; let state = seed;
  const pick = (n: number) => { state = (state * 1103515245 + 12345) % 2147483648; return Math.floor(state / 65536) % n; }, one = <T>(from: readonly T[]) => from[pick(from.length)];
  const MONTHS = ["2026-01", "2026-02", "2026-03", "2026-04", "2026-05"], met = { missing: 0, earlier: 0, mixed: 0, "without a fee": 0, "after a report": 0, "nothing missing": 0 }, told = new Map(Object.keys(WRONG).map((name) => [name, 0]));
  for (let round = 0; round < 60; round++) {
    const about = `round ${round}, REPORTS_MISSING_SEED=${seed}`, sessions = [await company(), await company()], out = Object.fromEntries(TABLES.map((name) => [name, []])) as unknown as Record<(typeof TABLES)[number], Row[]>;
    const day = (m = pick(5)) => `${MONTHS[m]}-${one(["01", "15", "28"])}`, AT = "2026-01-01", home = () => ({ id: randomUUID(), currency: pick(4) ? "TWD" : "USD" });
    const both = sessions.map(({ orgId }) => ({ org_id: orgId, homes: [home(), home(), home()].slice(0, 1 + pick(3)), owners: [randomUUID(), randomUUID(), randomUUID()] }));
    for (const [k, x] of both.entries()) {
      const { org_id } = x, theirs = both[1 - k], linked = <T>(own: T, other: T) => round % 2 && !pick(5) ? other : own, few = round % 3 === 0;
      for (const [n, h] of x.homes.entries()) out.properties.push({ id: h.id, org_id, name: `Synthetic ${n}`, country_code: "TW", currency: h.currency, timezone: "Asia/Taipei" });
      for (const id of x.owners) out.contacts.push({ id, org_id, display_name: one(["Synthetic", "Synthetic A"]), is_owner: !!pick(6), archived_at: pick(6) ? null : AT });
      for (const h of x.homes) for (const owner of x.owners) if (pick(2)) {
        const m = pick(4), property_id = linked(h.id, theirs.homes[0].id), owner_contact_id = linked(owner, theirs.owners[0]);
        if (!out.property_owners.some((r) => r.property_id === property_id && r.owner_contact_id === owner_contact_id)) out.property_owners.push({ id: randomUUID(), org_id, property_id, owner_contact_id, ownership_bp: 10000, is_primary: true, can_view_tenant_phone: false, effective_from: pick(2) ? "2025-01-01" : day(m), effective_to: pick(3) ? null : `${MONTHS[4]}-${one(["01", "20"])}`, created_at: AT });
      }
      for (let n = few ? 1 : 1 + pick(6); n; n--) {
        const id = randomUUID(), h = one(x.homes), status = one(["confirmed", "confirmed", "confirmed", "reversed"]), m = pick(4);
        out.payments.push({ id, org_id, property_id: h.id, lease_id: randomUUID(), currency: h.currency, amount_minor: 1200, paid_on: day(m), report_month: pick(3) ? null : `${MONTHS[m + pick(5 - m)]}-01`, method: "bank_transfer", source: "manager_entry", is_deposit: !pick(5), status, confirmed_by: ADMIN, confirmed_at: AT, submitted_at: AT, created_at: AT, updated_at: AT });
        if (pick(5)) out.payment_allocations.push({ id: randomUUID(), org_id: linked(org_id, theirs.org_id), payment_id: id, invoice_id: randomUUID(), amount_minor: 1200, created_at: AT });
      }
      for (let n = few ? 0 : pick(3); n; n--) { const h = one(x.homes), m = pick(4); out.expenses.push({ id: randomUUID(), org_id, property_id: h.id, category: "repair", currency: h.currency, amount_minor: 100, incurred_on: day(m), report_month: pick(3) ? null : `${MONTHS[m + 1 + pick(4 - m)]}-01`, paid_by: "manager_firm", bill_to: one(["owner", "owner", "tenant"]), status: one(["approved", "posted", "void"]), reimbursement_status: "not_applicable", created_at: AT, updated_at: AT }); }
      for (let n = few ? 0 : pick(3); n; n--) {
        const id = randomUUID(), currency = one(["TWD", "TWD", "USD"]); out.ledger_transactions.push({ id, org_id, property_id: null, kind: "owner_payout", currency, effective_date: day(), source_table: "b014_owner_transfer_v1", created_at: AT });
        out.ledger_entries.push({ org_id, transaction_id: id, account: "owner_payable", amount_minor: 500, currency, contact_id: one(x.owners), created_at: AT });
      }
      // Reports of every state, at most one that counts for an owner, a currency and a month.
      for (const owner of x.owners) for (const [m, month] of MONTHS.entries()) for (const currency of ["TWD", "USD"]) if (!pick(few ? 5 : 3))
        out.owner_statements.push({ id: randomUUID(), org_id: linked(org_id, theirs.org_id), owner_contact_id: owner, currency, period_start: `${month}-01`, period_end: `${month}-${["31", "28", "31", "30", "31"][m]}`, status: one(["draft", "issued", "issued", "void"]), opening_balance_minor: 0, rent_received_minor: 0, other_income_minor: 0, management_fee_minor: 0, expenses_minor: 0, payouts_minor: 0, closing_balance_minor: 0, locale: "zh-TW", einvoice_status: "not_applicable", created_at: AT });
      const rule = randomUUID(); out.fee_rules.push({ id: rule, org_id, name: "Synthetic", purpose: "management_fee", kind: "percent", basis: "flat", currency: "TWD", percent_bp: 1000, rounding: "half_up", created_at: AT });
      for (const owner of x.owners) if (pick(2)) out.management_agreements.push({ id: randomUUID(), org_id, owner_contact_id: owner, property_id: pick(3) ? null : one(x.homes).id, fee_rule_id: rule, effective_from: pick(2) ? "2025-01-01" : day(), effective_to: null, created_at: AT });
    }
    await plain(async () => {
      for (const name of TABLES) if (out[name].length) { const columns = Object.keys(out[name][0]).join(","); await q(`INSERT INTO ${name}(${columns}) SELECT ${columns} FROM jsonb_populate_recordset(NULL::${name},$1::jsonb)`, [JSON.stringify(out[name])]); }
    });
    const [session] = sessions, [ours] = both;
    for (const month of ["2026-02", "2026-04", "2026-05"]) {
      const what = `${about}, ${month}`, read = () => asStaff(session, (client) => ownerReportCheck(client, session.orgId, month, MAY)), page = await read(), times = replaced; before = true;
      const old = await read().finally(() => { before = false; }); assert.equal(replaced, times + 1, `${what}: the earlier statement was sent`);
      const lines = (x: typeof page) => x.problems.map((line) => JSON.stringify(line)).sort(); assert.equal(page.missing, old.missing, what); assert.deepEqual(lines(page), lines(old), what);
      for (const owner of [null, one(ours.owners)]) {
        const values = [session.orgId, `${month}-01`, owner], rows = await ask(REPORTS_MISSING_BEFORE, values);
        assert.deepEqual(await ask(now, values), rows, `${what}, ${owner ? "one owner" : "everybody"}, as the owner of the tables`);
        const [seen, seenOld] = await asStaff(session, async (client) => { direct = true; try { return [sorted((await client.query(now, values)).rows), sorted((await client.query(REPORTS_MISSING_BEFORE, values)).rows)]; } finally { direct = false; } });
        assert.deepEqual(seen, seenOld, `${what}, ${owner ? "one owner" : "everybody"}, as staff`);
        if (owner) continue;
        met.missing += rows.length; if (!rows.length) met["nothing missing"]++;
        for (const row of rows) { met.earlier += Number(row.month !== month); met.mixed += Number(row.mixed); met["without a fee"] += Number(!row.fee); met["after a report"] += Number(row.previous !== null); }
        for (const [name, [from, to]] of Object.entries(WRONG)) if (told.get(name)! < 4) {
          const wrong = now.replaceAll(from, to); assert.notEqual(wrong, now, `${name}: nothing to change`);
          if (!isDeepStrictEqual(await ask(wrong, values), rows)) told.set(name, told.get(name)! + 1);
        }
      }
    }
  }
  t.diagnostic(`met: ${JSON.stringify(met)}; mistakes noticed: ${JSON.stringify(Object.fromEntries(told))}`);
  for (const [name, n] of Object.entries(met)) assert.ok(n > 10, `${name}: only ${n} in all companies, ${JSON.stringify(met)}`);
  for (const [name, n] of told) assert.ok(n > 2, `"${name}" was noticed ${n} times, REPORTS_MISSING_SEED=${seed}`);
});
