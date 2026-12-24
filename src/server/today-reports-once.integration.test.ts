// 今天 asks which reports of tenants wait for whom, and which bills are overdue. Both start with the same text. It finds its rows step by
// step, each by the ids that the step before found: the same rows, order and rights as before, whatever the database knows about its tables.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { Client } from "pg";
import { decisionSession } from "./b062-owner-payments.test.fixture";
import { COUNTS_SQL_FOR_TEST as OVERDUE_COUNTS, LISTS_SQL_FOR_TEST as OVERDUE_LISTS, OVERDUE_TURNS_SQL, staffOverdueTurns } from "./b3-overdue-turns";
import { COUNTS_SQL_FOR_TEST as REPORT_COUNTS, LISTS_SQL_FOR_TEST as REPORT_LISTS, PAYMENT_TURNS_SQL, staffPaymentTurns } from "./b3-payment-turns";
import { countsAndRows } from "./counts-and-rows";
import { tx } from "./db";
import { ORG2_ID, ORG_ID, USERS } from "./ids";
import { resetAndSeed } from "./seed";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const LISTS = ["reports", "overdue"] as const; type List = (typeof LISTS)[number];
/** 今天 sends `page`; the other pages send the counts and the rows one after the other. */
type Form = "page" | "counts" | "rows";
const NOW: Record<List, Record<Form, string>> = {
  reports: { page: PAYMENT_TURNS_SQL, counts: REPORT_COUNTS, rows: REPORT_LISTS }, overdue: { page: OVERDUE_TURNS_SQL, counts: OVERDUE_COUNTS, rows: OVERDUE_LISTS },
};
const whole = (matters: string, counts: string, rows: string) => ({ page: countsAndRows(matters, counts, rows), counts: `${matters}\n${counts}`, rows: `${matters}\n${rows}` });
/** Both statements as they were until now, word for word. If a rule itself changes later (PLT-53, MGT-226, T-ROWS), this copy has to change
 * with it: then it is the rule in the plain form, and the comparison still shows that the fast form says the same. */
const MATTERS_BEFORE = `
WITH open_leases AS (
  SELECT i.lease_id
    FROM invoices i
   WHERE i.org_id = $1 AND i.status IN ('open','partially_paid')
   GROUP BY i.lease_id
  HAVING sum(i.balance_minor) > 0
), p2 AS (
  SELECT latest.id
    FROM open_leases ol
   CROSS JOIN LATERAL (
     SELECT p.id
       FROM payments p
      WHERE p.org_id = $1 AND p.lease_id = ol.lease_id AND p.source = 'tenant_portal' AND p.status = 'rejected'
      ORDER BY p.submitted_at DESC, p.id DESC
      LIMIT 1
   ) latest
   WHERE NOT app.staff_report_same($1, latest.id) -- MGT-226: that money was already recorded; nobody has to report again.
     AND NOT EXISTS (
     SELECT 1 FROM payments s
      WHERE s.org_id = $1 AND s.lease_id = ol.lease_id AND s.source = 'tenant_portal' AND s.status = 'submitted')
), matters AS (
  SELECT p.id, 'P1'::text AS rule, 'manager'::text AS holder, 'confirm_payment'::text AS step,
         p.submitted_at AS since, true AS since_exact
    FROM payments p
   WHERE p.org_id = $1 AND p.source = 'tenant_portal' AND p.status = 'submitted'
  UNION ALL
  SELECT p.id, 'P2', 'tenant', 're_report', p.updated_at, false
    FROM payments p JOIN p2 ON p2.id = p.id
   WHERE p.org_id = $1
)`, OVERDUE_BEFORE = `${MATTERS_BEFORE}, matter_leases AS MATERIALIZED (
  SELECT DISTINCT p.lease_id FROM matters m JOIN payments p ON p.id = m.id AND p.org_id = $1
), overdue_invoices AS (
  SELECT i.id, i.lease_id, i.currency, i.balance_minor, i.due_date, i.period_start,
         ($2::timestamptz AT TIME ZONE pr.timezone)::date AS today
    FROM invoices i
    JOIN leases l ON l.id = i.lease_id AND l.org_id = $1
    JOIN properties pr ON pr.id = l.property_id AND pr.org_id = $1 AND i.property_id = pr.id
    JOIN units u ON u.id = l.unit_id AND u.org_id = $1
    LEFT JOIN rooms r ON r.id = l.target_room_id AND r.org_id = $1
   WHERE i.org_id = $1 AND i.status IN ('open','partially_paid') AND i.balance_minor > 0
     AND i.due_date < ($2::timestamptz AT TIME ZONE pr.timezone)::date
     AND NOT EXISTS (SELECT 1 FROM matter_leases ml WHERE ml.lease_id = i.lease_id)
     AND ($3::text = 'sandbox' OR NOT EXISTS (
       SELECT 1 FROM sample_marks sm WHERE sm.org_id = $1
         AND ((sm.entity_table = 'invoices' AND sm.entity_id = i.id)
           OR (sm.entity_table = 'leases' AND sm.entity_id = l.id)
           OR (sm.entity_table = 'properties' AND sm.entity_id = pr.id)
           OR (sm.entity_table = 'units' AND sm.entity_id = u.id)
           OR (sm.entity_table = 'rooms' AND sm.entity_id = r.id))))
), overdue AS (
  SELECT lease_id, currency, sum(balance_minor)::text AS amount_minor,
         min(due_date) AS oldest_due_date,
         (array_agg(extract(month FROM period_start)::int ORDER BY due_date, period_start, id))[1] AS oldest_month,
         (array_agg(to_char(period_start, 'YYYY-MM') ORDER BY due_date, period_start, id))[1] AS oldest_period,
         today - min(due_date) AS day_number,
         count(*)::int AS invoice_count,
         -- Subline choice (hub screens.md T-ROWS, PR #15): exactly one invoice with rent lines only.
         bool_and(NOT EXISTS (SELECT 1 FROM invoice_lines il
                               WHERE il.org_id = $1 AND il.invoice_id = overdue_invoices.id AND il.charge_type <> 'rent')) AS rent_only
    FROM overdue_invoices
   GROUP BY lease_id, currency, today
)`;
const BEFORE: typeof NOW = {
  reports: whole(MATTERS_BEFORE, `SELECT holder, step, count(*)::int AS count FROM matters GROUP BY holder, step ORDER BY holder, step`, `SELECT m.id::text, m.rule, m.holder, m.step,
       to_char(m.since AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS since, m.since_exact,
       pr.timezone, p.amount_minor::text AS amount, p.currency::text AS currency, p.paid_on::text AS paid_on,
       p.lease_id::text AS lease_id, pr.name || ' ' || u.label || coalesce(' ' || r.label, '') AS place, c.display_name AS tenant
  FROM (SELECT x.*, row_number() OVER (PARTITION BY x.holder ORDER BY x.since, x.id) AS rn FROM matters x) m
  JOIN payments p ON p.id = m.id AND p.org_id = $1
  JOIN leases l ON l.id = p.lease_id
  JOIN properties pr ON pr.id = l.property_id
  JOIN units u ON u.id = l.unit_id
  LEFT JOIN rooms r ON r.id = l.target_room_id
  LEFT JOIN contacts c ON c.id = p.payer_contact_id
 WHERE m.rn <= $2
 ORDER BY m.holder, m.since, m.id`),
  overdue: whole(OVERDUE_BEFORE, "SELECT count(*)::int AS count FROM overdue", `SELECT m.lease_id::text, m.currency::text, m.amount_minor, m.oldest_due_date::text,
       m.oldest_month, m.oldest_period, m.day_number, (m.invoice_count = 1 AND m.rent_only) AS single_rent_invoice, tenant.display_name AS tenant_name,
       pr.name || ' ' || u.label || coalesce(' ' || r.label, '') AS place
  FROM (SELECT * FROM overdue ORDER BY oldest_due_date, lease_id, currency LIMIT $4) m
  JOIN leases l ON l.id = m.lease_id AND l.org_id = $1
  JOIN properties pr ON pr.id = l.property_id AND pr.org_id = $1
  JOIN units u ON u.id = l.unit_id AND u.org_id = $1
  LEFT JOIN rooms r ON r.id = l.target_room_id AND r.org_id = $1
  LEFT JOIN LATERAL (
    SELECT c.display_name FROM lease_parties lp JOIN contacts c ON c.id = lp.contact_id AND c.org_id = $1
     WHERE lp.org_id = $1 AND lp.lease_id = m.lease_id AND lp.role = 'primary' AND c.archived_at IS NULL
       AND ($3::text = 'sandbox' OR NOT EXISTS (
         SELECT 1 FROM sample_marks sm WHERE sm.org_id = $1 AND sm.entity_table = 'contacts' AND sm.entity_id = c.id))
     ORDER BY lp.id LIMIT 1
  ) tenant ON true
 ORDER BY m.oldest_due_date, m.lease_id, m.currency`),
};
const AT = "2026-12-10T04:00:00.000Z";
const valuesFor = (list: List, form: Form, org: string, limit = 50, at = AT, environment = "live") => [...list === "overdue" ? [org, at, environment] : [org], ...form === "counts" ? [] : [limit]];

let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
const q = <T extends object>(sql: string, values: unknown[] = []) => db.query(sql, values).then((r) => r.rows as T[]);
const TABLES = ["organizations", "org_members", "properties", "units", "rooms", "contacts", "leases", "lease_parties", "invoices", "invoice_lines", "payments", "app.payment_report_same", "sample_marks"];
/** Rows only: no notices, no money postings, no checks of the app, and rows that no company could have. */
async function plain<T>(work: () => Promise<T>) {
  for (const t of TABLES) await q(`ALTER TABLE ${t} DISABLE TRIGGER ALL`);
  try { return await work(); } finally { for (const t of TABLES) await q(`ALTER TABLE ${t} ENABLE TRIGGER ALL`); }
}
test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  // Only the demo data, whatever the test files before this one have left: the first cases need tables that are almost empty.
  await resetAndSeed(); await q("VACUUM");
  for (const { t } of await q<{ t: string }>("SELECT c.oid::regclass::text t FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='r' AND n.nspname IN ('app','public')")) await q(`ALTER TABLE ${t} SET (autovacuum_enabled=false)`);
  const name = new URL(clone.url).pathname.slice(1);
  await q(`ALTER DATABASE "${name}" SET track_functions='all'`); await q(`ALTER DATABASE "${name}" SET statement_timeout='60s'`); await q("SET statement_timeout='60s'");
});
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

/** Homes with one lease and tenant each, `count` monthly bills up to December 2026, all paid but the last two. Every tenth home has a report
 * that waits, every tenth one that was rejected. */
const months = (homes: number, count: number, name: string, org = ORG_ID) => plain(async () => {
  await q(`CREATE TABLE app.${name} AS SELECT n,gen_random_uuid() p,gen_random_uuid() u,gen_random_uuid() l,gen_random_uuid() c FROM generate_series(1,${homes}) n`);
  await q(`CREATE TABLE app.${name}_months AS SELECT h.*,m,gen_random_uuid() i,gen_random_uuid() y,(date '2026-12-01'-m*interval '1 month')::date d,m>1 AS paid FROM app.${name} h,generate_series(0,${count - 1}) m`);
  await q(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone) SELECT p,$1,'Synthetic '||n,'TW','TWD','Asia/Taipei' FROM app.${name}`, [org]);
  await q(`INSERT INTO units(id,org_id,property_id,label) SELECT u,$1,p,'A' FROM app.${name}`, [org]);
  await q(`INSERT INTO contacts(id,org_id,display_name,is_tenant) SELECT c,$1,'Synthetic '||n,true FROM app.${name}`, [org]);
  await q(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,end_date,currency,rent_amount_minor) SELECT l,$1,p,u,u,'active','imported','2025-01-01','2030-01-01','TWD',0 FROM app.${name}`, [org]);
  await q(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) SELECT $1,l,c,'primary' FROM app.${name}`, [org]);
  await q(`INSERT INTO invoices(id,org_id,property_id,lease_id,invoice_number,currency,due_date,period_start,status,total_minor,paid_minor) SELECT i,$1,p,l,i::text,'TWD',d+4,d,(CASE WHEN paid THEN 'paid' ELSE 'open' END)::invoice_status,1200000,CASE WHEN paid THEN 1200000 ELSE 0 END FROM app.${name}_months`, [org]);
  await q(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor) SELECT $1,i,1,'rent','Synthetic',1200000,1200000 FROM app.${name}_months`, [org]);
  await q(`INSERT INTO payments(id,org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,confirmed_by,confirmed_at) SELECT y,$1,p,l,c,'TWD',1200000,d+4,'bank_transfer','confirmed','manager_entry',$2,d+4 FROM app.${name}_months WHERE paid`, [org, USERS.admin]);
  await q(`INSERT INTO payments(org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,submitted_at,rejected_reason) SELECT $1,p,l,c,'TWD',1200000,'2026-12-06','bank_transfer',(CASE WHEN n%10=5 THEN 'submitted' ELSE 'rejected' END)::payment_status,'tenant_portal','2026-12-06'::timestamptz+n*interval '1 minute',CASE WHEN n%10=0 THEN 'Synthetic' END FROM app.${name} WHERE n%5=0`, [org]);
});
/** As this person, with the settings that 今天 gives each of the two. */
const staff = <T>(org: string, work: (client: Client) => Promise<T>, userId = USERS.admin as string) => tx(userId, work, { orgId: org, environment: "live" });
/** How often the page's statements asked for the permission of a row. Before and after in one transaction: the counter also holds what the
 * connection did earlier. `rowByRow`: with a plan that joins row by row. */
const permissions = (statements: typeof NOW, rowByRow = false) => staff(ORG_ID, async (client) => {
  const calls = async () => Number((await client.query("SELECT coalesce(sum(calls),0) AS n FROM pg_stat_xact_user_functions WHERE schemaname='app' AND funcname='is_member'")).rows[0].n), out = {} as Record<List, number>;
  if (rowByRow) for (const way of ["hashjoin", "mergejoin", "material", "memoize"]) await client.query(`SET LOCAL enable_${way}=off`);
  for (const list of LISTS) {
    await client.query(`SET LOCAL enable_seqscan=${list === "reports" ? "off" : "on"}`);
    const from = await calls(); await client.query(statements[list].page, valuesFor(list, "page", ORG_ID)); out[list] = await calls() - from;
  }
  return out;
});
/** Two bills a home that nobody paid, and each payment: a bill's own rows are its lease, home, room, property and lines. */
const enough = async () => { const [{ bills, payments }] = await q<{ bills: number; payments: number }>("SELECT (SELECT count(*) FROM invoices WHERE org_id=$1 AND status IN ('open','partially_paid'))::int bills,(SELECT count(*) FROM payments WHERE org_id=$1)::int payments", [ORG_ID]); return bills * 8 + payments * 3 + 800; };

// These cases come first, while the database has the few rows of the demo data: its statistics know almost none, as right after an import.
test("right after an import both lists can be read within the page's own limit of 2 seconds", async () => {
  await q("ANALYZE"); await months(24, 6, "zz_first");
  const admin = await decisionSession(db, USERS.admin, "staff", "admin"), on = { v3: async () => true };
  const reports = await staffPaymentTurns(admin, on), overdue = await staffOverdueTurns(admin, { ...on, gates: async () => ({ enabled: true }) });
  assert.equal(overdue.state, "ready", "the overdue list can't be read"); assert.equal(reports.state, "ready", "the reports can't be read");
  assert.ok(overdue.state === "ready" && overdue.count >= 15 && reports.state === "ready" && reports.mine.length >= 2 && reports.others.length >= 2, JSON.stringify([overdue, reports]).slice(0, 300));
});

test("statistics that know almost no rows: twice the homes, twice the rows read; the statements from before read far more", async (t) => {
  const first = await permissions(NOW), old = await permissions(BEFORE), limit = await enough(), slow = await permissions(NOW, true);
  for (const list of LISTS) assert.ok(first[list] <= limit, `${list}: the permission of a row was asked ${first[list]} times for 24 homes`);
  await months(24, 6, "zz_second"); const second = await permissions(NOW), most = await enough();
  t.diagnostic(`24 homes: before ${JSON.stringify(old)}, now ${JSON.stringify(first)}, joined row by row ${JSON.stringify(slow)}, limit ${limit}; 48 homes: now ${JSON.stringify(second)}, limit ${most}`);
  for (const list of LISTS) {
    assert.ok(second[list] <= most, `${list}: the permission of a row was asked ${second[list]} times for 48 homes`);
    assert.ok(slow[list] <= limit, `${list}: with a plan that joins row by row ${slow[list]} times`);
    assert.ok(second[list] <= first[list] * 2.2 + 50, `${list}: from ${first[list]} to ${second[list]} times`);
    assert.ok(old[list] > limit, `${list}: the statement from before stays within the limit too: ${old[list]}`);
  }
});

test("fresh statistics: many rows of another company add nothing to what is read", async (t) => {
  await q("ANALYZE"); const now = await permissions(NOW), old = await permissions(BEFORE);
  await months(500, 12, "zz_others", ORG2_ID); await q("ANALYZE"); const others = await permissions(NOW), oldOthers = await permissions(BEFORE);
  t.diagnostic(`before ${JSON.stringify(old)}, now ${JSON.stringify(now)}; with 6,000 bills of others before ${JSON.stringify(oldOthers)}, now ${JSON.stringify(others)}`);
  for (const list of LISTS) assert.ok(others[list] <= now[list] + 100, `${list}: rows of others are read, ${now[list]} to ${others[list]}`);
});

type Step = [from: string, to: string];
/** Mistakes that a change of these statements could make, in the text that both lists share, in the list of reports and in the overdue one. */
const SHARED: Record<string, Step> = {
  "any lease with bills, also one that owes nothing": ["HAVING sum(i.balance_minor) > 0", ""],
  "a bill paid in part doesn't count": ["WHERE i.org_id = $1 AND i.status IN ('open','partially_paid')\n   GROUP", "WHERE i.org_id = $1 AND i.status IN ('open')\n   GROUP"],
  "another company's bill on the lease": ["WHERE i.org_id = $1 AND i.status IN ('open','partially_paid')\n   GROUP", "WHERE i.status IN ('open','partially_paid')\n   GROUP"],
  "another company's report on the lease": ["WHERE p.org_id = $1 AND p.source = 'tenant_portal' AND p.status IN", "WHERE p.source = 'tenant_portal' AND p.status IN"],
  "a payment that staff entered": ["AND p.source = 'tenant_portal' AND p.status IN", "AND p.status IN"],
  "reports that were taken back": ["p.status IN ('submitted','rejected')", "p.status IN ('submitted','rejected','withdrawn')"],
  "the oldest report instead of the newest": ["r.submitted_at DESC, r.id DESC", "r.submitted_at, r.id"],
  "although another report of the lease waits": ["WHERE NOT l.waiting", "WHERE true"],
  "a waiting report that staff entered": ["p.org_id = $1 AND p.source = 'tenant_portal' AND p.status = 'submitted'", "p.org_id = $1 AND p.status = 'submitted'"],
  "another company's waiting report": ["p.org_id = $1 AND p.source = 'tenant_portal' AND p.status = 'submitted'", "p.source = 'tenant_portal' AND p.status = 'submitted'"],
};
const WRONG: Record<List, Record<string, Step>> = {
  reports: { ...SHARED,
    "two reports of the same moment, the other one": ["r.submitted_at DESC, r.id DESC", "r.submitted_at DESC, r.id"],
    "a report whose money was already recorded": ["AND NOT app.staff_report_same($1, l.id)", ""],
    "since the report was sent, not since it was rejected": ["r.id, r.lease_id, r.updated_at, bool_or", "r.id, r.lease_id, r.submitted_at AS updated_at, bool_or"],
    "a list one row short": ["m.rn <= $2", "m.rn < $2"], "a list of the newest instead of the oldest": ["ORDER BY x.since, x.id", "ORDER BY x.since DESC, x.id"],
    "a room for every home": ["LEFT JOIN LATERAL (SELECT x.org_id, x.label FROM rooms", "JOIN LATERAL (SELECT x.org_id, x.label FROM rooms"],
    "a payer for every report": ["LEFT JOIN LATERAL (SELECT x.org_id, x.display_name FROM contacts", "JOIN LATERAL (SELECT x.org_id, x.display_name FROM contacts"],
  },
  // Three of the shared mistakes cannot change this list: a lease with an overdue bill owes something, and one with a waiting report is left out anyway.
  overdue: { ...Object.fromEntries(Object.entries(SHARED).filter(([name]) => !["any lease with bills, also one that owes nothing", "another company's bill on the lease", "although another report of the lease waits"].includes(name))),
    "a report whose money was already recorded": ["AND NOT app.staff_report_same($1, l.id)", ""],
    "also bills whose report is under way": ["AND NOT EXISTS (SELECT 1 FROM matter_leases ml WHERE ml.lease_id = i.lease_id)", ""],
    "bills due today": ["AND i.due_date < ($2", "AND i.due_date <= ($2"], "bills with nothing left": ["AND i.balance_minor > 0\n     AND i.due_date", "AND i.due_date"],
    "the day of Taipei everywhere": ["AT TIME ZONE pr.timezone)::date AS today", "AT TIME ZONE 'Asia/Taipei')::date AS today"],
    "another company's bill": ["WHERE i.org_id = $1 AND i.status IN ('open','partially_paid') AND i.balance_minor", "WHERE i.status IN ('open','partially_paid') AND i.balance_minor"],
    "a bill of another property than its lease's": [" AND i.property_id = pr.id", ""],
    "a room for every home": ["LEFT JOIN LATERAL (SELECT x.id, x.org_id, x.label FROM rooms", "JOIN LATERAL (SELECT x.id, x.org_id, x.label FROM rooms"],
    ...Object.fromEntries(["invoices", "leases", "properties", "units", "rooms", "contacts"].map((table) => [`sample ${table} count`, [`sm.entity_table = '${table}'`, "false"] as Step])),
    "another company's sample marks": ["WHERE sm.org_id = $1 AND $3::text", "WHERE $3::text"], "sample rows are hidden in the sandbox too": ["AND $3::text <> 'sandbox'", "AND $3::text IS NOT NULL"],
    "another company's line on the bill": ["WHERE il.org_id = $1 AND il.charge_type", "WHERE il.charge_type"], "as if every line were rent": ["il.charge_type <> 'rent'", "false"],
    "the tenant is any person of the lease": ["AND lp.role = 'primary'", ""], "a tenant whose contact is archived": ["AND c.archived_at IS NULL", ""], "another company's person on the lease": ["WHERE lp.org_id = $1 AND", "WHERE"],
    "the last tenant instead of the first": ["ORDER BY lp.id LIMIT 1", "ORDER BY lp.id DESC LIMIT 1"], "a list one row short": ["currency LIMIT $4", "currency LIMIT $4 - 1"],
  },
};

test("random companies: the same reports and overdue bills in the same order as before, for everyone who may ask", async (t) => {
  const seed = process.env.TODAY_REPORTS_SEED ? Number(process.env.TODAY_REPORTS_SEED) : 1125_1223; let state = seed, count = 0;
  const pick = (n: number) => { state = (state * 1103515245 + 12345) % 2147483648; return Math.floor(state / 65536) % n; }, one = <T>(from: readonly T[]) => from[pick(from.length)];
  // Ids from the seed too: some answers go by the smaller id, so a run with the same seed meets the same cases.
  let ids = 0; const newId = () => createHash("sha256").update(`${seed}:${ids++}`).digest("hex").replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, "$1-$2-4$3-8$4-$5");
  const told = new Map<string, number>(LISTS.flatMap((list) => Object.keys(WRONG[list]).map((name) => [`${list}: ${name}`, 0] as [string, number]))), met = { "reports that wait": 0, "reports to send again": 0, "overdue bills": 0, "overdue in the sandbox": 0, "rows for a tenant": 0, "both currencies": 0 };
  const rows = async (table: string, list: object[]) => { if (!list.length) return; const columns = Object.keys(list[0]).join(","); await q(`INSERT INTO ${table}(${columns}) SELECT ${columns} FROM jsonb_populate_recordset(NULL::${table},$1::jsonb) ON CONFLICT DO NOTHING`, [JSON.stringify(list)]); };
  const took = { old: 0, now: 0, wrong: 0 };
  for (let round = 0; round < 48; round++) {
    const org = newId(), other = newId(), about = `round ${round}, TODAY_REPORTS_SEED=${seed}`;
    // Before and after midnight in Taipei, where Honolulu is a day behind and Kiritimati a day ahead.
    const at = one(["2026-12-09T15:59:59.999Z", "2026-12-09T16:00:00.000Z", "2026-12-10T09:59:00.000Z", "2026-12-10T10:00:00.000Z"]);
    await plain(async () => {
      const made = [org, other].map((org_id) => {
        const properties = [0, 1].map((n) => ({ id: newId(), org_id, name: `Synthetic ${n}`, country_code: "TW", currency: "TWD", timezone: one(["Asia/Taipei", "Pacific/Honolulu", "Pacific/Kiritimati"]) }));
        const units = properties.flatMap((p) => ["A", "B"].map((label) => ({ id: newId(), org_id, property_id: p.id, label, rental_mode: one(["whole_unit", "by_room"]) })));
        const rooms = units.flatMap((u) => ["1", "2"].slice(pick(3)).map((label) => ({ id: newId(), org_id, unit_id: u.id, label, created_at: "2026-01-01", updated_at: "2026-01-01" })));
        const leases = [...units.map((u) => ({ u, room: null as string | null })), ...rooms.map((r) => ({ u: units.find((u) => u.id === r.unit_id)!, room: r.id as string | null }))].flatMap(({ u, room }) => [0, 1].map((n) =>
          ({ id: newId(), org_id, property_id: u.property_id, unit_id: u.id, target_unit_id: room ? null : u.id, target_room_id: room, status: n ? one(["active", "active", "draft"]) : one(["ended", "terminated"]), esign_status: "imported", start_date: n ? "2026-10-01" : "2026-01-01", end_date: n ? null : "2026-09-30", currency: "TWD", rent_amount_minor: 0 })));
        const people = leases.flatMap((l) => ["primary", "primary", "co_tenant"].slice(pick(4)).map((role) => ({ id: newId(), org_id, display_name: `Synthetic ${newId()}`, is_tenant: true, user_id: null as string | null, archived_at: pick(5) ? null : "2026-06-01", lease_id: l.id, role })));
        return { org_id, properties, units, rooms, leases, people };
      });
      for (const { org_id, properties, units, rooms, leases, people } of made) {
        // Rows that no company can have: now and then the other company owns something that hangs on this one's lease or bill.
        const owner = (often: number) => org_id === org && !pick(often) ? other : org_id;
        const invoices = leases.flatMap((l) => Array.from({ length: pick(5) }, () => {
          const status = one(["open", "open", "open", "partially_paid", "partially_paid", "paid", "draft", "void", "written_off"]), total_minor = one([1200000, 1200000, 85000, 1]), paid = status === "paid" || !pick(5);
          return { id: newId(), org_id: owner(5), property_id: pick(12) ? l.property_id : one(properties).id, lease_id: l.id, invoice_number: newId(), currency: pick(6) ? "TWD" : "USD", issue_date: "2026-10-01", due_date: one(["2026-11-05", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11", "2027-01-05"]),
            period_start: one(["2026-10-01", "2026-11-01", "2026-11-15", "2026-12-01", null]), status, total_minor, paid_minor: paid ? total_minor : status === "partially_paid" && total_minor > 1 ? 1 : 0, void_reason: status === "void" ? "Synthetic" : null, created_at: "2026-10-01", updated_at: "2026-12-01" };
        }));
        const lines = invoices.flatMap((i) => Array.from({ length: pick(3) }, (_, n) => ({ id: newId(), org_id: i.org_id === org ? owner(3) : i.org_id, invoice_id: i.id, line_no: n + 1, charge_type: one(["rent", "rent", "rent", "utility"]), description: "Synthetic", quantity: 1, unit_amount_minor: 1, amount_minor: 1 })));
        const payments = leases.flatMap((l) => Array.from({ length: one([0, 0, 1, 2, 3]) }, () => {
          const source = one(["tenant_portal", "tenant_portal", "tenant_portal", "manager_entry"]), status = one(["submitted", "submitted", "rejected", "rejected", "rejected", "confirmed", "reversed", ...source === "tenant_portal" ? ["withdrawn", "replaced"] : []]), sure = status === "confirmed" || status === "reversed";
          return { id: newId(), org_id: owner(5), property_id: l.property_id, lease_id: l.id, payer_contact_id: pick(4) ? people.find((c) => c.lease_id === l.id)?.id ?? null : null, currency: pick(6) ? "TWD" : "USD", amount_minor: one([1200000, 85000, 1]), paid_on: "2026-12-05", method: "bank_transfer", status, source, is_deposit: false,
            // Few different moments, so that some reports of a lease were sent at the same one.
            submitted_at: `2026-12-0${1 + pick(3)}T00:00:00.123456Z`, confirmed_by: sure ? USERS.admin : null, confirmed_at: sure ? "2026-12-05" : null, rejected_reason: status === "rejected" ? "Synthetic" : null, tenant_changed_at: status === "withdrawn" || status === "replaced" ? "2026-12-05" : null, created_at: "2026-12-01", updated_at: `2026-12-0${5 + pick(4)}T00:00:00.654321Z` };
        }));
        const same = payments.filter((p) => p.status === "rejected" && pick(5) < 2).map((p) => ({ id: newId(), org_id: p.org_id, lease_id: p.lease_id, report_id: p.id, payment_id: null, decided_by: USERS.admin, decided_role: "admin", decided_at: "2026-12-05" }));
        const marks = Object.entries({ invoices, leases, properties, units, rooms, contacts: people }).flatMap(([entity_table, list]) => list.filter(() => !pick(entity_table === "contacts" || entity_table === "invoices" ? 6 : 8)).map((x) => ({ org_id: owner(3), entity_table, entity_id: x.id, label: "Synthetic", created_at: "2026-12-01" })));
        await q("INSERT INTO organizations(id,name,country_code,default_currency,timezone) VALUES($1,'Synthetic','TW','TWD','Asia/Taipei')", [org_id]);
        await q("INSERT INTO org_members(org_id,user_id,role,status) SELECT $1,u,r::org_role,'active' FROM unnest($2::uuid[],$3::text[]) x(u,r)", [org_id, [USERS.admin, USERS.accountant, USERS.maintenance], ["admin", "accountant", "maintenance"]]);
        const asks = people.find((c) => payments.some((p) => p.lease_id === c.lease_id && p.source === "tenant_portal" && (p.status === "submitted" || p.status === "rejected"))); if (asks) asks.user_id = USERS.tenant;
        await rows("properties", properties); await rows("units", units);
        await rows("rooms", rooms); await rows("leases", leases);
        await q("INSERT INTO contacts(id,org_id,display_name,is_tenant,user_id,archived_at) SELECT id,org_id,display_name,is_tenant,user_id,archived_at FROM jsonb_populate_recordset(NULL::contacts,$1::jsonb) ON CONFLICT DO NOTHING", [JSON.stringify(people)]);
        await rows("lease_parties", people.map((c) => ({ id: newId(), org_id: owner(3), lease_id: c.lease_id, contact_id: c.id, role: c.role })));
        await rows("invoices", invoices); await rows("invoice_lines", lines); await rows("payments", payments); await rows("app.payment_report_same", same); await rows("sample_marks", marks);
      }
    });
    // The answers must not depend on the statistics. Only the new statements are asked with old ones: the ones from before can take minutes then.
    const page = (list: List) => staff(org, async (client) => (await client.query(NOW[list].page, valuesFor(list, "page", org, 50, at))).rows), early = [await page("reports"), await page("overdue")];
    await q("ANALYZE"); assert.deepEqual([await page("reports"), await page("overdue")], early, `${about}, before and after ANALYZE`);
    const compare = (who: string) => async (client: Client) => {
      const ask = async (sql: string, values: unknown[]) => (await client.query(sql, values)).rows as Record<string, unknown>[];
      const all = who === "admin" || who === "the server"; // The others may read less or nothing: one question each.
      for (const list of LISTS) for (const environment of list === "overdue" && all ? ["live", "sandbox"] : ["live"]) {
        for (const [form, limit] of [["page", 50], ["page", 3], ["counts", 0], ["rows", 50], ["rows", 3], ["rows", 1]].slice(0, all ? 6 : 1) as [Form, number][]) {
          const values = valuesFor(list, form, org, limit, at, environment), timed = async (what: keyof typeof took, sql: string) => { const from = performance.now(); try { return await ask(sql, values); } finally { took[what] += performance.now() - from; } }, old = await timed("old", BEFORE[list][form]), now = await timed("now", NOW[list][form]); count++;
          assert.deepEqual(now, old, `${about}, ${who}, ${list}, ${form} ${limit}, ${environment}`);
          if (form !== "page") continue;
          const found = (old[0] as { rows: { rule?: string; currency: string }[] }).rows;
          if (limit === 50) {
            if (who === "tenant") met["rows for a tenant"] += found.length;
            if (list === "reports") { met["reports that wait"] += found.filter((r) => r.rule === "P1").length; met["reports to send again"] += found.filter((r) => r.rule === "P2").length; }
            else { met[environment === "live" ? "overdue bills" : "overdue in the sandbox"] += found.length; met["both currencies"] += new Set(found.map((r) => r.currency)).size > 1 ? 1 : 0; }
          }
          if (all) for (const [name, [from, to]] of Object.entries(WRONG[list])) {
            if ((limit === 3) !== name.startsWith("a list")) continue;
            const wrong = NOW[list].page.replaceAll(from, to); assert.notEqual(wrong, NOW[list].page, `${name}: nothing to change in ${list}`);
            if (!isDeepStrictEqual(await timed("wrong", wrong), old)) told.set(`${list}: ${name}`, told.get(`${list}: ${name}`)! + 1);
          }
        }
      }
    };
    for (const [who, user] of [["admin", USERS.admin], ["accountant", USERS.accountant], ["maintenance", USERS.maintenance], ["tenant", USERS.tenant], ["a stranger", USERS.owner]] as const) await staff(org, compare(who), user);
    await compare("the server")(db); // Without row security: only the statement itself keeps the other company's rows out.
  }
  t.diagnostic(`${count} statements compared, seconds ${JSON.stringify(took, (_, v) => typeof v === "number" ? Math.round(v / 1000) : v)}; met: ${JSON.stringify(met)}; mistakes noticed: ${JSON.stringify(Object.fromEntries(told))}`);
  for (const [name, n] of Object.entries(met)) assert.ok(n > 3, `${name}: only ${n} in all companies, TODAY_REPORTS_SEED=${seed}`);
  for (const [name, times] of told) assert.ok(times > 3, `"${name}" was noticed ${times} times, TODAY_REPORTS_SEED=${seed}`);
});
