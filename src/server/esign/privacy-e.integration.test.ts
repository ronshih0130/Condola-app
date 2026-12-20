import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { ORG_ID, USERS } from "../ids";
import { Client } from "pg";
import { svcOn, withClient } from "../db";
import { cloneTestDatabase } from "../test-database-clone";
import { disposableDbUrl } from "../test-disposable-db";
import { lineFixture } from "./line-test-fixture";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);

test("PRIVACY-E-FIVE-YEAR: aggregate preview and permanent disposal counts", async () => {
  // The fixture needs owner-only writes. Use a private disposable clone so
  // service transactions can see committed fixtures without altering the shared DB.
  const clone = await cloneTestDatabase();
  const c = new Client({ connectionString: clone.url });
  try {
    await c.connect();
    await c.query("BEGIN");
    const f = await lineFixture(c, false, true);
    await c.query("UPDATE leases SET status='ended', moved_out_on='1991-01-01' WHERE id=$1", [f.lease]);
    const horizon = await c.query(
      "SELECT retention_until = '1996-01-01T00:00:00Z'::timestamptz AS ok FROM public.esign_cases WHERE id=$1",
      [f.caseId],
    );
    assert.equal(horizon.rows[0].ok, true, "PRIVACY-E-FIVE-YEAR");
    const countAudit = async () => (await c.query(
      "SELECT count(*)::int AS n FROM public.esign_audit_events WHERE case_id=$1", [f.caseId],
    )).rows[0].n as number;
    const auditCount = await countAudit();
    assert.ok(auditCount > 0);
    await c.query("COMMIT");

    const preview = await svcOn(c, null, async (client) =>
      (await client.query("SELECT * FROM public.esign_disposal_batch(true)")).rows[0],
    );
    assert.ok(preview.eligible >= 1);
    assert.equal(preview.disposed, 0);
    assert.equal(await countAudit(), auditCount);

    await svcOn(c, null, async (client) => {
      // Keep the raw database error available to the assertion before the
      // transaction helper maps it to an application error.
      await client.query("SAVEPOINT disabled");
      await assert.rejects(client.query("SELECT * FROM public.esign_disposal_batch(false)"), /esign disposal disabled/);
      await client.query("ROLLBACK TO SAVEPOINT disabled");
    });
    await c.query("INSERT INTO public.platform_settings(key,value) VALUES('esign_disposal_enabled','true') ON CONFLICT(key) DO UPDATE SET value=excluded.value");

    const result = await svcOn(c, null, async (client) =>
      (await client.query("SELECT * FROM public.esign_disposal_batch(false)")).rows[0],
    );
    assert.ok(result.disposed >= 1);
    assert.equal(await countAudit(), 0);
    const receipt = await c.query("SELECT evidence_counts FROM public.esign_disposals WHERE case_id=$1", [f.caseId]);
    assert.equal(receipt.rowCount, 1);
    assert.equal(receipt.rows[0].evidence_counts.audit_events, auditCount);
    await c.query("SELECT * FROM public.esign_disposal_batch(false)");
    assert.equal((await c.query("SELECT count(*)::int AS n FROM public.esign_disposals WHERE case_id=$1", [f.caseId])).rows[0].n, 1);
  } finally {
    try {
      await c.end();
    } finally {
      await clone.cleanup();
    }
  }
});

test("PRIVACY-E-FIVE-YEAR: actual end boundaries, holdover, and existing case backfill", async () => {
  await withClient(async (c) => {
    await c.query("BEGIN");
    try {
      const property = randomUUID();
      await c.query(
        "INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Retention fixture','TW','TWD','UTC')",
        [property, ORG_ID],
      );
      const fixture = async () => {
        const unit = randomUUID(), lease = randomUUID(), caseId = randomUUID();
        await c.query("INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'Retention fixture '||gen_random_uuid()::text)", [unit, ORG_ID, property]);
        await c.query(
          `INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,status,renewal_status,start_date,end_date,currency,rent_amount_minor)
           VALUES($1,$2,$3,$4,$4,'active','month_to_month','1990-01-01','1991-01-01','TWD',0)`,
          [lease, ORG_ID, property, unit],
        );
        await c.query("INSERT INTO esign_cases(id,org_id,lease_id,created_by) VALUES($1,$2,$3,$4)", [caseId, ORG_ID, lease, USERS.admin]);
        return { lease, caseId };
      };
      const holdover = await fixture();
      const expired = await fixture();
      const recent = await fixture();
      const unknown = await fixture();
      const terminated = await fixture();
      await c.query("UPDATE leases SET status='ended' WHERE id=$1", [unknown.lease]);
      await c.query("UPDATE leases SET end_date='1992-01-01' WHERE id=$1", [holdover.lease]);
      await c.query(
        `UPDATE leases SET status='ended', moved_out_on=((now() AT TIME ZONE 'UTC')::date - interval '5 years' - interval '1 day')::date
         WHERE id=$1`, [expired.lease],
      );
      await c.query(
        `UPDATE leases SET status='ended', terminated_on='1991-01-01', moved_out_on=((now() AT TIME ZONE 'UTC')::date - interval '5 years' + interval '1 day')::date
         WHERE id=$1`, [recent.lease],
      );
      await c.query("UPDATE leases SET status='terminated', terminated_on='1991-02-01' WHERE id=$1", [terminated.lease]);
      const closedCase = randomUUID();
      await c.query("INSERT INTO esign_cases(id,org_id,lease_id,created_by) VALUES($1,$2,$3,$4)",
        [closedCase, ORG_ID, recent.lease, USERS.admin]);
      const cases = [holdover.caseId, expired.caseId, recent.caseId, unknown.caseId, terminated.caseId, closedCase];
      const horizons = async () => (await c.query(
        `SELECT c.id::text, c.retention_until = CASE WHEN l.status IN ('ended','terminated') AND greatest(l.terminated_on,l.moved_out_on) IS NOT NULL
          THEN (greatest(l.terminated_on,l.moved_out_on)::timestamp+interval '5 years') AT TIME ZONE 'UTC'
          ELSE 'infinity'::timestamptz END AS ok
         FROM esign_cases c JOIN leases l ON l.id=c.lease_id WHERE c.id=ANY($1::uuid[]) ORDER BY c.id`,
        [cases],
      )).rows;
      assert.equal((await horizons()).length, cases.length);
      assert.ok((await horizons()).every(row => row.ok), "PRIVACY-E-FIVE-YEAR");
      const preview = async () => (await c.query("SELECT case_id FROM public.esign_dispose_expired(true,10000)")).rows;
      assert.deepEqual((await preview()).filter(row => cases.includes(row.case_id)).map(row => row.case_id).sort(), [expired.caseId, terminated.caseId].sort());

      // Simulate pre-migration metadata, then execute the exact migration backfill.
      // Both the simulated old values and the backfill are rolled back.
      await c.query("ALTER TABLE esign_cases DISABLE TRIGGER esign_case_retention_update");
      await c.query("UPDATE esign_cases SET retention_until='infinity' WHERE id=ANY($1::uuid[])", [cases]);
      await c.query("UPDATE esign_cases SET retention_until='2006-01-01' WHERE id=ANY($1::uuid[])", [[holdover.caseId, recent.caseId]]);
      const migration = readFileSync(new URL("../../../supabase/migrations/20261231204500_privacy_e_esign_dispose.sql", import.meta.url), "utf8");
      const backfill = migration.match(/UPDATE public\.esign_cases c\nSET retention_until[\s\S]*?END;/);
      assert.ok(backfill, "Privacy E backfill statement missing");
      await c.query(backfill[0]);
      await c.query("ALTER TABLE esign_cases ENABLE TRIGGER esign_case_retention_update");
      assert.equal((await horizons()).length, cases.length);
      assert.ok((await horizons()).every(row => row.ok), "PRIVACY-E-FIVE-YEAR backfill");
      assert.deepEqual((await preview()).filter(row => cases.includes(row.case_id)).map(row => row.case_id).sort(), [expired.caseId, terminated.caseId].sort());
      for (const signature of ["public.esign_case_insert()", "public.esign_lease_retention_guard()", "public.esign_invitation_blocks_disposal(uuid)"]) {
        for (const role of ["anon", "authenticated", "service_role"]) {
          assert.equal((await c.query("SELECT has_function_privilege($1::text,$2::text,'EXECUTE') AS allowed", [role, signature])).rows[0].allowed, false);
        }
      }
    } finally {
      await c.query("ROLLBACK");
    }
  });
});
