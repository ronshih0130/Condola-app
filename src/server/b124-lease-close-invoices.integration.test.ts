// B-124 S1 (MGT-157-AC1, MGT-157-AC5): ending, terminating or cancelling a lease, or registering a
// move-out through the real writer, changes no invoice: open and partially_paid invoices stay
// collectible, nothing becomes void or written_off, and the reminder runs that follow (v2 local
// capture and the legacy loader) do not write invoices either. Green on base by design (a guard).
// Disposable clone only; the capture callback and the legacy loader send nothing.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { ORG_ID, USERS } from "./ids";
import { cloneTestDatabase } from "./test-database-clone";
import { disposableDbUrl } from "./test-disposable-db";
import { resetAndSeed } from "./seed";
import { recordMoveOutNotice } from "./move-out-notice";
import { runLocalRentReminders } from "./local-rent-reminders";
import { loadLegacyOverdueRows } from "./reminders";
import type { query } from "./db";

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
let clone: Awaited<ReturnType<typeof cloneTestDatabase>>, db: Client;
let lease: string;

async function snapshot() {
  return (await db.query(`SELECT i.id::text, i.status::text, i.total_minor::text, i.paid_minor::text, i.balance_minor::text,
      i.voided_at::text, i.void_reason, i.updated_at::text,
      (SELECT count(*)::int FROM invoice_lines il WHERE il.invoice_id=i.id) lines
     FROM invoices i WHERE i.lease_id=$1 ORDER BY i.id`, [lease])).rows;
}

test.before(async () => { clone = await cloneTestDatabase(); db = new Client({ connectionString: process.env.DATABASE_URL }); await db.connect(); });
test.after(async () => { await db?.end(); await clone?.cleanup(); });
test.beforeEach(async () => {
  const demo = process.env.DEMO_MODE, key = process.env.ID_DOC_ENCRYPTION_KEY;
  try {
    process.env.DEMO_MODE = "true"; process.env.ID_DOC_ENCRYPTION_KEY = randomBytes(32).toString("hex");
    await resetAndSeed();
  } finally {
    if (demo === undefined) delete process.env.DEMO_MODE; else process.env.DEMO_MODE = demo;
    if (key === undefined) delete process.env.ID_DOC_ENCRYPTION_KEY; else process.env.ID_DOC_ENCRYPTION_KEY = key;
  }
  lease = (await db.query<{ id: string }>(`SELECT l.id::text FROM leases l JOIN invoices i ON i.lease_id=l.id
    WHERE l.org_id=$1 AND l.status='active' AND i.status IN ('open','partially_paid') AND i.balance_minor>0
    GROUP BY l.id HAVING count(*)>=2 ORDER BY l.id LIMIT 1`, [ORG_ID])).rows[0]?.id
    ?? (await db.query<{ id: string }>(`SELECT l.id::text FROM leases l JOIN invoices i ON i.lease_id=l.id
    WHERE l.org_id=$1 AND l.status='active' AND i.status IN ('open','partially_paid') AND i.balance_minor>0 ORDER BY l.id LIMIT 1`, [ORG_ID])).rows[0].id;
  // One open invoice becomes partially_paid, so both collectible states are covered.
  await db.query(`UPDATE invoices SET paid_minor=total_minor/2, status='partially_paid'
    WHERE id=(SELECT id FROM invoices WHERE lease_id=$1 AND status='open' AND total_minor>1 ORDER BY id LIMIT 1)`, [lease]);
  await db.query(`UPDATE organizations SET feature_flags=feature_flags || '{"rent_reminders_v2":true,"move_out_notice":true}'::jsonb WHERE id=$1`, [ORG_ID]);
  await db.query(`UPDATE platform_settings SET value=jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)) WHERE key='rent_reminders_v2'`, [ORG_ID]);
  await db.query(`INSERT INTO platform_settings(key,value) VALUES ('move_out_notice', jsonb_build_object('enabled',true,'allowed_org_ids',jsonb_build_array($1::text)))
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`, [ORG_ID]);
});

async function assertUnchanged(event: () => Promise<void>, label: string) {
  const before = await snapshot();
  assert.ok(before.some((r) => r.status === "open") || before.some((r) => r.status === "partially_paid"), "fixture has collectible invoices");
  assert.ok(before.some((r) => r.status === "partially_paid"), "fixture has a partially_paid invoice");
  await event();
  // Reminder runs right after the lease-end event take invoice locks but must not write invoices.
  await runLocalRentReminders(new Date(), () => {});
  const execute = ((sql: string, params?: unknown[]) => db.query(sql, params)) as unknown as typeof query;
  await loadLegacyOverdueRows(new Date(), execute);
  const after = await snapshot();
  assert.deepEqual(after, before, `MGT-157-AC1/AC5: ${label} changed an invoice`);
  assert.equal(after.some((r) => r.status === "void" || r.status === "written_off"), false);
}

test("MGT-157-AC1/AC5: ending a lease changes no invoice", async () => {
  await assertUnchanged(async () => { await db.query(`UPDATE leases SET status='ended' WHERE id=$1`, [lease]); }, "status ended");
});

test("MGT-157-AC1/AC5: terminating a lease changes no invoice (trg_lease_close_end_date only fills end_date)", async () => {
  await db.query(`UPDATE leases SET end_date=NULL WHERE id=$1`, [lease]).catch(() => undefined);
  await assertUnchanged(async () => { await db.query(`UPDATE leases SET status='terminated', terminated_on=start_date+14 WHERE id=$1`, [lease]); }, "status terminated");
  const row = (await db.query<{ end_date: string | null }>(`SELECT end_date::text FROM leases WHERE id=$1`, [lease])).rows[0];
  assert.ok(row.end_date, "end_date is set (filled by the close trigger or already present)");
});

test("MGT-157-AC1/AC5: cancelling a lease changes no invoice", async () => {
  await assertUnchanged(async () => { await db.query(`UPDATE leases SET status='cancelled' WHERE id=$1`, [lease]); }, "status cancelled");
});

test("MGT-157-AC1/AC5: registering a move-out through the real writer changes no invoice", async () => {
  const previous = process.env.MOVE_OUT_NOTICE_ENABLED;
  process.env.MOVE_OUT_NOTICE_ENABLED = "true";
  const writer = new Client({ connectionString: process.env.DATABASE_URL }); await writer.connect();
  try {
    // The seeded lease begins two months before the current month, so a fixed day falls before it sooner or later.
    const movedOutOn = (await db.query<{ day: string }>(`SELECT (start_date+14)::text AS day FROM leases WHERE id=$1`, [lease])).rows[0].day;
    await assertUnchanged(async () => {
      assert.deepEqual(await recordMoveOutNotice(writer, { orgId: ORG_ID, leaseId: lease, movedOutOn, actorUserId: USERS.admin, liveOrgId: ORG_ID, environment: "live" }), { ok: true });
    }, "move-out");
    assert.equal((await db.query<{ m: string }>(`SELECT moved_out_on::text m FROM leases WHERE id=$1`, [lease])).rows[0].m, movedOutOn);
  } finally {
    await writer.end();
    if (previous === undefined) delete process.env.MOVE_OUT_NOTICE_ENABLED; else process.env.MOVE_OUT_NOTICE_ENABLED = previous;
  }
});
