// MGT-228: what 支出 shows of corrections comes from one pass for the whole page. The answer is the one of the function before, for any company;
// how much is read doesn't grow with the number of expenses on the page.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { withEffectiveAuthority } from "./b017-custom-role-governance";
import { tx } from "./db";
import { ORG_ID, ORG2_ID, USERS } from "./ids";
import { readExpenseCorrections } from "./statement-corrections";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import type { Session } from "./types";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client, accountant: Session;
const q = <T extends object>(sql: string, values: unknown[] = []) => db.query(sql, values).then((r) => r.rows as T[]);
const add = async (sql: string, values: unknown[]) => (await q<{ id: string }>(`${sql} RETURNING id::text`, values))[0].id;

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
  await q(`UPDATE organizations SET feature_flags=feature_flags||'{"brand_v2":true,"brand_v3":true,"billing_previews":false}'::jsonb WHERE id=$1`, [ORG_ID]);
  // The function as it was, word for word from its own migration, under another name.
  const source = readFileSync("supabase/migrations/20261231235675_mgt198_expense_correction.sql", "utf8");
  const from = source.indexOf("CREATE FUNCTION app.expense_corrections_overview("), end = "END $$;", to = source.indexOf(end, from) + end.length;
  assert.ok(from > 0 && to > from);
  await q(source.slice(from, to).replace("app.expense_corrections_overview(", "app.overview_before("));
  await q("GRANT EXECUTE ON FUNCTION app.overview_before(uuid, uuid[]) TO authenticated");
  // From here on the statistics are those of a company that has just begun, until a case refreshes them.
  for (const t of TABLES) await q(`ALTER TABLE ${t} SET (autovacuum_enabled=false)`);
  await q("ANALYZE");
  const sessionId = randomUUID();
  await q("INSERT INTO auth_sessions(id,user_id,token_hash,expires_at) VALUES($1,$2,$3,clock_timestamp()+interval '2 hours')", [sessionId, USERS.accountant, randomUUID()]);
  accountant = { userId: USERS.accountant, sessionId, email: "", name: "accountant", kind: "staff", role: "accountant", orgId: ORG_ID, liveOrgId: ORG_ID, environment: "live", locale: "zh-TW", calendar: "gregorian", leaseId: null };
});
test.after(async () => { try { await db?.end(); } finally { await clone?.cleanup(); } });

const TABLES = ["public.contacts", "public.properties", "public.property_owners", "public.expenses", "public.owner_statements", "public.owner_statement_lines", "app.b014_statement_versions", "app.owner_statement_offsets",
  "app.owner_statement_details", "app.expense_corrections", "app.expense_correction_differences", "app.expense_correction_offsets", "app.expense_correction_settlements"];
/** Rows only: no notices, no money postings, no checks of the app. */
async function plain<T>(work: () => Promise<T>) {
  for (const t of TABLES) await q(`ALTER TABLE ${t} DISABLE TRIGGER USER`);
  try { return await work(); } finally { for (const t of TABLES) await q(`ALTER TABLE ${t} ENABLE TRIGGER USER`); }
}
const month = (n: number) => new Date(Date.UTC(2026, n, 1)).toISOString().slice(0, 10), monthEnd = (n: number) => new Date(Date.UTC(2026, n + 1, 0)).toISOString().slice(0, 10);
const DETAIL = JSON.stringify({ snapshot: {}, lines: [], properties: [], receipts: [], transfers: [], deposits: [], deposit: "0" });

/** A company's months with everything the overview looks at, also combinations the app itself wouldn't write. */
async function world(pick: (n: number) => number, size: { owners: number; months: number; expenses: number }) {
  const one = <T>(from: readonly T[]) => from[pick(from.length)], expenses: string[] = [];
  await plain(async () => {
    const reports: { id: string; versions: string[] }[] = [], properties: string[] = [];
    for (let o = 0; o < size.owners; o++) {
      const owner = await add("INSERT INTO contacts(org_id,display_name,is_owner,archived_at) VALUES($1,$2,true,CASE WHEN $3 THEN now() END)", [ORG_ID, `Synthetic owner ${o}`, pick(5) === 0]);
      const property = await add("INSERT INTO properties(org_id,name,country_code,currency,timezone) VALUES($1,$2,'TW','TWD','Asia/Taipei')", [ORG_ID, `Synthetic ${randomUUID()}`]);
      properties.push(property);
      await add("INSERT INTO property_owners(org_id,property_id,owner_contact_id,effective_from,effective_to) VALUES($1,$2,$3,'2020-01-01',$4)", [ORG_ID, property, owner, one([null, null, monthEnd(1)])]);
      for (let n = 0; n < size.months; n++) for (const status of one([["issued"], ["issued"], ["void", "issued"], ["void"], ["draft"], []])) {
        const id = await add("INSERT INTO owner_statements(org_id,owner_contact_id,currency,period_start,period_end,status,issued_at) VALUES($1,$2,'TWD',$3,$4,$5::statement_status,now())", [ORG_ID, owner, month(n), monthEnd(n), status]);
        const versions: string[] = [];
        for (let v = 2; v < 2 + one([0, 0, 1, 2]); v++) versions.push(await add("INSERT INTO app.b014_statement_versions(org_id,statement_id,version_no,request_id,reason,actor_user_id,snapshot,closing_minor,fingerprint) VALUES($1,$2,$3,$4,'Synthetic',$5,'{}',0,'synthetic')", [ORG_ID, id, v, randomUUID(), USERS.accountant]));
        for (const version of [null, ...versions]) {
          if (pick(4)) await q("INSERT INTO app.owner_statement_details(org_id,statement_id,version_id,detail) VALUES($1,$2,$3,$4)", [ORG_ID, id, version, DETAIL]);
          if (pick(4)) await q("INSERT INTO app.owner_statement_offsets(org_id,statement_id,version_id,expense_id,currency,minor_unit,assessed_minor,applied_minor) VALUES($1,$2,$3,NULL,'TWD',2,0,0)", [ORG_ID, id, version]);
        }
        reports.push({ id, versions });
      }
    }
    const differences: string[] = [];
    for (let i = 0; i < size.expenses; i++) {
      const id = await add("INSERT INTO expenses(org_id,property_id,category,currency,amount_minor,incurred_on,paid_by,bill_to,status) VALUES($1,$2,'repair','TWD',1000,$3,'manager_firm','owner','posted')", [ORG_ID, one(properties), month(pick(size.months))]);
      expenses.push(id);
      if (!reports.length || pick(3) === 0) continue; // Nothing names it.
      if (pick(4) === 0) {
        // Too large to be covered: it stands on report after report, in every version of each, and nothing or only a part is deducted.
        for (const report of reports.slice(pick(reports.length))) for (const version of [null, ...report.versions]) await q("INSERT INTO app.owner_statement_offsets(org_id,statement_id,version_id,expense_id,currency,minor_unit,assessed_minor,applied_minor) VALUES($1,$2,$3,$4,'TWD',2,26000000,$5)", [ORG_ID, report.id, version, id, one([0, 0, 900])]);
      }
      for (let k = 0; k <= pick(3); k++) {
        const report = one(reports), version = one([null, ...report.versions]);
        if (pick(2)) await q("INSERT INTO app.owner_statement_offsets(org_id,statement_id,version_id,expense_id,currency,minor_unit,assessed_minor,applied_minor) VALUES($1,$2,$3,$4,'TWD',2,1000,500) ON CONFLICT DO NOTHING", [ORG_ID, report.id, version, id]);
        else await q("INSERT INTO owner_statement_lines(org_id,statement_id,line_type,description,amount_minor,expense_id) VALUES($1,$2,'expense','Synthetic',-1000,$3)", [ORG_ID, report.id, id]);
      }
      for (let k = 0; k < one([0, 0, 1, 2]); k++) {
        const correction = await add(`INSERT INTO app.expense_corrections(org_id,expense_id,amount_minor,bill_to,was_minor,was_bill_to,counts_in,booked_month,reason,request_id,actor_user_id,created_at)
          VALUES($1,$2,$3,$4,1000,'owner',$5,$5,'Synthetic reason',$6,$7,now()-make_interval(hours=>$8))`, [ORG_ID, id, pick(3) * 500, one(["owner", "manager"]), month(0), randomUUID(), one([USERS.accountant, USERS.admin, randomUUID()]), pick(90)]);
        for (const report of new Set([one(reports), one(reports)])) {
          const difference = await add("INSERT INTO app.expense_correction_differences(org_id,correction_id,statement_id,version_id,target_minor,amount_minor) VALUES($1,$2,$3,$4,0,$5)", [ORG_ID, correction, report.id, one([null, ...report.versions]), one([0, -500, 700])]);
          differences.push(difference);
          if (pick(4) === 0) await add("INSERT INTO app.expense_correction_differences(org_id,correction_id,statement_id,target_minor,amount_minor,follows_version) VALUES($1,$2,$3,0,-100,true)", [ORG_ID, correction, report.id]);
        }
      }
    }
    for (const difference of differences) {
      // On one later report at most, as the app does it; with several the order inside the old answer wasn't fixed either.
      if (pick(2)) { const report = one(reports); await q("INSERT INTO app.expense_correction_offsets(org_id,statement_id,version_id,difference_id,assessed_minor,applied_minor) VALUES($1,$2,$3,$4,-500,-500)", [ORG_ID, report.id, one([null, ...report.versions]), difference]); }
      else if (pick(3) === 0) await q("INSERT INTO app.expense_correction_settlements(org_id,difference_id,amount_minor,settled_on,note,request_id,actor_user_id) VALUES($1,$2,-500,'2026-09-01','Synthetic note',$3,$4)", [ORG_ID, difference, randomUUID(), one([USERS.accountant, randomUUID()])]);
    }
  });
  return expenses;
}
const asStaff = <T>(work: (client: Client) => Promise<T>) => tx(accountant.userId, (client) => withEffectiveAuthority(client, accountant, "exp.add", () => work(client)), { orgId: ORG_ID, environment: "live" }, { isolation: "repeatable read", readOnly: true });
const overview = (client: Client, name: "overview_before" | "expense_corrections_overview", ids: string[], org = ORG_ID) => client.query(`SELECT expense_id::text AS id, overview FROM app.${name}($1,$2::uuid[]) ORDER BY 1`, [org, ids]).then((r) => r.rows as { id: string; overview: { reported: string[]; older: string[]; steps: unknown[]; differences: { held: string | null; next: string | null; settled: unknown }[] } }[]);

test("random companies: the same answer as the function before, expense for expense", async () => {
  const seed = process.env.OVERVIEW_SEED ? Number(process.env.OVERVIEW_SEED) : 228_750; let state = seed;
  const pick = (n: number) => { state = (state * 1103515245 + 12345) % 2147483648; return Math.floor(state / 65536) % n; };
  const theirs = (await q<{ id: string }>("SELECT id::text FROM expenses WHERE org_id=$1 LIMIT 2", [ORG2_ID])).map((row) => row.id), met = { reported: 0, older: 0, steps: 0, differences: 0, held: 0, next: 0, settled: 0, nothing: 0, several: 0 };
  for (let round = 0; round < 20; round++) {
    const ids = await world(pick, { owners: 3, months: 4, expenses: 14 });
    for (const page of [ids, ids.filter(() => pick(2)), [ids[0], ids[0], randomUUID(), ...theirs], []]) {
      const [was, is] = await asStaff(async (client) => [await overview(client, "overview_before", page), await overview(client, "expense_corrections_overview", page)]);
      assert.deepEqual(is, was, `round ${round}, OVERVIEW_SEED=${seed}`);
      for (const { overview: o } of was) {
        for (const key of ["reported", "older", "steps", "differences"] as const) if (o[key].length) met[key]++;
        for (const key of ["held", "next", "settled"] as const) if (o.differences.some((d) => d[key])) met[key]++;
        if (!o.reported.length && !o.steps.length) met.nothing++;
        if (o.reported.length > 1) met.several++;
      }
    }
  }
  assert.ok(Object.values(met).every((n) => n > 20), `every part was compared: ${JSON.stringify(met)}`);
});

test("a page of expenses goes through the reports once, not once for each expense", async (t) => {
  let state = 7; const pick = (n: number) => { state = (state * 1103515245 + 12345) % 2147483648; return Math.floor(state / 65536) % n; };
  const ids = await world(pick, { owners: 10, months: 6, expenses: 60 });
  const count = async (table: string) => Number((await q<{ n: string }>(`SELECT count(*) AS n FROM ${table}`))[0].n);
  const reports = await count("public.owner_statements"), deductions = await count("app.owner_statement_offsets");
  for (const statistics of ["old statistics", "fresh statistics"]) {
    if (statistics === "fresh statistics") await q("ANALYZE");
    // Before and after in one transaction: the counters also hold what the connection read earlier and has not handed in yet.
    const counters = async (client: Client) => {
      const { rows } = await client.query("SELECT relname AS name, seq_tup_read + coalesce(idx_tup_fetch, 0) AS n FROM pg_stat_xact_user_tables WHERE relid IN ('public.owner_statements'::regclass,'app.owner_statement_offsets'::regclass)");
      return ["owner_statements", "owner_statement_offsets"].map((name) => Number(rows.find((row: { name: string }) => row.name === name)?.n ?? 0));
    };
    const rowsRead = async (client: Client, work: () => Promise<unknown>) => { const before = await counters(client); await work(); return (await counters(client)).map((n, i) => n - before[i]); };
    for (const page of [ids.slice(0, 15), ids.slice(0, 30), ids]) {
      const [ofReports, ofDeductions] = await asStaff((client) => rowsRead(client, () => overview(client, "expense_corrections_overview", page)));
      // Two older functions are called for corrected expenses only, and each can go through all reports for every call while the statistics are
      // old: the owner's next report, once for each report a correction reached, and where a difference was carried to, once for each difference.
      // That cost grows with the corrections, not with the expenses. Both are counted by themselves here.
      const differences = "FROM app.expense_correction_differences d JOIN app.expense_corrections c ON c.id=d.correction_id WHERE d.org_id=$1 AND c.expense_id=ANY($2::uuid[])";
      let reached = 0, carried = 0;
      await q("BEGIN");
      const [ofNext] = await rowsRead(db, async () => { reached = (await q(`SELECT app.expense_correction_next($1, x.id) FROM (SELECT DISTINCT d.statement_id AS id ${differences}) x`, [ORG_ID, page])).length; });
      const [ofCarried] = await rowsRead(db, async () => { carried = (await q(`SELECT held.statement_id FROM (SELECT d.id ${differences}) x LEFT JOIN LATERAL app.expense_correction_on_report($1, x.id) held ON true`, [ORG_ID, page])).length; });
      await q("ROLLBACK");
      const own = ofReports - ofNext - ofCarried, said = `${statistics}, ${page.length} expenses and ${reports} reports: ${ofReports} rows of the reports were read, ${ofNext} for the next report of ${reached} reports, ${ofCarried} for where ${carried} differences were carried, ${own} by the function itself`;
      t.diagnostic(`${said}; ${deductions} deductions: ${ofDeductions} read`);
      assert.ok(reached > 2 && carried > 2 && ofDeductions > 0 && ofNext > 0 && own > 0, `the page has corrections, and the two are a part of the whole: ${said}`);
      // The function itself reads the reports three times, for any number of expenses: those that hold one, those a correction reached, and the names of their months.
      assert.ok(own < reports * 5, `the function goes through the reports again and again: ${said}`);
      assert.ok(ofDeductions < deductions * 10, `${statistics}, ${page.length} expenses and ${deductions} deductions: ${ofDeductions} rows of the deductions were read`);
    }
  }
});

test("another company's expenses and a person without the permission are refused", async () => {
  // The database's own answer, before the app turns it into its general error.
  const answer = async (run: (work: (client: Client) => Promise<unknown>) => Promise<unknown>, org: string) => {
    let code = "nothing refused";
    await run((client) => overview(client, "expense_corrections_overview", [], org).catch((error: { code: string }) => { code = error.code; throw error; })).catch(() => {});
    return code;
  };
  assert.equal(await answer(asStaff, ORG2_ID), "42501");
  assert.equal(await answer((work) => tx(USERS.tenant, work, { orgId: ORG_ID, environment: "live" }), ORG_ID), "42501");
  assert.equal((await readExpenseCorrections(accountant, [randomUUID()])).size, 0);
});

test("the migration replaces only a function it knows", async () => {
  const file = readFileSync("supabase/migrations/20261231235750_mgt228_expense_overview_once.sql", "utf8");
  const body = async () => (await q<{ body: string }>("SELECT prosrc AS body FROM pg_proc WHERE oid=to_regprocedure('app.expense_corrections_overview(uuid,uuid[])')"))[0]?.body;
  const run = () => db.query(file).then(() => "ran", async (error: { code: string; message: string }) => { await q("ROLLBACK"); return `${error.code} ${error.message}`; });
  const ours = await body();
  assert.equal(await run(), "ran", "a second time");
  assert.equal(await body(), ours);
  await q("CREATE OR REPLACE FUNCTION app.expense_corrections_overview(p_org uuid, p_expenses uuid[]) RETURNS TABLE (expense_id uuid, overview jsonb) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS 'SELECT NULL::uuid, NULL::jsonb WHERE false'");
  const other = await body();
  assert.equal(await run(), "23514 expense overview: the function has changed");
  assert.equal(await body(), other);
  await q("DROP FUNCTION app.expense_corrections_overview(uuid, uuid[])");
  assert.equal(await run(), "23514 expense overview: the function is missing");
  assert.equal(await body(), undefined);
});
