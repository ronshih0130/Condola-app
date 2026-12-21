import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "pg";
import { asApiRole } from "./esign/line-source-guard.test";
import { ORG_ID } from "./ids";
import { disposableDbUrl } from "./test-disposable-db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);

test("OPR-AC6: reported lookup has a pinned path, no PUBLIC grant and no client execution", async () => {
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  try {
    const fn = "app.owner_payment_reminder_reported_due(uuid,uuid)";
    const catalog = await db.query(`SELECT p.prosecdef, p.provolatile, p.proretset, p.prorettype='uuid'::regtype AS uuid,
      p.proconfig, EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
        WHERE a.grantee=0 AND a.privilege_type='EXECUTE') AS public_execute
      FROM pg_proc p WHERE p.oid=$1::regprocedure`, [fn]);
    assert.deepEqual(catalog.rows, [{ prosecdef: true, provolatile: "v", proretset: true, uuid: true,
      proconfig: ["search_path=pg_catalog, pg_temp"], public_execute: false }]);
    for (const role of ["anon", "authenticated"] as const) {
      await db.query("BEGIN");
      try {
        await asApiRole(db, role);
        await assert.rejects(db.query("SELECT app.owner_payment_reminder_reported_due($1,$2)", [ORG_ID, ORG_ID]), { code: "42501" });
      } finally { await db.query("ROLLBACK"); }
    }
  } finally { await db.end(); }
});
