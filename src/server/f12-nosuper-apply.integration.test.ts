// Hosted Postgres applies migrations as a NOSUPERUSER `postgres`. pkg-rel-1220 pin 27
// (20261231211000) stopped on staging with 42501 because purge_due_consent_records
// attached a custom parameter through a function SET clause. Recreate every function of
// that migration in a scratch schema through a SECURITY DEFINER helper owned by a NOSUPERUSER
// role (privilege checks then run as that owner) and require success.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";

const file = "20261231211000_f12_consent_retention.sql";
const sql = readFileSync(new URL(`../../supabase/migrations/${file}`, import.meta.url), "utf8");

function functionStatements(text: string): { name: string; statement: string }[] {
  const out: { name: string; statement: string }[] = [];
  const re = /CREATE (?:OR REPLACE )?FUNCTION ([a-z_]+)\.([a-z0-9_]+)\(([\s\S]*?)\bAS\s+(\$[a-z0-9_]*\$)[\s\S]*?\4\s*;/gi;
  for (const m of text.matchAll(re)) {
    out.push({ name: `${m[1]}.${m[2]}`, statement: m[0].replace(`${m[1]}.${m[2]}(`, `f12_nosu.${m[2]}(`).replace(/^CREATE FUNCTION/i, "CREATE OR REPLACE FUNCTION") });
  }
  return out;
}

test("F12 pin 27 functions can be created by a NOSUPERUSER owner (hosted Postgres apply)", async () => {
  const statements = functionStatements(sql);
  assert.ok(statements.some(s => s.name === "public.purge_due_consent_records"), "purge gateway must be found");
  const declared = (sql.replace(/--[^\n]*/g, "").match(/\bCREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\b/gi) ?? []).length;
  assert.equal(statements.length, declared, `every function declared in ${file} must be extracted`);
  const clone = await cloneTestDatabase();
  const db = new Client({ connectionString: clone.url });
  try {
    await db.connect();
    await db.query("BEGIN");
    await db.query("CREATE ROLE f12_nosu_owner NOSUPERUSER NOBYPASSRLS NOLOGIN");
    await db.query("CREATE SCHEMA f12_nosu AUTHORIZATION f12_nosu_owner");
    await db.query(`CREATE FUNCTION f12_nosu.run(statement text) RETURNS void
      LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp SET check_function_bodies = off
      AS $run$ BEGIN EXECUTE statement; END $run$`);
    await db.query("ALTER FUNCTION f12_nosu.run(text) OWNER TO f12_nosu_owner");
    assert.equal((await db.query("SELECT rolsuper FROM pg_roles WHERE rolname='f12_nosu_owner'")).rows[0].rolsuper, false);
    const failures: string[] = [];
    for (const { name, statement } of statements) {
      await db.query("SAVEPOINT s");
      try {
        await db.query("SELECT f12_nosu.run($1)", [statement]);
        await db.query("RELEASE SAVEPOINT s");
      } catch (error) {
        await db.query("ROLLBACK TO SAVEPOINT s");
        const e = error as { code?: string; message?: string };
        failures.push(`${name}: ${e.code} ${e.message}`);
      }
    }
    assert.deepEqual(failures, [], "F12_NOSUPER_APPLY: every function must be creatable without superuser");
    // Negative control: this cluster really enforces the hosted restriction.
    await db.query("SAVEPOINT control");
    await assert.rejects(db.query("SELECT f12_nosu.run($1)", [
      "CREATE FUNCTION f12_nosu.control() RETURNS int LANGUAGE sql SET app.f12_nosu_control = '' AS $c$ SELECT 1 $c$"]),
      (error: unknown) => (error as { code?: string }).code === "42501");
    await db.query("ROLLBACK TO SAVEPOINT control");
    await db.query("ROLLBACK");
  } finally {
    try { await db.end(); } finally { await clone.cleanup(); }
  }
});
