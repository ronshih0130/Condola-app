import "next/dist/server/node-environment-baseline";
import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "pg";
import list from "./repair-words-readers.json";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";

// VEN-01: every database function that reads a repair's title, text, shared text or photos is on the reviewed list
// (repair-words-readers.json), and so is every read policy of their tables. The places in src/: repair-words-readers.test.ts.
// Run: CONDOLA_RLS_DISPOSABLE=YES DATABASE_URL=… (never staging). Synthetic data only.
disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
const database = list.database as Record<string, { gives: string }>, tables = Object.keys(list.readPolicies);
const giving = Object.keys(database).filter(name => database[name].gives !== "none").map(name => name.replace(".", "\\."));
let clone: Awaited<ReturnType<typeof cloneTestDatabase>> | undefined, db: Client;

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
});
test.after(async () => {
  try { await db?.end(); } finally { await clone?.cleanup(); }
});

async function readers(): Promise<string[]> {
  const rows = (await db.query<{ name: string; body: string; result: string }>(
    `SELECT n.nspname||'.'||p.proname AS name, p.prosrc AS body, pg_get_function_result(p.oid) AS result
       FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname IN ('app','public')`)).rows;
  const calls = new RegExp(`(?:${giving.join("|")})\\s*\\(`);
  return [...new Set(rows.filter(row => {
    const body = row.body.replace(/--.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    return /shared_description|ticket_attachments|repair_vendor_job_shared_photos/.test(body)
      || (/maintenance_tickets/.test(body) && /\b(?:title|description)\b/.test(body))
      || (/maintenance_tickets|repair_vendor_jobs/.test(body) && /(?:to_jsonb?|row_to_json)\(\s*\w+(?:\.\*)?\s*\)/.test(body))
      || /repair_vendor_jobs|maintenance_tickets/.test(row.result) || calls.test(body);
  }).map(row => row.name))].sort();
}

test("VEN-01: each database function that reads a repair's words or photos is on the reviewed list", async () => {
  assert.deepEqual(await readers(), Object.keys(database).sort(), "a new reader is added to repair-words-readers.json after a review; one that is gone leaves it");
});

test("VEN-01: a new database function that reads them is found, directly or through one on the list", async () => {
  await db.query("BEGIN");
  try {
    const before = await readers();
    await db.query("CREATE FUNCTION app.ven01_direct(p uuid) RETURNS text LANGUAGE sql AS 'SELECT x.title FROM public.maintenance_tickets x WHERE x.id=p'");
    await db.query("CREATE FUNCTION app.ven01_through(p text) RETURNS jsonb LANGUAGE sql AS 'SELECT app.b026_vendor_account_history(p)'");
    assert.deepEqual((await readers()).filter(name => !before.includes(name)), ["app.ven01_direct", "app.ven01_through"]);
  } finally { await db.query("ROLLBACK"); }
});

test("VEN-01: nobody without a session reads those tables, and no view or further policy does it for them", async () => {
  const policies = (await db.query<{ table: string; names: string[] }>(
    `SELECT tablename AS table, array_agg(policyname::text ORDER BY policyname::text COLLATE "C") AS names FROM pg_policies
      WHERE schemaname='public' AND tablename=ANY($1::text[]) AND cmd IN ('SELECT','ALL') AND permissive='PERMISSIVE' GROUP BY 1`, [tables])).rows;
  assert.deepEqual(Object.fromEntries(policies.map(row => [row.table, row.names]).sort()), list.readPolicies);
  assert.deepEqual((await db.query("SELECT t FROM unnest($1::text[]) t WHERE has_any_column_privilege('anon','public.'||t,'SELECT') OR NOT (SELECT c.relrowsecurity FROM pg_class c WHERE c.oid=('public.'||t)::regclass)", [tables])).rows, []);
  // A view is a reader of a column when it depends on it.
  assert.deepEqual((await db.query(
    `SELECT DISTINCT v.oid::regclass::text AS view FROM pg_depend d JOIN pg_rewrite r ON r.oid=d.objid AND d.classid='pg_rewrite'::regclass
       JOIN pg_class v ON v.oid=r.ev_class JOIN pg_attribute a ON a.attrelid=d.refobjid AND a.attnum=d.refobjsubid
      WHERE (d.refobjid='public.maintenance_tickets'::regclass AND a.attname IN ('title','description'))
         OR (d.refobjid='public.repair_vendor_jobs'::regclass AND a.attname='shared_description')
         OR d.refobjid IN ('public.ticket_attachments'::regclass,'public.repair_vendor_job_shared_photos'::regclass)`)).rows, []);
});
