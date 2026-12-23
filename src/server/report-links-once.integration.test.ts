// Issuing an owner report marks the bills it holds. Which report a bill stands on is chosen as before, for every bill of the owner's homes;
// the tables are read once each, however old their statistics are.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { Client } from "pg";
import { tx } from "./db";
import { generateStatement } from "./domain";
import { ORG_ID, USERS } from "./ids";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client, accountant: Session, chosen: string;
const q = <T extends object>(sql: string, values: unknown[] = []) => db.query(sql, values).then((r) => r.rows as T[]);
const add = async (sql: string, values: unknown[]) => (await q<{ id: string }>(`${sql} RETURNING id::text`, values))[0].id;
const TABLES = ["properties", "units", "contacts", "leases", "property_owners", "invoices", "payments", "payment_allocations", "owner_statements"];

test.before(async () => {
  chosen = (await import("./domain") as unknown as { STATEMENT_OF_BILL_SQL: string }).STATEMENT_OF_BILL_SQL;
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  for (const { t } of await q<{ t: string }>("SELECT c.oid::regclass::text t FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='r' AND n.nspname IN ('app','public')")) await q(`ALTER TABLE ${t} SET (autovacuum_enabled=false)`);
  await q(`ALTER DATABASE "${new URL(clone.url).pathname.slice(1)}" SET track_functions='all'`);
  const sessionId = randomUUID();
  await q("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')", [sessionId, USERS.accountant, randomUUID()]);
  accountant = { userId: USERS.accountant, sessionId, email: "", name: "accountant", kind: "staff", role: "accountant", orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
});
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

/** The choice as it was written until now, word for word. */
const BEFORE = `SELECT DISTINCT ON (inv.id) inv.id AS invoice_id, s.id AS statement_id
   FROM invoices inv
   JOIN payment_allocations a ON a.invoice_id = inv.id
   JOIN payments pay ON pay.id = a.payment_id AND pay.status = 'confirmed'
   JOIN leases l ON l.id = inv.lease_id
   JOIN property_owners po ON po.property_id = l.property_id
   JOIN owner_statements s ON s.owner_contact_id = po.owner_contact_id
    AND s.org_id = inv.org_id
    AND s.status = 'issued'
    AND coalesce(pay.report_month, pay.paid_on) >= s.period_start
    AND coalesce(pay.report_month, pay.paid_on) <= s.period_end
  WHERE inv.org_id = $1
    AND inv.property_id = ANY($2::uuid[])
  ORDER BY inv.id, s.period_end DESC, s.id DESC`;
const asStaff = <T>(work: (client: Client) => Promise<T>) => tx(accountant.userId, work, { orgId: ORG_ID, environment: "live" });
/** What issuing would write: every bill of the company with its report afterwards. Nothing is kept. */
async function links(sql: string, properties: string[]) {
  let after: { id: string; report: string | null }[] = [], picked: unknown[] = [], read = false;
  await asStaff(async (client) => {
    picked = (await client.query(sql, [ORG_ID, properties])).rows;
    await client.query(`UPDATE invoices i SET owner_statement_id = picked.statement_id FROM (${sql}) picked WHERE i.id = picked.invoice_id AND i.owner_statement_id IS DISTINCT FROM picked.statement_id`, [ORG_ID, properties]);
    after = (await client.query("SELECT id::text, owner_statement_id::text AS report FROM invoices WHERE org_id=$1 ORDER BY id", [ORG_ID])).rows;
    read = true;
    throw new Error("take it back");
  }).catch((error: Error) => { if (!read) throw error; });
  return { picked, after };
}
/** Rows only: no notices, no money postings, no checks of the app. */
async function plain<T>(work: () => Promise<T>) {
  for (const t of TABLES) await q(`ALTER TABLE ${t} DISABLE TRIGGER USER`);
  try { return await work(); } finally { for (const t of TABLES) await q(`ALTER TABLE ${t} ENABLE TRIGGER USER`); }
}
const first = (n: number) => new Date(Date.UTC(2026, n, 1)).toISOString().slice(0, 10), last = (n: number) => new Date(Date.UTC(2026, n + 1, 0)).toISOString().slice(0, 10);
const contact = (kind: "is_owner" | "is_tenant") => add(`INSERT INTO contacts(org_id,display_name,${kind}) VALUES($1,'Synthetic',true)`, [ORG_ID]);
async function home(status = "active") {
  const property = await add("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei')", [ORG_ID, `Synthetic ${randomUUID()}`]);
  const unit = await add("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'A')", [ORG_ID, property]);
  const lease = await add("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,$4,'imported','2025-01-01',$5,'TWD',0)", [ORG_ID, property, unit, status, status === "active" ? null : "2026-02-10"]);
  return { property, lease };
}
type Home = Awaited<ReturnType<typeof home>>;
const owns = (h: Home, owner: string, from = "2020-01-01", to: string | null = null) => add("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,effective_to) VALUES($1,$2,$3,$4,$5)", [ORG_ID, h.property, owner, from, to]);
const bill = (h: Home, n: number, report: string | null = null, as: { status?: string; total?: number; currency?: string; property?: string } = {}) => add(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,status,void_reason,total_minor,period_start,period_end,owner_statement_id)
  VALUES($1,$2,$3,$4,$8,$5::date,$9::invoice_status,CASE WHEN $9='void' THEN 'Synthetic' END,$10,$5::date,$6::date,$7)`, [ORG_ID, as.property ?? h.property, h.lease, randomUUID(), first(n), last(n), report, as.currency ?? "TWD", as.status ?? "open", as.total ?? 0]);
const payment = (h: Home, day: string, status = "confirmed", month: string | null = null) => add(`INSERT INTO payments(org_id,property_id,lease_id,currency,amount_minor,paid_on,method,status,source,confirmed_by,confirmed_at,report_month,rejected_reason)
  VALUES($1,$2,$3,'TWD',1000,$4,'bank_transfer',$5::payment_status,'manager_entry',$6,now(),$7,CASE WHEN $5='rejected' THEN 'Synthetic' END)`, [ORG_ID, h.property, h.lease, day, status, USERS.admin, month]);
const part = (paid: string, of: string) => q("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES($1,$2,$3,100) ON CONFLICT DO NOTHING", [ORG_ID, paid, of]);
const report = (owner: string, n: number, status = "issued", currency = "TWD", from = first(n), to = last(n)) => add("INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,issued_at) VALUES($1,$2,$6,$3,$4,$5::statement_status,now())", [ORG_ID, owner, from, to, status, currency]);
const reportOf = (sql: string, h: Home, invoice: string) => links(sql, [h.property]).then(({ after }) => after.find((x) => x.id === invoice)!.report);

test("each case by itself, old and new", async () => {
  const says: Record<string, [string | null, string | null, string | null]> = {};
  const both = async (name: string, h: Home, invoice: string, expected: string | null) => { says[name] = [await reportOf(BEFORE, h, invoice), await reportOf(chosen, h, invoice), expected]; };
  await plain(async () => {
    const h = await home(), owner = await contact("is_owner"); await owns(h, owner);
    const jan = await report(owner, 0), feb = await report(owner, 1);
    const one = await bill(h, 0); await part(await payment(h, first(0)), one);
    const end = await bill(h, 0); await part(await payment(h, last(0)), end);
    const two = await bill(h, 0); await part(await payment(h, "2026-01-20"), two); await part(await payment(h, "2026-02-03"), two);
    const moved = await bill(h, 0, jan); await part(await payment(h, "2026-01-20", "confirmed", first(1)), moved);
    const back = await bill(h, 0, jan); await part(await payment(h, "2026-01-20", "reversed"), back);
    const kept = await bill(h, 0, jan); await part(await payment(h, "2026-01-21"), kept);
    const older = await bill(h, 0, feb); await part(await payment(h, "2026-01-09"), older);
    const never = await bill(h, 0); await part(await payment(h, "2026-04-09"), never);
    await both("paid on the first day", h, one, jan);
    await both("paid on the last day", h, end, jan);
    await both("paid in two months: the later report", h, two, feb);
    await both("the payment was moved to another month", h, moved, feb);
    await both("the payment was reversed: the bill keeps its mark", h, back, jan);
    await both("an older bill with another mark is put right on the way", h, older, jan);
    await both("no report for that month", h, never, null);
    await q("UPDATE owner_statements SET status='void' WHERE id=$1", [jan]);
    await both("the report was withdrawn: the bill keeps its mark", h, kept, jan);
    const again = await report(owner, 0);
    await both("withdrawn and issued again", h, one, again);
    const second = await contact("is_owner"), theirs = await home(); await owns(theirs, owner); await owns(theirs, second);
    const shared = await bill(theirs, 1); await part(await payment(theirs, "2026-02-10"), shared);
    const other = await report(second, 1);
    await both("two owners of one home", theirs, shared, [feb, other].sort().at(-1)!);
    const sold = await home(), before = await contact("is_owner"), after = await contact("is_owner");
    await owns(sold, before, "2020-01-01", "2026-02-15"); await owns(sold, after, "2026-02-15");
    const late = await bill(sold, 1); await part(await payment(sold, "2026-02-20"), late);
    await both("the owner changed: only the former one has a report", sold, late, await report(before, 1));
  });
  for (const [name, [was, is, expected]] of Object.entries(says)) assert.deepEqual([was, is], [expected, expected], name);
});

test("with old statistics, issuing a report asks for the permission of each row once, not for each pair of a payment and a report", async (t) => {
  await q("UPDATE organizations SET feature_flags=feature_flags||'{\"billing_previews\":false}' WHERE id=$1", [ORG_ID]);
  await q("ANALYZE");
  const owners: string[] = [];
  await plain(async () => {
    for (let i = 0; i < 5; i++) {
      const owner = await contact("is_owner"); owners.push(owner);
      for (let k = 0; k < 10; k++) { const h = await home(); await owns(h, owner); for (let n = 0; n < 8; n++) await part(await payment(h, `2026-0${n + 1}-05`), await bill(h, n)); }
      for (let n = 0; n < 7; n++) await report(owner, n);
    }
  });
  const calls = async () => Number((await q<{ n: string }>("SELECT coalesce(sum(calls),0) AS n FROM pg_stat_user_functions WHERE schemaname='app' AND funcname='is_member'"))[0].n);
  const before = await calls();
  const { statementId } = await generateStatement(accountant, { ownerContactId: owners[3], month: "2026-08" });
  await new Promise((resolve) => setTimeout(resolve, 800)); // A closed connection hands in its counts.
  const asked = (await calls()) - before;
  t.diagnostic(`one report asked for the permission of a row ${asked} times`);
  assert.equal((await q("SELECT 1 FROM invoices WHERE owner_statement_id=$1", [statementId])).length, 10);
  assert.ok(asked < 15_000, `the permission of a row was asked ${asked} times for one report`);
});

test("even a plan that joins row by row and uses no index reads each table once", async (t) => {
  // The company of the case before: 5 owners with 10 homes each, 8 bills for each home, and 7 reports for each owner.
  const homes = (await q<{ id: string }>("SELECT property_id::text AS id FROM property_owners po WHERE EXISTS (SELECT 1 FROM owner_statements s WHERE s.owner_contact_id=po.owner_contact_id AND s.period_start='2026-08-01')")).map((row) => row.id);
  assert.equal(homes.length, 10);
  const rows = Number((await q<{ n: string }>("SELECT (SELECT count(*) FROM invoices)+(SELECT count(*) FROM payment_allocations)+(SELECT count(*) FROM payments)+(SELECT count(*) FROM leases)+(SELECT count(*) FROM property_owners)+(SELECT count(*) FROM owner_statements) AS n"))[0].n);
  const asked = (sql: string) => asStaff(async (client) => {
    for (const way of ["hashjoin", "mergejoin", "material", "memoize", "indexscan", "bitmapscan"]) await client.query(`SET LOCAL enable_${way}=off`);
    // Before and after in one transaction: the counter also holds what the connection asked earlier and has not handed in yet.
    const calls = async () => Number((await client.query("SELECT coalesce(sum(calls),0) AS n FROM pg_stat_xact_user_functions WHERE schemaname='app' AND funcname='is_member'")).rows[0].n);
    const before = await calls(), { rowCount } = await client.query(sql, [ORG_ID, homes]);
    assert.equal(rowCount, 80);
    return (await calls()) - before;
  });
  const [was, is] = [await asked(BEFORE), await asked(chosen)];
  t.diagnostic(`${rows} rows; the statement before asked ${was} times, this one ${is}`);
  assert.ok(is <= rows * 2, `${is} questions for ${rows} rows`);
  assert.ok(was > is * 3, `the statement before asked ${was} times, this one ${is}`);
});

/** Choices that leave something out or order it differently. The random companies have to hold what tells each of them from the old statement. */
const instead = (part: string, by: string) => { assert.equal(BEFORE.split(part).length, 2, part); return BEFORE.replace(part, by); };
const WRONG = {
  "only active leases": instead("ON l.id = inv.lease_id", "ON l.id = inv.lease_id AND l.status = 'active'"),
  "no voided bills": instead("WHERE inv.org_id = $1", "WHERE inv.org_id = $1 AND inv.status <> 'void'"),
  "no credit bills": instead("WHERE inv.org_id = $1", "WHERE inv.org_id = $1 AND inv.total_minor >= 0"),
  "only open bills": instead("WHERE inv.org_id = $1", "WHERE inv.org_id = $1 AND inv.status = 'open'"),
  "only reports in TWD": instead("AND s.status = 'issued'", "AND s.status = 'issued' AND s.currency = 'TWD'"),
  "the report that starts last": instead("s.period_end DESC", "s.period_start DESC"),
  // The app writes no such bill. The database allows it, and the old statement goes by the home of the lease.
  "only bills with the home of their lease": instead("ON po.property_id = l.property_id", "ON po.property_id = l.property_id AND l.property_id = inv.property_id"),
};

test("random companies: every bill stands on the same report as with the old statement", async (t) => {
  const told = new Map(Object.keys(WRONG).map((name) => [name, 0]));
  const seed = process.env.REPORT_LINKS_SEED ? Number(process.env.REPORT_LINKS_SEED) : 228_1223; let state = seed;
  const pick = (n: number) => { state = (state * 1103515245 + 12345) % 2147483648; return Math.floor(state / 65536) % n; }, one = <T>(from: readonly T[]) => from[pick(from.length)];
  for (let round = 0; round < 25; round++) {
    const homes: Home[] = [];
    await plain(async () => {
      const owners = [await contact("is_owner"), await contact("is_owner"), await contact("is_owner")], reports: string[] = [];
      for (const owner of owners) for (let n = 0; n < 5; n++) for (const status of one([["issued"], ["void"], ["void", "issued"], ["draft"], ["issued"], []])) reports.push(await report(owner, n, status));
      for (const owner of owners) for (let n = 0; n < 5; n++) {
        if (pick(3) === 0) reports.push(await report(owner, n, one(["issued", "void"]), "USD"));
        if (pick(5) === 0) reports.push(await report(owner, n, "issued", "TWD", `${first(n).slice(0, 8)}07`, last(n + pick(3)))); // Over other reports.
      }
      for (let i = 0; i < 3; i++) {
        const h = await home(one(["active", "active", "ended", "terminated", "cancelled"])); homes.push(h);
        const kind = pick(4);
        if (kind === 0) { await owns(h, owners[0]); await owns(h, owners[1]); }
        else if (kind === 1) { const day = one([first(2), last(2), "2026-03-15"]); await owns(h, owners[0], "2020-01-01", day); await owns(h, owners[2], day); }
        else await owns(h, one(owners));
        const bills: string[] = [];
        for (let n = 0; n < 5; n++) bills.push(await bill(h, n, pick(2) && reports.length ? one(reports) : null, {
          status: one(["open", "open", "draft", "partially_paid", "paid", "void", "written_off"]), total: one([1000, 1000, 0, -1000]), currency: one(["TWD", "TWD", "USD"]), property: pick(6) === 0 ? one(homes).property : undefined }));
        for (let k = 0; k < 9; k++) {
          // Only a confirmed or reversed payment can stand in another month, and never in an earlier one.
          const n = pick(5), status = one(["confirmed", "confirmed", "confirmed", "reversed", "submitted", "rejected"]), moved = pick(4) === 0 && /confirmed|reversed/.test(status);
          const paid = await payment(h, one([first(n), last(n), `2026-0${n + 1}-1${pick(9)}`]), status, moved ? first(n + pick(5 - n)) : null);
          for (let of = 0; of <= pick(3); of++) await part(paid, one(bills));
        }
      }
    });
    // For the old statement: with older statistics it takes seconds each time, which is what the cases above count.
    await q("ANALYZE invoices, payments, payment_allocations, leases, property_owners, owner_statements");
    const some = homes.filter(() => pick(3) > 0).map((h) => h.property);
    for (const properties of [some, homes.map((h) => h.property)]) {
      const [was, is] = [await links(BEFORE, properties), await links(chosen, properties)];
      assert.deepEqual(is, was, `round ${round}, REPORT_LINKS_SEED=${seed}`);
      for (const [name, sql] of Object.entries(WRONG)) if (!isDeepStrictEqual(await links(sql, properties), was)) told.set(name, told.get(name)! + 1);
    }
  }
  t.diagnostic(`wrong choices noticed, of 50 comparisons: ${JSON.stringify(Object.fromEntries(told))}`);
  for (const [name, times] of told) assert.ok(times > 5, `"${name}" was noticed ${times} times, REPORT_LINKS_SEED=${seed}`);
});
