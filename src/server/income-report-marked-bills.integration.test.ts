import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Client, type QueryResult } from "pg";
import { decisionSession } from "./b062-owner-payments.test.fixture";
import {
  INCOME_REPORT_LIMIT, INCOME_REPORT_LIST_SQL, INCOME_REPORT_SUMMARY_SQL,
  incomeExpenseExportData, incomeExpenseLines, revalidateIncomeExport,
  type IncomeReportInput, type IncomeReportDeps, type IncomeReportReady,
} from "./b3-income-report";
import { txOn } from "./db";
import { ASKED_BY_EVERY_ROW, knowsOnly } from "./fixtures/known-tables";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);

const LEASES = 200, MONTHS = 12;
const RENT = 1_000_000, ELECTRICITY = 20_000, DEDUCTION = 5_000;
const BILL = RENT + ELECTRICITY;
const DEPOSIT = 2 * RENT;
const SETTLEMENT_TABLES = ["deposit_settlement_records", "deposit_settlement_versions", "deposit_settlement_lines"] as const;
const IMPORT_TABLES = ["properties", "units", "contacts", "leases", "lease_parties", "invoices", "invoice_lines",
  "payments", "payment_allocations", ...SETTLEMENT_TABLES.map(table => `app.${table}`)];
const READ_TABLES = [...IMPORT_TABLES, "property_owners", ...ASKED_BY_EVERY_ROW, "expenses", "app.expense_corrections", "ledger_transactions"];
// The settlement tables hold one row per marked bill here, so small that the database may read one whole for each bill. A
// table with thousands of rows (bills, payments, bill lines) must be asked by key.
const maxSettlementRows = (marked: number) => marked * (4 * marked + 24);
/** Grows with the homes and with the payments, never with their product. Before, one of these statements worked through 11 million rows. */
const maxWork = (homes: number, payments: number) => 40 * homes + 80 * payments;
const maxExtraRows = (marked: number) => marked * (5 * marked + 200);

async function importRows(db: Client, work: () => Promise<void>) {
  await db.query("BEGIN");
  try {
    for (const table of IMPORT_TABLES) await db.query(`ALTER TABLE ${table} DISABLE TRIGGER ALL`);
    await work();
    for (const table of IMPORT_TABLES) await db.query(`ALTER TABLE ${table} ENABLE TRIGGER ALL`);
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
}

async function seed(db: Client, leases = LEASES, months = MONTHS, paying = leases) {
  const org = randomUUID(), admin = randomUUID();
  await db.query("INSERT INTO organizations(id,name,country_code,default_currency,timezone) VALUES($1,'Synthetic company','TW','TWD','UTC')", [org]);
  await db.query("INSERT INTO auth.users(id,email,role,aud) VALUES($1,$2,'authenticated','authenticated')", [admin, `${admin}@example.invalid`]);
  await db.query("INSERT INTO profiles(id,display_name) VALUES($1,'Synthetic administrator') ON CONFLICT(id) DO NOTHING", [admin]);
  await db.query("INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')", [org, admin]);
  const session = await decisionSession(db, admin, "staff", "admin", org);

  await importRows(db, async () => {
    await db.query(`CREATE TEMP TABLE report_homes AS SELECT n,gen_random_uuid() AS property,gen_random_uuid() AS unit,
      gen_random_uuid() AS lease,gen_random_uuid() AS tenant,gen_random_uuid() AS settlement
      FROM generate_series(1,$1::int) n`, [leases]);
    await db.query(`CREATE TEMP TABLE report_bills AS SELECT h.*,m,gen_random_uuid() AS invoice,gen_random_uuid() AS payment,
      gen_random_uuid() AS deduction,make_date(2025,m,1) AS month FROM report_homes h CROSS JOIN generate_series(1,$1::int) m`, [months]);
    await db.query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone)
      SELECT property,$1,'Synthetic property '||n,'TW','TWD','UTC' FROM report_homes`, [org]);
    await db.query(`INSERT INTO units(id,org_id,property_id,label)
      SELECT unit,$1,property,'Synthetic unit' FROM report_homes`, [org]);
    await db.query(`INSERT INTO contacts(id,org_id,display_name,is_tenant)
      SELECT tenant,$1,'Synthetic tenant '||n,true FROM report_homes`, [org]);
    await db.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,esign_status,start_date,currency,rent_amount_minor,deposit_amount_minor)
      SELECT lease,$1,property,unit,unit,'active','imported','2025-01-01','TWD',$2,$3 FROM report_homes`, [org, RENT, DEPOSIT]);
    await db.query(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role)
      SELECT $1,lease,tenant,'primary' FROM report_homes`, [org]);
    await db.query(`INSERT INTO invoices(id,org_id,property_id,lease_id,bill_to_contact_id,invoice_number,currency,issue_date,due_date,period_start,period_end,status,source,total_minor,paid_minor)
      SELECT invoice,$1,property,lease,tenant,'Synthetic '||n||'-'||m,'TWD',month,month,month,
        (month+interval '1 month - 1 day')::date,CASE WHEN n<=$3::int THEN 'paid' ELSE 'open' END::invoice_status,'import',$2,CASE WHEN n<=$3::int THEN $2::bigint ELSE 0 END FROM report_bills`, [org, BILL, paying]);
    await db.query(`INSERT INTO invoice_lines(org_id,invoice_id,line_no,charge_type,description,unit_amount_minor,amount_minor)
      SELECT $1,invoice,line_no,kind,description,amount,amount FROM report_bills CROSS JOIN
        (VALUES (1,'rent'::charge_type,'Rent',$2::bigint),(2,'utility'::charge_type,'Electricity',$3::bigint))
        AS line(line_no,kind,description,amount)`, [org, RENT, ELECTRICITY]);
    await db.query(`INSERT INTO payments(id,org_id,property_id,lease_id,payer_contact_id,currency,amount_minor,paid_on,method,status,source,
        submitted_by,submitted_at,confirmed_by,confirmed_at)
      SELECT payment,$1,property,lease,tenant,'TWD',$3,month+25,'bank_transfer','confirmed','manager_entry',$2,month+25,$2,month+25
      FROM report_bills WHERE n<=$4::int`, [org, admin, BILL, paying]);
    await db.query(`INSERT INTO payment_allocations(org_id,payment_id,invoice_id,amount_minor)
      SELECT $1,payment,invoice,$2 FROM report_bills WHERE n<=$3::int`, [org, BILL, paying]);
  });
  return session;
}

/** Mark December bills. The security deposit covers part of rent before the cash arrives. */
async function markBills(db: Client, org: string, admin: string, previous: number, marked: number) {
  await importRows(db, async () => {
    await db.query(`CREATE TEMP TABLE report_new_marks ON COMMIT DROP AS
      SELECT * FROM report_bills WHERE m=$3::int AND n>$1::int AND n<=$2::int`, [previous, marked, MONTHS]);
    await db.query(`UPDATE leases l SET status='ended',end_date='2025-12-20',moved_out_on='2025-12-20'
      FROM report_new_marks b WHERE l.id=b.lease`);
    await db.query(`UPDATE invoices i SET has_sent_deduction=true,deposit_settled_minor=$1,paid_minor=total_minor-$1
      FROM report_new_marks b WHERE i.id=b.invoice`, [DEDUCTION]);
    await db.query(`UPDATE payments p SET amount_minor=amount_minor-$1 FROM report_new_marks b WHERE p.id=b.payment`, [DEDUCTION]);
    await db.query(`UPDATE payment_allocations a SET amount_minor=amount_minor-$1 FROM report_new_marks b WHERE a.payment_id=b.payment`, [DEDUCTION]);
    await db.query(`INSERT INTO app.deposit_settlement_records(id,org_id,lease_id,basis,status,sent_version,document_revision,deposit_held_minor,currency,
        minor_unit,confirmed_total_deduction_minor,confirmed_at,created_by)
      SELECT settlement,$1,lease,'move_out','confirmed',1,1,$3,'TWD',0,$4,month+21,$2 FROM report_new_marks`, [org, admin, DEPOSIT, DEDUCTION]);
    await db.query(`INSERT INTO app.deposit_settlement_lines(id,org_id,lease_id,settlement_id,version_no,seq,item_key,amount_minor,currency,
        reason,created_by,source_invoice_id,owner_share)
      SELECT deduction,$1,lease,settlement,1,1,'尚未繳清的帳單',$3,'TWD','Synthetic rent deduction',$2,invoice,
        jsonb_build_array(jsonb_build_object('kind','rent','amount',$3::bigint::text)) FROM report_new_marks`, [org, admin, DEDUCTION]);
    await db.query(`INSERT INTO app.deposit_settlement_versions(org_id,lease_id,settlement_id,version_no,deposit_held_minor,total_deduction_minor,
        refund_due_minor,topup_due_minor,currency,minor_unit,line_count,lines,request_id,sent_by,sent_at)
      SELECT $1,lease,settlement,1,$3,$4,$3::bigint-$4::bigint,0,'TWD',0,1,app.b011_lines_json(settlement,1,false),gen_random_uuid(),$2,month+21
      FROM report_new_marks`, [org, admin, DEPOSIT, DEDUCTION]);
  });
}

/** How much one statement works, from its plan: every row a step returns or looks at and drops, times how often the step runs. This also sees
 * rows compared inside the statement, which the table counters don't, and it doesn't depend on how fast the machine is. */
type PlanNode = { Plans?: PlanNode[]; [key: string]: unknown };
const workOf = (node: PlanNode): number => ["Actual Rows", "Rows Removed by Filter", "Rows Removed by Join Filter", "Rows Removed by Index Recheck"]
  .reduce((sum, key) => sum + Number(node[key] ?? 0), 0) * Number(node["Actual Loops"] ?? 0) + (node.Plans ?? []).reduce((sum, child) => sum + workOf(child), 0);

type StatementSample = { work?: number; statement: string; ms: number; rows?: Record<string, number> };
type TextQuery = (sql: string, values?: unknown[]) => Promise<QueryResult>;

async function rowsRead(query: TextQuery): Promise<Record<string, number>> {
  const result = await query(`SELECT relname AS t,(seq_tup_read+idx_tup_fetch)::float8 AS n
    FROM pg_stat_xact_all_tables WHERE schemaname IN ('public','app')`);
  return Object.fromEntries(result.rows.map(({ t, n }) => [t, n]));
}

function measuring(db: Client, analyzed: boolean, samples: StatementSample[]): IncomeReportDeps {
  return {
    v3: async () => true,
    transaction: (user, work, scope, options) => txOn(db, user, async (client, holds) => {
      const original = client.query;
      const query: TextQuery = original.bind(client);
      let sequence = 0;
      client.query = (async (sql: string, values?: unknown[]) => {
        const statement = sql === INCOME_REPORT_SUMMARY_SQL ? "totals" : sql === INCOME_REPORT_LIST_SQL ? "rows" : `reader SQL ${++sequence}`;
        // The page's own limit is a time, and a busy machine would make this test red by chance. The work is limited below.
        if (sql === "SET LOCAL statement_timeout = '2s'") sql = "SET LOCAL statement_timeout = '60s'";
        const work = statement === "totals" || statement === "rows"
          ? workOf((await query(`EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${sql}`, values)).rows[0]["QUERY PLAN"][0].Plan) : undefined;
        const from = statement === "totals" || statement === "rows" ? await rowsRead(query) : undefined;
        const start = performance.now();
        const sample: StatementSample = { statement, work, ms: 0 };
        let result: QueryResult;
        try {
          result = await query(sql, values);
        } finally {
          sample.ms = performance.now() - start;
          samples.push(sample);
        }
        if (from) {
          const to = await rowsRead(query);
          sample.rows = Object.fromEntries(Object.entries(to).map(([table, n]) => [table, n - (from[table] ?? 0)]));
        }
        return result;
      }) as Client["query"];
      try {
        return await work(client, holds);
      } finally {
        client.query = original;
        if (!analyzed) await client.query("ROLLBACK");
      }
    }, scope, {
      ...options,
      // Catalog edits stay private to this transaction and are rolled back, as in the owner-report measurement.
      readOnly: analyzed ? options?.readOnly : false,
      first: async client => {
        await options?.first?.(client);
        await client.query("SET LOCAL jit = off");
        if (!analyzed) {
          await knowsOnly(client, READ_TABLES, []);
          await client.query("SET TRANSACTION READ ONLY");
        }
      },
    }),
  };
}

function assertTotals(report: IncomeReportReady, months: number, markedInPeriod: number) {
  const bills = LEASES * months;
  const income = String(bills * RENT - markedInPeriod * DEDUCTION + bills * ELECTRICITY);
  assert.equal(report.count, 2 * bills);
  assert.deepEqual(report.totals, [{
    currency: "TWD", incomeMinor: income, netMinor: income, expenseMinor: "0",
    depositMinor: "0", earlyRentMinor: "0", prepaymentMinor: "0",
  }]);
}

function totalRows(rows: Record<string, number>) {
  return Object.entries(rows).reduce((sum, [table, n]) => sum + (ASKED_BY_EVERY_ROW.includes(table) ? 0 : n), 0);
}

test("income report with 0, 30 and 60 bills marked by a sent security deposit deduction", async t => {
  const clone = await cloneTestDatabase();
  const db = new Client({ connectionString: clone.url });
  try {
    await db.connect();
    for (const table of READ_TABLES) await db.query(`ALTER TABLE ${table} SET (autovacuum_enabled=false)`);
    const session = await seed(db);
    const baselines = new Map<string, { ms: number; rows: number }>();
    let previous = 0;
    for (const marked of [0, 30, 60]) {
      if (marked) await markBills(db, session.orgId, session.userId, previous, marked);
      previous = marked;
      for (const analyzed of [false, true]) {
        if (analyzed) await db.query(`ANALYZE ${READ_TABLES.join(", ")}`);
        for (const months of [MONTHS, MONTHS - 1]) {
          const period = months === MONTHS ? "December included" : "December excluded";
          const label = `${marked} marked, ${analyzed ? "after ANALYZE" : "after import without statistics"}, ${period}`;
          await t.test(label, async t => {
            const input = { mode: "range", from: "2025-01-01", to: months === MONTHS ? "2025-12-31" : "2025-11-30" };
            const measured = new Map<string, StatementSample[]>();
            const measure = async <T,>(reader: string, run: (deps: IncomeReportDeps) => Promise<T>) => {
              const samples: StatementSample[] = [];
              measured.set(reader, samples);
              const deps = measuring(db, analyzed, samples);
              try {
                const result = await run(deps);
                return result;
              } finally {
                for (const statement of ["totals", "rows"]) {
                  const runs = samples.filter(sample => sample.statement === statement);
                  if (runs.length === 0) continue;
                  const best = runs.reduce((best, run) => run.ms < best.ms ? run : best);
                  const key = `${analyzed}/${months}/${reader}/${statement}`;
                  const read = best.rows && totalRows(best.rows);
                  const settlement = best.rows && SETTLEMENT_TABLES.map(table => best.rows?.[table] ?? 0).join("/");
                  if (marked === 0 && read !== undefined) baselines.set(key, { ms: best.ms, rows: read });
                  const base = baselines.get(key);
                  const change = marked && base && read !== undefined
                    ? `, change from 0 marked ${(best.ms - base.ms).toFixed(1)} ms and ${read - base.rows} rows` : "";
                  t.diagnostic(`${label}, ${reader} ${statement}: ${best.ms.toFixed(1)} ms, work ${best.work ?? "not counted"}, ${read ?? "unknown"} rows, settlement records/versions/lines ${settlement ?? "unknown"}${change}`);
                }
              }
            };
            const ready = async (reader: string, filters: IncomeReportInput) => measure(reader, async deps => {
              const report = await incomeExpenseLines(session, filters, deps);
              assert.equal(report.state, "ready", reader);
              return report;
            });
            const inPeriod = months === MONTHS ? marked : 0;
            const first = await ready("first page", input);
            const exported = await measure("export", deps => incomeExpenseExportData(session, input, deps));
            await measure("export revalidation", deps => revalidateIncomeExport(session, deps));
            assert.ok(first.nextCursor);
            // Use the scope from a real cursor and the export key immediately before the last page.
            // This avoids timing every intermediate page just to reach the final cursor.
            const cursor = JSON.parse(Buffer.from(first.nextCursor, "base64url").toString("utf8"));
            const start = Math.floor((exported.count - 1) / INCOME_REPORT_LIMIT) * INCOME_REPORT_LIMIT;
            const anchor = exported.rows[start - 1];
            const last = await ready("last page", { ...input,
              cursor: Buffer.from(JSON.stringify({ ...cursor, date: anchor.date, key: anchor.key })).toString("base64url") });

            for (const report of [first, last, exported]) assertTotals(report, months, inPeriod);
            assert.equal(exported.rows.length, exported.count);
            assert.deepEqual(first.rows, exported.rows.slice(0, INCOME_REPORT_LIMIT));
            assert.deepEqual(last.rows, exported.rows.slice(start));
            assert.equal(last.nextCursor, null);
            const byKind = { rent: 0, utility: 0 };
            for (const row of exported.rows) {
              assert.equal(row.kind, "income");
              assert.ok(row.itemType === "rent" || row.itemType === "utility");
              byKind[row.itemType] += Number(row.amountMinor);
            }
            assert.deepEqual(byKind, { rent: LEASES * months * RENT - inPeriod * DEDUCTION, utility: LEASES * months * ELECTRICITY });
            for (const [reader, samples] of measured) {
              const statements = new Set(samples.map(sample => sample.statement));
              if (reader !== "export revalidation") assert.ok(statements.has("totals") && statements.has("rows"), reader);
              for (const statement of statements) {
                const check = `${reader} ${statement}`;
                const runs = samples.filter(sample => sample.statement === statement);
                assert.equal(runs.length, 1, check);
                if (statement !== "totals" && statement !== "rows") continue;
                const base = baselines.get(`${analyzed}/${months}/${reader}/${statement}`);
                for (const { rows, work } of runs) {
                  assert.ok(work && work < maxWork(LEASES, LEASES * MONTHS), `${check}: work ${work}`);
                  assert.ok(rows, `${check}: missing row counters`);
                  if (marked && base) {
                    const extra = totalRows(rows) - base.rows;
                    assert.ok(extra <= maxExtraRows(marked), `${check}: ${extra} extra rows for ${marked} marked bills`);
                  }
                  const settlement = SETTLEMENT_TABLES.map(table => rows[table] ?? 0);
                  assert.ok(settlement.every(n => n >= inPeriod), `${check}: each in-period marked bill must read its settlement record, version and stored share`);
                  assert.ok(settlement.reduce((sum, n) => sum + n, 0) <= maxSettlementRows(marked),
                    `${check}: ${settlement.join("/")} settlement rows for ${marked} marked bills`);
                }
              }
            }
          });
        }
      }
    }
  } finally {
    try { await db.end(); } finally { await clone.cleanup(); }
  }
});

test("many homes and few payments: the whole company, one property, one owner, and an owner of one home", async t => {
  const homes = 600, paying = 65, clone = await cloneTestDatabase();
  const db = new Client({ connectionString: clone.url });
  try {
    await db.connect();
    for (const table of READ_TABLES) await db.query(`ALTER TABLE ${table} SET (autovacuum_enabled=false)`);
    const session = await seed(db, homes, 1, paying);
    const [many, single] = [randomUUID(), randomUUID()];
    await db.query("INSERT INTO contacts(id,org_id,display_name,is_owner) VALUES($2,$1,'Synthetic owner',true),($3,$1,'Synthetic owner of one home',true)", [session.orgId, many, single]);
    await db.query(`INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from)
      SELECT $1,property,CASE WHEN n=2 THEN $3::uuid ELSE $2::uuid END,'2024-01-01' FROM report_homes`, [session.orgId, many, single]);
    const property = (await db.query<{ id: string }>("SELECT property::text AS id FROM report_homes WHERE n=1")).rows[0].id;
    for (const analyzed of [false, true]) {
      if (analyzed) await db.query(`ANALYZE ${READ_TABLES.join(", ")}`);
      for (const [name, filter, bills] of [["whole company", {}, paying], ["one property", { property }, 1], ["one owner", { owner: many }, paying - 1],
        ["owner of one home", { owner: single }, 1]] as const) {
        const samples: StatementSample[] = [];
        const report = await incomeExpenseLines(session, { mode: "range", from: "2025-01-01", to: "2025-12-31", ...filter }, measuring(db, analyzed, samples));
        assert.ok(report.state === "ready", name);
        assert.deepEqual([report.count, report.totals[0].incomeMinor], [2 * bills, String(bills * BILL)], name);
        const counted = samples.filter(({ statement }) => statement === "totals" || statement === "rows");
        assert.equal(counted.length, 2, name);
        for (const { statement, work, ms } of counted) {
          t.diagnostic(`${homes} homes, ${paying} payments, ${analyzed ? "after ANALYZE" : "without statistics"}, ${name}, ${statement}: work ${work}, ${ms.toFixed(1)} ms`);
          assert.ok(work && work < maxWork(homes, bills), `${name}, ${statement}: work ${work}`);
        }
      }
    }
  } finally {
    try { await db.end(); } finally { await clone.cleanup(); }
  }
});
