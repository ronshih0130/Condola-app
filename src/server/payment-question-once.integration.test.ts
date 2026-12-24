// Before money is recorded or a tenant's report is confirmed, the company is asked whether that payment is already recorded (MGT-226). What it
// finds, in which order and with which months is as before; each step searches its table by the ids that the step before found.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { Client } from "pg";
import { decisionSession, setOwnerPaymentFlags } from "./b062-owner-payments.test.fixture";
import { brandPayConfirm } from "./b057-pay-confirm";
import { tx } from "./db";
import { confirmPayment, recordPayment, reversePayment } from "./domain";
import { FlowError } from "./errors";
import { ORG2_ID, ORG_ID, USERS } from "./ids";
import { recordedPaymentsOn, type NewEntry } from "./one-transfer";
import { ALLOCATION_BILLS_SQL, type AllocationInvoice } from "./payment-allocation";
import { recordingQuestion } from "./recording-question";
import { recordSamePayment } from "./same-payment";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
/** The question as it was written until now, word for word. If the rule itself changes later (MGT-226), this copy has to change with it:
 * then it is the rule in the plain form, and the comparison still shows that the fast form says the same. */
const BEFORE = `WITH entry AS (
       SELECT r.lease_id, r.currency::text, r.amount_minor, r.paid_on, r.payer_contact_id, (WITH RECURSIVE v AS (SELECT r.replaces_payment_id AS prior, r.submitted_at AS sent
  UNION SELECT o.replaces_payment_id, o.submitted_at FROM payments o JOIN v ON o.org_id=$1::uuid AND o.id=v.prior) SELECT min(sent) FROM v) AS sent, true AS report
         FROM payments r WHERE r.org_id=$1::uuid AND r.id=$2::uuid
       UNION ALL SELECT $6::uuid, $7::text, $8::bigint, $9::date, NULL, NULL, false WHERE $6::uuid IS NOT NULL
     ), pays AS (
       SELECT i.created_at, (i.due_date, coalesce(i.period_start,'infinity'), i.created_at, i.id) AS place, date_trunc('month', coalesce(i.period_start,i.due_date)::timestamp) AS month FROM invoices i WHERE i.org_id=$1::uuid AND i.id=ANY($3::uuid[])
     ), paid AS (
       SELECT a.payment_id, i.period_start, (i.due_date, coalesce(i.period_start,'infinity'), i.created_at, i.id) AS place, date_trunc('month', coalesce(i.period_start,i.due_date)::timestamp) AS month
         FROM entry e JOIN payments h ON h.org_id=$1::uuid AND h.lease_id=e.lease_id AND h.status='confirmed'
         JOIN payment_allocations a ON a.org_id=$1::uuid AND a.payment_id=h.id JOIN invoices i ON i.org_id=a.org_id AND i.id=a.invoice_id
     )
     SELECT x.id, x."amountMinor", x.currency, x."paidOn", x.months, x.report, NOT (x.report AND x.confirming) AND (x.further OR x.issued) AS wider FROM (
       SELECT h.id::text, h.amount_minor::text AS "amountMinor", h.currency::text, h.paid_on::text AS "paidOn", h.confirmed_at, h.source='tenant_portal' AS report,
              e.report AS confirming, e.sent, h.amount_minor=e.amount_minor AS same, h.payer_contact_id IS NOT DISTINCT FROM e.payer_contact_id AS tenant, abs(h.paid_on-e.paid_on) AS days,
              ARRAY(SELECT DISTINCT to_char(period_start,'YYYY-MM') FROM paid WHERE payment_id=h.id AND period_start IS NOT NULL ORDER BY 1) AS months,
              e.paid_on=(SELECT (clock_timestamp() AT TIME ZONE timezone)::date FROM organizations WHERE id=$1::uuid) AS today,
              h.paid_on=(SELECT (CASE WHEN h.source='tenant_portal' THEN (WITH RECURSIVE v AS (SELECT h.replaces_payment_id AS prior, h.submitted_at AS sent
  UNION SELECT o.replaces_payment_id, o.submitted_at FROM payments o JOIN v ON o.org_id=$1::uuid AND o.id=v.prior) SELECT min(sent) FROM v) ELSE h.confirmed_at END AT TIME ZONE timezone)::date FROM organizations WHERE id=$1::uuid) AS entered_that_day,
              EXISTS (SELECT 1 FROM pays WHERE created_at>e.sent) AS issued, $5::boolean AS uneven,
              $4::boolean OR EXISTS (SELECT 1 FROM pays WHERE NOT EXISTS (SELECT 1 FROM paid WHERE payment_id=h.id AND paid.place>=pays.place)) AS further,
              EXISTS (SELECT 1 FROM pays WHERE NOT EXISTS (SELECT 1 FROM paid WHERE payment_id=h.id AND paid.month>=pays.month)) AS later_month
         FROM entry e JOIN payments h ON h.org_id=$1::uuid AND h.lease_id=e.lease_id AND h.currency::text=e.currency AND h.status='confirmed' AND h.id IS DISTINCT FROM $2::uuid) x
      WHERE CASE WHEN x.confirming AND x.report THEN x.same AND x.tenant AND x.days<=7
                 ELSE (x.days<=7 OR x.confirmed_at>=coalesce(x.sent,now())-interval '7 days' AND (x.confirming OR (x.today OR x.entered_that_day AND x.days<=21)))
                   AND CASE WHEN NOT x.same THEN (x.issued OR x.further AND (x.uneven OR x.later_month)) ELSE x.confirming OR x.report OR (x.days=0 OR x.further) END END
      ORDER BY x.days, x.confirmed_at DESC, x.id`;

type Asked = { values: unknown[]; was: unknown[]; is: unknown[] };
/** Every question that anything here asks, page or save: right after it, the statement from before on the same connection, with the same values. */
let asked: Asked[] | null = null;
type Query = (this: Client, ...args: unknown[]) => unknown;
const proto = Client.prototype as unknown as { query: Query }, plainQuery = proto.query;
const isQuestion = (sql: unknown) => typeof sql === "string" && sql.startsWith("WITH entry AS (") && sql.includes('AS "amountMinor"');
proto.query = function (...args) {
  const out = plainQuery.apply(this, args), into = asked;
  if (!into || !isQuestion(args[0])) return out;
  return (async () => {
    const now = await (out as Promise<{ rows: unknown[] }>), was = await (plainQuery.call(this, BEFORE, args[1]) as Promise<{ rows: unknown[] }>);
    into.push({ values: args[1] as unknown[], was: was.rows, is: now.rows });
    return now;
  })();
};
/** Runs `work` and returns the questions it asked. Old and new must agree on each of them. */
async function questions(about: string, work: () => Promise<unknown>): Promise<Asked[]> {
  const all: Asked[] = []; asked = all;
  try { await work(); } finally { asked = null; }
  for (const { was, is } of all) assert.deepEqual(is, was, about);
  return all;
}

let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client, admin: Session, manager: Session, tenant: string, roommate: string;
const q = <T extends object>(sql: string, values: unknown[] = []) => db.query(sql, values).then((r) => r.rows as T[]);
const add = async (sql: string, values: unknown[]) => (await q<{ id: string }>(`${sql} RETURNING id::text`, values))[0].id;
const TABLES = ["properties", "units", "contacts", "leases", "lease_parties", "invoices", "invoice_lines", "payments", "payment_allocations"];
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
  await q(`ALTER DATABASE "${new URL(clone.url).pathname.slice(1)}" SET track_functions='all'`);
  // Without the change, one case below would run for hours instead of failing.
  await q(`ALTER DATABASE "${new URL(clone.url).pathname.slice(1)}" SET statement_timeout='60s'`);
  await setOwnerPaymentFlags(db, true);
  for (const key of ["brand_v2", "brand_v3"]) {
    await q("INSERT INTO platform_settings(key,value) VALUES($1,jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($2::text))) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value", [key, ORG_ID]);
    await q("UPDATE organizations SET feature_flags=feature_flags||jsonb_build_object($2::text,true) WHERE id=$1", [ORG_ID, key]);
  }
  // The cases below depend on what the statistics know. Nothing may refresh them in between: only the tests' own ANALYZE does.
  for (const table of ["payments", "payment_allocations", "invoices", "invoice_lines", "leases", "lease_parties"]) await q(`ALTER TABLE ${table} SET (autovacuum_enabled=false)`);
  await q("DELETE FROM month_closes WHERE org_id=$1", [ORG_ID]);
  admin = await decisionSession(db, USERS.admin, "staff", "admin");
  manager = await decisionSession(db, USERS.manager, "staff", "manager");
  const contact = async (user: string) => (await q<{ id: string }>("SELECT id::text FROM contacts WHERE org_id=$1 AND user_id=$2 AND is_tenant AND archived_at IS NULL LIMIT 1", [ORG_ID, user]))[0].id;
  tenant = await contact(USERS.tenant); roommate = await contact(USERS.tenant2);
});
test.after(async () => { proto.query = plainQuery; try { await db?.end(); } finally { await clone?.cleanup(); } });

const day = (offset: number) => new Date(Date.now() + 8 * 3600_000 + offset * 86400_000).toISOString().slice(0, 10);
type Lease = { org: string; id: string; property: string; people: string[] };
async function lease(org = ORG_ID, people = [tenant, roommate]): Promise<Lease> {
  const property = await add("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei')", [org, `Synthetic ${randomUUID()}`]);
  const unit = await add("INSERT INTO units(org_id,property_id,label) VALUES($1,$2,'A')", [org, property]);
  const id = await add("INSERT INTO leases(org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) VALUES($1,$2,$3,$3,'active','imported',current_date-400,current_date+300,'TWD',0)", [org, property, unit]);
  for (const [i, who] of people.entries()) await q("INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,$4)", [org, id, who, i ? "co_tenant" : "primary"]);
  return { org, id, property, people };
}

/** Homes with one lease and tenant each, eight paid months and two open bills. The first `reports` of them have a report that waits. */
const months = (homes: number, name: string, reports = 1, org = ORG_ID) => plain(async () => {
  await q(`CREATE TABLE app.${name} AS SELECT n,gen_random_uuid() p,gen_random_uuid() u,gen_random_uuid() l,gen_random_uuid() c,gen_random_uuid() r FROM generate_series(1,${homes}) n`);
  await q(`CREATE TABLE app.${name}_months AS SELECT h.*,m,gen_random_uuid() i,gen_random_uuid() y,(date_trunc('month',current_date::timestamp)+(m-9)*interval '1 month')::date d FROM app.${name} h,generate_series(0,9) m`);
  await q(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone) SELECT p,$1,'Synthetic '||p,'TW','TWD','Asia/Taipei' FROM app.${name}`, [org]);
  await q(`INSERT INTO units(id,org_id,property_id,label) SELECT u,$1,p,'A' FROM app.${name}`, [org]);
  await q(`INSERT INTO contacts(id,org_id,display_name,is_tenant) SELECT c,$1,'Synthetic',true FROM app.${name}`, [org]);
  await q(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) SELECT l,$1,p,u,u,'active','imported',current_date-400,current_date+300,'TWD',0 FROM app.${name}`, [org]);
  await q(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) SELECT $1,l,c,'primary' FROM app.${name}`, [org]);
  await q(`INSERT INTO invoices(id,org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status,total_minor,paid_minor) SELECT i,$1,p,l,i::text,'TWD',d+4,d,(CASE WHEN m>7 THEN 'open' ELSE 'paid' END)::invoice_status,1200000,CASE WHEN m>7 THEN 0 ELSE 1200000 END FROM app.${name}_months`, [org]);
  await q(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) SELECT $1,i,1,'rent','Synthetic',1200000,1200000 FROM app.${name}_months`, [org]);
  await q(`INSERT INTO payments(id,org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,confirmed_by,confirmed_at) SELECT y,$1,p,l,c,'TWD',1200000,d+4,'bank_transfer','confirmed','manager_entry',$2,d+4 FROM app.${name}_months WHERE m<8`, [org, USERS.admin]);
  await q(`INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) SELECT $1,y,i,1200000 FROM app.${name}_months WHERE m<8`, [org]);
  await q(`INSERT INTO payments(id,org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source) SELECT r,$1,p,l,c,'TWD',1200000,current_date,'bank_transfer','submitted','tenant_portal' FROM app.${name} WHERE n<=$2::int`, [org, reports]);
  return q<{ lease: string; report: string }>(`SELECT l::text AS lease,r::text AS report FROM app.${name} ORDER BY n`);
});
const bothEntries = (of: { lease: string; report: string }): [string, NewEntry][] => [["by hand", { leaseId: of.lease, currency: "TWD", amount_minor: "1200000", paidOn: day(0) }], ["a report", { id: of.report, amount_minor: "1200000" }]];
/** The statement as the app sends it now, with its values. */
async function sent(entry: NewEntry): Promise<{ now: string; values: unknown[] }> {
  const open = await q<AllocationInvoice>(`SELECT id::text,balance_minor::text,period_start::text FROM invoices WHERE org_id=$1 AND lease_id=coalesce($2::uuid,(SELECT lease_id FROM payments WHERE id=$3::uuid)) AND ${ALLOCATION_BILLS_SQL}`,
    [ORG_ID, "leaseId" in entry ? entry.leaseId : null, "id" in entry ? entry.id : null]);
  const all: { now: string; values: unknown[] }[] = [];
  await recordedPaymentsOn({ query: async (now: string, values: unknown[]) => { all.push({ now, values }); return { rows: [] }; } } as unknown as Client, ORG_ID, entry, open);
  return all[0];
}
/** How often a statement asked for the permission of a row, as staff. Before and after in one transaction: the counter also holds what the
 * connection did earlier. `rowByRow`: with a plan that joins row by row and uses no index. */
const permissions = (sql: string, values: unknown[], rowByRow = false) => tx(admin.userId, async (client) => {
  if (rowByRow) for (const way of ["hashjoin", "mergejoin", "material", "memoize", "indexscan", "bitmapscan"]) await client.query(`SET LOCAL enable_${way}=off`);
  const calls = async () => Number((await client.query("SELECT coalesce(sum(calls),0) AS n FROM pg_stat_xact_user_functions WHERE schemaname='app' AND funcname='is_member'")).rows[0].n);
  const before = await calls(); await client.query(sql, values); return (await calls()) - before;
}, { orgId: ORG_ID, environment: "live" });
/** All payments, their shares and the bills: a question that reads each of these tables once stays below twice this number. */
const rowsNow = async () => Number((await q<{ n: string }>("SELECT (SELECT count(*) FROM payments)+(SELECT count(*) FROM payment_allocations)+(SELECT count(*) FROM invoices) AS n"))[0].n);

// These cases come first, while the database has the few payments of the demo data: its statistics know almost none, as before the first import.
test("even a plan that joins row by row and uses no index reads each table once, not once for every row of another one", async (t) => {
  await q("ANALYZE");
  const [home] = await months(12, "zz_few"), rows = await rowsNow();
  for (const [kind, entry] of bothEntries(home)) {
    const { now, values } = await sent(entry), was = await permissions(BEFORE, values, true), is = await permissions(now, values, true);
    t.diagnostic(`${kind}, ${rows} rows: before ${was}, now ${is}`);
    assert.ok(is <= rows * 2, `${kind}: the permission of a row was asked ${is} times for ${rows} rows`); assert.ok(was > rows * 2, `${kind}: the question from before stays within the limit too: ${was}`);
  }
});

test("statistics that know almost no payments: each table is read once at most", async (t) => {
  const [home] = await months(40, "zz_import"), rows = await rowsNow();
  for (const [kind, entry] of bothEntries(home)) {
    const { now, values } = await sent(entry), was = await permissions(BEFORE, values), is = await permissions(now, values);
    t.diagnostic(`${kind}, ${rows} rows: before ${was}, now ${is}`);
    assert.ok(is <= rows * 2, `${kind}: the permission of a row was asked ${is} times for ${rows} rows`);
  }
});

test("the same statistics and 5,500 payments: a page opens within 1 second, a payment is saved within 2", async (t) => {
  const homes = await months(690, "zz_many", 2), took: [string, number, number][] = [];
  const timed = async (what: string, limit: number, work: () => Promise<unknown>) => { const from = performance.now(); await work(); took.push([what, performance.now() - from, limit]); };
  const one = homes[2], typed = (of: typeof one, amountMajor: number) => ({ leaseId: of.lease, amountMajor, paidOn: day(0) });
  await timed("page by hand", 1000, () => recordingQuestion(manager, typed(one, 12000), "zh-TW"));
  await timed("save by hand", 2000, () => recordPayment(manager, { ...typed(one, 12000), last5: "12345", reference: "", requestId: randomUUID() }));
  await timed("page by hand, it asks", 1000, async () => assert.ok(await recordingQuestion(manager, typed(one, 12000), "zh-TW")));
  await timed("save by hand, it asks", 2000, () => assert.rejects(recordPayment(manager, { ...typed(one, 12000), last5: "12345", reference: "", requestId: randomUUID() }), /paymentMaybeRecorded/));
  await timed("page to confirm", 1000, async () => assert.equal((await brandPayConfirm(manager, homes[0].report)).state, "ready", "it opens"));
  await timed("save to confirm", 2000, () => confirmPayment(manager, homes[0].report));
  await recordPayment(manager, { ...typed(homes[1], 11985), last5: "12345", reference: "", requestId: randomUUID(), reportsShown: [homes[1].report] });
  await timed("page to confirm, it asks", 1000, async () => { const page = await brandPayConfirm(manager, homes[1].report); assert.ok(page.state === "ready" && page.recorded, "it opens and asks"); });
  await timed("save to confirm, it asks", 2000, () => assert.rejects(confirmPayment(manager, homes[1].report), /paymentMaybeRecorded/));
  t.diagnostic(took.map(([what, ms]) => `${what} ${ms.toFixed(0)} ms`).join("; "));
  for (const [what, ms, limit] of took) assert.ok(ms <= limit, `${what} took ${ms.toFixed(0)} ms`);
});

test("fresh statistics and many rows of another company: only the lease's own rows are read", async (t) => {
  await months(400, "zz_others", 1, ORG2_ID); await q("ANALYZE");
  const [home] = await q<{ lease: string; report: string }>("SELECT l::text AS lease,r::text AS report FROM app.zz_import WHERE n=1"), rows = await rowsNow();
  for (const [kind, entry] of bothEntries(home)) {
    const { now, values } = await sent(entry), was = await permissions(BEFORE, values), is = await permissions(now, values);
    // With two lists of bill ids joined by || the database may read every bill. Nobody should bring that back. How many it reads is only printed: the plan decides.
    const joined = now.replace("UNION SELECT unnest($3::uuid[]))", ") || $3::uuid[]");
    assert.notEqual(joined, now, "the one list of bill ids"); const all = await permissions(joined, values);
    t.diagnostic(`${kind}, ${rows} rows: before ${was}, now ${is}, with two lists ${all}`);
    assert.ok(is <= 200, `${kind}: the permission of a row was asked ${is} times`);
  }
});

test("the named cases, page and save: old and new find the same", async (t) => {
  const bill = async (l: Lease, month: number, amount: number, issued = -40) => {
    const id = await add(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,issue_date,due_date,period_start,status,created_at)
      SELECT $1,$2,$3,$4,'TWD',m,m+4,m,'open',now()+$6::int*interval '1 day' FROM (SELECT (date_trunc('month',current_date::timestamp)+($5::int-2)*interval '1 month')::date AS m) x`, [ORG_ID, l.property, l.id, randomUUID(), month, issued]);
    await q("INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) VALUES($1,$2,1,'rent','Synthetic',$3::bigint,$3::bigint)", [ORG_ID, id, amount * 100]);
  };
  const reported = (l: Lease, amount: number, on = 0, who = 0) => add(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_by,payer_account_last5)
    VALUES($1,$2,$3,$4,'TWD',$5,$6::date,'bank_transfer','submitted','tenant_portal',$7,'12345')`, [ORG_ID, l.property, l.id, l.people[who], amount * 100, day(on), who ? USERS.tenant2 : USERS.tenant]);
  const refused = (run: Promise<unknown>) => run.then(() => false, (error: unknown) => { if (error instanceof FlowError && error.key === "errors.paymentMaybeRecorded") return true; throw error; });
  /** H: by hand, R: reported and confirmed. The page, the save without an answer, and where it asks the save with 「是另一筆」. */
  const step = async (l: Lease, kind: string, amount: number, on = 0) => {
    if (kind === "H") {
      const page = await recordingQuestion(manager, { leaseId: l.id, amountMajor: amount, paidOn: day(on) }, "zh-TW");
      const save = (recordedShown?: string) => recordPayment(manager, { leaseId: l.id, amountMajor: amount, paidOn: day(on), last5: "12345", reference: "", requestId: randomUUID(), recordedShown });
      assert.equal(await refused(save()), page !== null); if (page) await save(page.shown);
      return page !== null;
    }
    const id = await reported(l, amount, on), page = await brandPayConfirm(manager, id); assert.equal(page.state, "ready");
    const shown = page.state === "ready" ? page.recorded?.shown : undefined;
    assert.equal(await refused(confirmPayment(manager, id)), Boolean(shown)); if (shown) await confirmPayment(manager, id, { recordedShown: shown });
    return Boolean(shown);
  };
  for (const [name, rent, months, steps, expected] of [
    ["even: one payment, reported and by hand", 12000, 2, "R12000 H12000", [false, true]],
    ["uneven: 15 less after a bank fee", 12000, 2, "H11985 R12000", [false, true]],
    ["uneven, the other way round", 12000, 2, "R12000 H11985", [false, true]],
    ["two parts by hand, then the report", 20000, 2, "H15000 H5000 R20000", [false, false, true]],
    ["two months at once, then one by one", 12000, 4, "H24000 R12000 R12000", [false, true, true]],
    ["two halves of one bill", 24000, 1, "H11000 H13000", [false, false]],
  ] as const) await t.test(name, async () => {
    const l = await lease(); for (let m = 0; m < months; m++) await bill(l, m, rent);
    const said: boolean[] = [], all = await questions(name, async () => { for (const s of steps.split(" ")) said.push(await step(l, s[0], Number(s.slice(1)))); });
    assert.deepEqual(said, expected);
    assert.equal(all.length, steps.split(" ").length * 2 + expected.filter(Boolean).length, "each page and each save was compared");
  });
  await t.test("a bill issued after the report", async () => {
    const l = await lease(); await bill(l, 0, 12000); const id = await reported(l, 12000, -3);
    await recordPayment(manager, { leaseId: l.id, amountMajor: 11985, paidOn: day(0), last5: "12345", reference: "", requestId: randomUUID(), reportsShown: [id] });
    await bill(l, 1, 12000, 0);
    const [one] = await questions("a later bill", async () => { const page = await brandPayConfirm(manager, id); assert.ok(page.state === "ready" && page.recorded); });
    assert.equal(one.is.length, 1);
  });
  await t.test("AC6: the report was closed as a recorded payment, and that payment is taken back", async () => {
    const l = await lease(); await bill(l, 0, 12000); await bill(l, 1, 12000); const id = await reported(l, 12000, -2);
    const { paymentId } = await recordPayment(manager, { leaseId: l.id, amountMajor: 12000, paidOn: day(-1), last5: "12345", reference: "", requestId: randomUUID(), reportsShown: [id] });
    const found: number[] = [], all = await questions("a reversal", async () => {
      const page = await brandPayConfirm(manager, id); assert.ok(page.state === "ready" && page.recorded);
      assert.deepEqual(await recordSamePayment(manager, { paymentId: id, recordedShown: page.recorded.shown }), { ok: true });
      assert.ok(await recordingQuestion(manager, { leaseId: l.id, amountMajor: 12000, paidOn: day(0) }, "zh-TW"), "while it counts");
      await reversePayment(admin, paymentId, "Synthetic");
      assert.equal(await recordingQuestion(manager, { leaseId: l.id, amountMajor: 12000, paidOn: day(0) }, "zh-TW"), null, "taken back");
      assert.deepEqual([await step(l, "R", 12000), await step(l, "H", 12000)], [false, true], "reported again, then by hand");
    });
    for (const { is } of all) found.push(is.length);
    assert.ok(found.includes(0) && found.includes(1) && all.length >= 8, JSON.stringify(found));
  });
});

/** Questions that leave something out. The random companies have to hold what tells each of them from the old one. */
const instead = (from: string, to: string) => { assert.ok(BEFORE.includes(from), from); return BEFORE.replaceAll(from, to); };
const WRONG = {
  "also payments that don't count": instead("AND h.status='confirmed'", ""),
  "any currency": instead("AND h.currency::text=e.currency", ""),
  "another company's lease": instead("h.org_id=$1::uuid AND ", ""),
  "a changed report counts from its last version": instead("\n  UNION SELECT o.replaces_payment_id, o.submitted_at FROM payments o JOIN v ON o.org_id=$1::uuid AND o.id=v.prior", ""),
  "a roommate's report": instead("x.same AND x.tenant AND", "x.same AND"),
  "the bills that any payment paid": instead("payment_id=h.id AND paid.", "paid."),
  "the months that any payment paid": instead("payment_id=h.id AND period_start", "period_start"),
  "as if every bill were paid in full": instead("$5::boolean", "($5::boolean AND false)"),
  "as if one bill were paid": instead("$4::boolean OR ", "($4::boolean AND false) OR "),
  "without bills issued after the report": instead("WHERE created_at>e.sent", "WHERE false AND created_at>e.sent"),
  "without the later month": instead("OR x.later_month", ""),
  "the oldest confirmation first": instead("x.confirmed_at DESC", "x.confirmed_at"),
};

test("random companies: the same payments in the same order as before, for staff and for the server", async (t) => {
  const told = new Map(Object.keys(WRONG).map((name) => [name, 0])), sizes = new Map<number, number>();
  const seed = process.env.PAYMENT_QUESTION_SEED ? Number(process.env.PAYMENT_QUESTION_SEED) : 226_1223; let state = seed, count = 0;
  const pick = (n: number) => { state = (state * 1103515245 + 12345) % 2147483648; return Math.floor(state / 65536) % n; }, one = <T>(from: readonly T[]) => from[pick(from.length)];
  const AMOUNTS = [1200000, 1200000, 1200000, 1198500, 600000, 2400000, 85000];
  for (let round = 0; round < 20; round++) {
    const leases: Lease[] = [], bills = new Map<string, string[]>();
    await plain(async () => {
      for (const org of [ORG_ID, ORG_ID, ORG_ID, ORG2_ID]) {
        const people = [0, 1].map(() => add("INSERT INTO contacts(org_id,display_name,is_tenant) VALUES($1,'Synthetic',true)", [org]));
        const l = await lease(org, await Promise.all(people)), mine: string[] = []; leases.push(l); bills.set(l.id, mine);
        for (let n = 0; n < 5; n++) {
          const start = -30 * (4 - n) + pick(3), currency = pick(8) ? "TWD" : "USD", total = one([1200000, 1200000, 2400000, 85000]), status = one(["paid", "paid", "partially_paid", "open", "open", "draft"]);
          mine.push(await add(`INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status,total_minor,paid_minor,created_at) VALUES($1,$2,$3,$4,$5,$6::date,$7::date,$8::invoice_status,$9::bigint,$10::bigint,now()+$11::int*interval '1 day')`,
            [org, l.property, l.id, randomUUID(), currency, day(start + one([4, 4, 34])), pick(6) ? day(start) : null, status, total, status === "paid" ? total : status === "partially_paid" ? 1500 : 0, one([-40, -40, -9, -3, 0])]));
        }
        for (let n = 0; n < 9; n++) {
          const report = pick(2) === 0, sent = -pick(25), paid = one([sent, sent, sent - pick(9), -pick(30)]), who = one(l.people);
          const put = (status: string, at: number, amount: number, before: string | null) => add(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_at,confirmed_by,confirmed_at,rejected_reason,replaces_payment_id,tenant_changed_at)
            VALUES($1,$2,$3,$4,$5,$6,$7::date,'bank_transfer',$8::payment_status,$9::payment_source,now()+$10::int*interval '1 day',CASE WHEN $8 IN ('confirmed','reversed') THEN $11::uuid END,CASE WHEN $8 IN ('confirmed','reversed') THEN now()+$12::numeric*interval '1 day' END,
              CASE WHEN $8='rejected' THEN 'Synthetic' END,$13,CASE WHEN $8 IN ('replaced','withdrawn') THEN now() END)`,
            [org, l.property, l.id, who, pick(8) ? "TWD" : "USD", amount, day(paid), status, report ? "tenant_portal" : "manager_entry", at, USERS.admin, Math.min(0, at + pick(6)) - pick(9) / 10, before]);
          let before: string | null = null;
          if (report) for (let k = 0; k < one([0, 0, 1, 2]); k++) before = await put("replaced", sent - 12 + k * 4, one(AMOUNTS), before);
          const id = await put(report ? one(["submitted", "submitted", "confirmed", "confirmed", "reversed", "rejected", "withdrawn"]) : one(["confirmed", "confirmed", "confirmed", "reversed"]), sent, one(AMOUNTS), before);
          for (let of = pick(3); of > 0; of--) await q("INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor) VALUES($1,$2,$3,100) ON CONFLICT DO NOTHING", [org, id, one(mine)]);
        }
      }
    });
    await q("ANALYZE invoices, payments, payment_allocations"); // For the question from before, which takes seconds with older statistics.
    for (const l of leases) {
      const open = await q<AllocationInvoice>(`SELECT id::text,balance_minor::text,period_start::text FROM invoices WHERE org_id=$1 AND lease_id=$2 AND ${ALLOCATION_BILLS_SQL}`, [l.org, l.id]);
      const entries: NewEntry[] = await q<{ id: string; amount_minor: string }>("SELECT id::text,amount_minor::text FROM payments WHERE lease_id=$1 AND source='tenant_portal' ORDER BY id", [l.id]);
      for (let n = 0; n < 6; n++) entries.push({ leaseId: l.id, currency: pick(6) ? "TWD" : "USD", amount_minor: String(one(AMOUNTS)), paidOn: day(one([0, 0, -pick(25)])) });
      for (const entry of entries) {
        const about = `round ${round}, PAYMENT_QUESTION_SEED=${seed}, ${JSON.stringify(entry)}`;
        // Staff of this company, and the server role for the owner's page: both also about a lease or a report of the other company.
        const all = await questions(about, async () => { await tx(admin.userId, (client) => recordedPaymentsOn(client, ORG_ID, entry, open), { orgId: ORG_ID, environment: "live" }); await recordedPaymentsOn(db, ORG_ID, entry, open); await recordedPaymentsOn(db, ORG2_ID, entry, open); });
        assert.equal(all.length, 3, about); if (l.org !== ORG_ID) assert.deepEqual([all[0].is, all[1].is], [[], []], about);
        count += all.length;
        for (const { is } of all) sizes.set(is.length, (sizes.get(is.length) ?? 0) + 1);
        for (const [name, sql] of Object.entries(WRONG)) for (const { values, was } of all.slice(1)) if (!isDeepStrictEqual((await db.query(sql, values)).rows, was)) told.set(name, told.get(name)! + 1);
      }
    }
  }
  t.diagnostic(`${count} questions; payments found: ${JSON.stringify(Object.fromEntries(sizes))}; wrong questions noticed: ${JSON.stringify(Object.fromEntries(told))}`);
  for (const [name, times] of told) assert.ok(times > 3, `"${name}" was noticed ${times} times, PAYMENT_QUESTION_SEED=${seed}`);
});
