import assert from "node:assert/strict";
import test from "node:test";
import { withClient } from "../db";
import { disposableDbUrl } from "../test-disposable-db";
import { lineFixture } from "./line-test-fixture";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);

test("PRIVACY-E-ONE-YEAR: aggregate preview and permanent disposal counts", async () => {
  await withClient(async (c) => {
    await c.query("BEGIN");
    try {
      const f = await lineFixture(c, false, true);
      const horizon = await c.query(
        "SELECT retention_until = '1992-01-01T00:00:00Z'::timestamptz AS ok FROM public.esign_cases WHERE id=$1",
        [f.caseId],
      );
      assert.equal(horizon.rows[0].ok, true, "PRIVACY-E-ONE-YEAR");
      const countAudit = async () => (await c.query(
        "SELECT count(*)::int AS n FROM public.esign_audit_events WHERE case_id=$1", [f.caseId],
      )).rows[0].n as number;
      const auditCount = await countAudit();
      assert.ok(auditCount > 0);
      await c.query("SET LOCAL ROLE service_role");
      const preview = (await c.query("SELECT * FROM public.esign_disposal_batch(true)")).rows[0];
      assert.ok(preview.eligible >= 1);
      assert.equal(preview.disposed, 0);
      await c.query("RESET ROLE");
      assert.equal(await countAudit(), auditCount);
      await c.query("SAVEPOINT disabled");
      await c.query("SET LOCAL ROLE service_role");
      await assert.rejects(c.query("SELECT * FROM public.esign_disposal_batch(false)"), /esign disposal disabled/);
      await c.query("ROLLBACK TO SAVEPOINT disabled");
      await c.query("INSERT INTO public.platform_settings(key,value) VALUES('esign_disposal_enabled','true') ON CONFLICT(key) DO UPDATE SET value=excluded.value");
      await c.query("SET LOCAL ROLE service_role");
      const result = (await c.query("SELECT * FROM public.esign_disposal_batch(false)")).rows[0];
      assert.ok(result.disposed >= 1);
      await c.query("RESET ROLE");
      assert.equal(await countAudit(), 0);
      const receipt = await c.query("SELECT evidence_counts FROM public.esign_disposals WHERE case_id=$1", [f.caseId]);
      assert.equal(receipt.rowCount, 1);
      assert.equal(receipt.rows[0].evidence_counts.audit_events, auditCount);
      await c.query("SELECT * FROM public.esign_disposal_batch(false)");
      assert.equal((await c.query("SELECT count(*)::int AS n FROM public.esign_disposals WHERE case_id=$1", [f.caseId])).rows[0].n, 1);
    } finally {
      await c.query("ROLLBACK");
    }
  });
});
