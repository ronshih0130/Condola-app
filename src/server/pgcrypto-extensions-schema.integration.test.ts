// Supabase keeps pgcrypto and uuid-ossp in the `extensions` schema. A function
// body that schema-qualifies an extension function to public (public.digest)
// raises 42883 there when it runs, while a test DB with pgcrypto in public would
// accept it. Pin 30 failed on staging this way on 2026-12-20. These checks keep
// the test DB shaped like Supabase and keep such calls out of every body.
import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "pg";
import { cloneTestDatabase } from "./test-database-clone";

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
  // The stub also sets the base database's search_path to include extensions,
  // but CREATE DATABASE ... TEMPLATE does not copy per-database settings, so a
  // clone cannot show it. Placement and the body guard below are the contract.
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
  const pattern = `public\\.(${names.map(n => n.replace(/[^a-z0-9_]/g, "")).join("|")})\\s*\\(`;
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
