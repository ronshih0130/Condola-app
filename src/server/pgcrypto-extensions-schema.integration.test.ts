// Supabase keeps pgcrypto and uuid-ossp in the `extensions` schema. A function
// body that schema-qualifies an extension function to public (public.digest)
// raises 42883 there when it runs, while a test DB with pgcrypto in public would
// accept it. Pin 30 failed on staging this way on 2026-12-20. These checks keep
// the test DB shaped like Supabase and keep such calls out of every body.
import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl, withDatabase } from "./test-disposable-db";

let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;

test.before(async () => {
  clone = await cloneTestDatabase();
  db = new Client({ connectionString: clone.url });
  await db.connect();
});
test.after(async () => {
  await db?.end();
  await clone?.cleanup();
});

test("test DB places extensions like hosted Supabase", async () => {
  const rows = (await db.query(`SELECT e.extname::text AS name, n.nspname::text AS schema
    FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid=e.extnamespace`)).rows;
  const placed = Object.fromEntries(rows.map(r => [r.name, r.schema]));
  assert.equal(placed.pgcrypto, "extensions");
  assert.equal(placed["uuid-ossp"], "extensions");
  assert.equal(placed.btree_gist, "public");
  assert.equal(placed.citext, "public");
  assert.equal((await db.query("SHOW server_encoding")).rows[0].server_encoding, "UTF8");
  // Like Supabase's postgres role, the stub's role carries the search_path, so a
  // template clone resolves unqualified pgcrypto calls (seed.ts uses crypt/gen_salt).
  const path = String((await db.query("SHOW search_path")).rows[0].search_path);
  assert.match(path, /(^|,\s*)extensions$/);
  const hashed = (await db.query("SELECT crypt('fixture', gen_salt('bf')) AS h")).rows[0].h as string;
  assert.match(hashed, /^\$2a\$/);
  const unqualified = await db.query("SELECT to_regprocedure('public.digest(text,text)') AS fn");
  assert.equal(unqualified.rows[0].fn, null);
});

test("no function body calls an extension function through public", async () => {
  // Every function that belongs to an extension installed outside public, by name.
  const names = (await db.query(`SELECT DISTINCT p.proname::text AS name
    FROM pg_catalog.pg_depend d
    JOIN pg_catalog.pg_extension e ON d.refclassid='pg_catalog.pg_extension'::regclass AND d.refobjid=e.oid
    JOIN pg_catalog.pg_proc p ON d.classid='pg_catalog.pg_proc'::regclass AND d.objid=p.oid
    WHERE d.deptype='e' AND e.extnamespace<>'public'::regnamespace
    ORDER BY 1`)).rows.map(r => r.name as string);
  assert.ok(names.includes("digest") && names.includes("gen_random_bytes") && names.includes("uuid_generate_v4"));
  // Identifier boundary, optional quotes, whitespace around the dot, any case.
  // Comments or strings that spell such a call also match: fail closed.
  const pattern = `(^|[^a-z0-9_$."])"?public"?\\s*\\.\\s*"?(${names.map(n => n.replace(/[^a-z0-9_]/g, "")).join("|")})"?\\s*\\(`;
  const spellings = (await db.query(`SELECT s, s ~* $1 AS hit FROM unnest($2::text[]) s`, [pattern, [
    "x:=public.digest(t,'sha256')", "PUBLIC.DIGEST(t,'sha256')", "public.digest (t,'sha256')",
    `"public"."digest"(t,'sha256')`, "public . gen_random_bytes(32)", "otherpublic.digest(t,'sha256')",
    "sha256(convert_to(t,'UTF8'))", "extensions.digest(t,'sha256')",
  ]])).rows.map(r => [r.s, r.hit]);
  assert.deepEqual(spellings.map(([, hit]) => hit), [true, true, true, true, true, false, false, false]);
  const offenders = (await db.query(`SELECT p.oid::regprocedure::text AS fn
    FROM pg_catalog.pg_proc p
    WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d
      WHERE d.classid='pg_catalog.pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e')
      AND p.prosrc ~* $1
    ORDER BY 1`, [pattern])).rows.map(r => r.fn);
  assert.deepEqual(offenders, []);
});

test("core sha256 matches pgcrypto digest for UTF8 text", async () => {
  const vectors = ["", "abc", "租多啦 管理方 ✓ 鄭", "token-" + "x".repeat(20_000), "line\nbreak\ttab"];
  for (const value of vectors) {
    const { rows } = await db.query(`SELECT encode(extensions.digest($1::text,'sha256'),'hex') AS pg,
      encode(sha256(convert_to($1::text,'UTF8')),'hex') AS core`, [value]);
    assert.equal(rows[0].core, rows[0].pg, `length ${value.length}`);
  }
});

test("core random token keeps the 64-hex claim format", async () => {
  const { rows } = await db.query(`SELECT replace(gen_random_uuid()::text||gen_random_uuid()::text,'-','') AS t
    FROM generate_series(1,200)`);
  const tokens = rows.map(r => r.t as string);
  for (const token of tokens) assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal(new Set(tokens).size, tokens.length);
});

test("a second login on a stub-built database resolves unqualified pgcrypto calls", async () => {
  // db-setup.sh applies the stub as postgres and seeds as condola. The setting
  // on the database, not the one on the applying role, must cover that login.
  const source = disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
  const suffix = randomBytes(8).toString("hex");
  const name = `condola_pgc_login_${suffix}`, probe = `condola_pgc_probe_${suffix}`, secret = randomBytes(18).toString("hex");
  const admin = new Client({ connectionString: withDatabase(source, "postgres") });
  await admin.connect();
  let dbMade = false, roleMade = false;
  try {
    await admin.query(`CREATE DATABASE "${name}" TEMPLATE template0 ENCODING 'UTF8'`); dbMade = true;
    const builder = new Client({ connectionString: withDatabase(source, name) });
    await builder.connect();
    try {
      await builder.query(readFileSync("supabase/stub/supabase_stub.sql", "utf8"));
      await admin.query(`CREATE ROLE "${probe}" LOGIN NOSUPERUSER PASSWORD '${secret}'`); roleMade = true;
      await builder.query(`GRANT CONNECT ON DATABASE "${name}" TO "${probe}"; GRANT USAGE ON SCHEMA extensions TO "${probe}"`);
    } finally {
      await builder.end();
    }
    const url = new URL(withDatabase(source, name));
    url.username = probe; url.password = secret;
    const login = new Client({ connectionString: url.toString() });
    await login.connect();
    try {
      const path = String((await login.query("SHOW search_path")).rows[0].search_path);
      assert.match(path, /(^|,\s*)extensions$/);
      const hashed = (await login.query("SELECT crypt('fixture', gen_salt('bf')) AS h")).rows[0].h as string;
      assert.match(hashed, /^\$2a\$/);
    } finally {
      await login.end();
    }
  } finally {
    try {
      if (dbMade) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    } finally {
      try {
        if (roleMade) await admin.query(`DROP ROLE "${probe}"`);
      } finally {
        await admin.end();
      }
    }
  }
});
