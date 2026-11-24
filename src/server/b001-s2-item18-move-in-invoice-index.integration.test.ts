// B001-S2 item 18 (B-001 triage row 18): the database refuses a second live
// (non-void) source='move_in' invoice for the same lease. Proves on a fresh
// local database built from this checkout's migrations that:
//   1. the partial unique index b001_one_live_move_in_invoice exists, is valid
//      and ready, and has the expected key and predicate;
//   2. a second live move_in invoice is rejected with 23505 on that index,
//      while void, non-move_in and other-lease rows are still accepted;
//   3. the duplicate preflight in both B-001 migrations raises 23514 when
//      duplicates already exist, so the index build never runs over them.
// The read-only prod pg_indexes check is box PE's and out of scope here.
import { disposableDbUrl } from "./test-disposable-db";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { withClient } from "./db";
import { ORG_ID } from "./ids";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);

const INDEX = "b001_one_live_move_in_invoice";
const PREFLIGHT_FILES = [
  "supabase/migrations/20261031100211_b001_esign_activation.sql",
  "supabase/migrations/20261031100216_b001_invoices_index_concurrently.sql",
];

/** The first top-level DO block of a migration: its duplicate preflight. */
function preflight(file: string): string {
  const match = readFileSync(file, "utf8").match(/^DO \$\$ BEGIN\n[\s\S]*?\nEND \$\$;/m);
  assert.ok(match, `no DO preflight in ${file}`);
  assert.match(match[0], /source='move_in' AND status <> 'void'/);
  assert.match(match[0], /Duplicate move-in invoices require review/);
  return match[0];
}

test("B001-S2 item 18: unique index blocks a second live move_in invoice per lease", async () => {
  await withClient(async (client) => {
    let sequence = 0;
    async function attempt(sql: string, params: unknown[] = []) {
      const savepoint = `item18_${++sequence}`;
      await client.query(`SAVEPOINT ${savepoint}`);
      try {
        await client.query(sql, params);
        await client.query(`RELEASE SAVEPOINT ${savepoint}`);
        return null;
      } catch (error) {
        await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        await client.query(`RELEASE SAVEPOINT ${savepoint}`);
        return error as { code?: string; constraint?: string; message: string };
      }
    }

    await client.query("BEGIN");
    try {
      // 1. Catalog: the index the migration builds is present and usable.
      const index = (await client.query<{
        table: string; unique: boolean; valid: boolean; ready: boolean; key: string; predicate: string;
      }>(
        `SELECT i.indrelid::regclass::text AS table, i.indisunique AS unique, i.indisvalid AS valid,
                i.indisready AS ready,
                (SELECT string_agg(a.attname, ',' ORDER BY k.ord)
                   FROM unnest(i.indkey) WITH ORDINALITY k(attnum, ord)
                   JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum) AS key,
                pg_get_expr(i.indpred, i.indrelid) AS predicate
           FROM pg_index i WHERE i.indexrelid = to_regclass($1)`,
        [`public.${INDEX}`],
      )).rows;
      assert.equal(index.length, 1, `${INDEX} missing`);
      assert.deepEqual(
        { ...index[0], predicate: index[0].predicate.replace(/\s+/g, " ") },
        { table: "invoices", unique: true, valid: true, ready: true, key: "org_id,lease_id",
          predicate: "((source = 'move_in'::text) AND (status <> 'void'::invoice_status))" },
      );
      // pg_indexes is the view the box PE's read-only prod check queries.
      assert.equal((await client.query(
        `SELECT count(*)::int AS n FROM pg_indexes WHERE schemaname='public' AND tablename='invoices' AND indexname=$1
            AND indexdef LIKE 'CREATE UNIQUE INDEX %'`,
        [INDEX],
      )).rows[0].n, 1);

      // 2. Behavior on real rows.
      const property = randomUUID(), unit = randomUUID(), lease = randomUUID(), otherLease = randomUUID();
      await client.query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES ($1,$2,'Item 18','TW','TWD','Asia/Taipei')`, [property, ORG_ID]);
      await client.query(`INSERT INTO units(id,org_id,property_id,label) VALUES ($1,$2,$3,'Item 18')`, [unit, ORG_ID, property]);
      for (const id of [lease, otherLease]) {
        await client.query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,start_date,end_date,currency,rent_amount_minor) VALUES ($1,$2,$3,$4,$4,'2026-01-01','2027-01-31','TWD',0)`, [id, ORG_ID, property, unit]);
      }
      const insert = (leaseId: string, source: string, status: string) => attempt(
        `INSERT INTO invoices(org_id,property_id,lease_id,invoice_number,currency,due_date,status,source,void_reason)
         VALUES ($1,$2,$3,$4,'TWD','2026-01-08',$5::invoice_status,$6,CASE WHEN $5='void' THEN 'item 18 fixture' END)`,
        [ORG_ID, property, leaseId, `ITEM18-${randomUUID()}`, status, source],
      );
      const live = async (leaseId: string) => (await client.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM invoices WHERE lease_id=$1 AND source='move_in' AND status <> 'void'`, [leaseId],
      )).rows[0].n;

      assert.equal(await insert(lease, "move_in", "open"), null, "first live move_in");
      for (const status of ["open", "draft", "paid", "partially_paid", "written_off"]) {
        const error = await insert(lease, "move_in", status);
        assert.ok(error, `second live move_in (${status}) accepted`);
        assert.equal(error.code, "23505");
        assert.equal(error.constraint, INDEX);
      }
      assert.equal(await live(lease), 1);
      assert.equal(await insert(lease, "move_in", "void"), null, "void move_in");
      assert.equal(await insert(lease, "move_in", "void"), null, "second void move_in");
      assert.equal(await insert(lease, "recurring", "open"), null, "recurring alongside");
      assert.equal(await insert(lease, "one_off", "open"), null, "one_off alongside");
      assert.equal(await insert(otherLease, "move_in", "open"), null, "other lease move_in");
      assert.equal(await live(lease), 1);

      // An UPDATE that turns a live row into a second live move_in is refused
      // by the same index (reviving a void row is already blocked earlier by
      // the B-124 bill status lock, so it would not reach the index).
      const retagged = await attempt(
        `UPDATE invoices SET source='move_in'
          WHERE id=(SELECT id FROM invoices WHERE lease_id=$1 AND source='recurring' AND status='open' LIMIT 1)`,
        [lease],
      );
      assert.ok(retagged, "retagged live invoice accepted as a second move_in");
      assert.equal(retagged.code, "23505");
      assert.equal(retagged.constraint, INDEX);
      assert.equal(await live(lease), 1);

      // 3. Preflight: with the index gone and a duplicate present, each
      // migration's guard refuses to continue. All of this is rolled back.
      for (const file of PREFLIGHT_FILES) {
        const block = preflight(file);
        assert.equal(await attempt(block), null, `${file} preflight on clean data`);
        await client.query(`SAVEPOINT item18_dup`);
        try {
          await client.query(`DROP INDEX public.${INDEX}`);
          assert.equal(await insert(lease, "move_in", "open"), null, "duplicate fixture without the index");
          assert.equal(await live(lease), 2);
          const error = await attempt(block);
          assert.ok(error, `${file} preflight passed over duplicates`);
          assert.equal(error.code, "23514");
          assert.match(error.message, /Duplicate move-in invoices require review/);
        } finally {
          await client.query(`ROLLBACK TO SAVEPOINT item18_dup`);
          await client.query(`RELEASE SAVEPOINT item18_dup`);
        }
        assert.equal(await live(lease), 1);
        assert.equal((await client.query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [`public.${INDEX}`])).rows[0].ok, true);
      }
    } finally {
      await client.query("ROLLBACK");
    }
  });
});
