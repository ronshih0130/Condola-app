import { deleteScreenshotObject } from "./b086-storage";
import type { Client } from "pg";
import { demoModeEnabled } from "./demo";
import { deleteHandoverObject } from "./handover-storage";

/** Called within the existing, already-authorized demo reset transaction,
 * before public demo data is wiped. Does not itself change the reset policy. */
export async function captureHandoverBeforeDemoReset(client: Client) {
  if (!demoModeEnabled()) throw new Error("Handover reset requires local demo mode");
  // Preserve handover's original admission/wait point before any other lock.
  await client.query("LOCK TABLE public.platform_settings IN SHARE ROW EXCLUSIVE MODE");
  // Settlement writers take ROW SHARE here. Drain them before private locks,
  // but allow ACCESS SHARE flag reads (unlike ACCESS EXCLUSIVE).
  await client.query("LOCK TABLE public.platform_settings IN EXCLUSIVE MODE");
  const evidence = await client.query<{ present: boolean }>("SELECT to_regclass('app.b011_evidence_assets') IS NOT NULL AS present");
  const screenshots = await client.query<{ present: boolean }>("SELECT to_regclass('app.b086_upload_intents') IS NOT NULL AS present");
  // MGT-236: what a settlement counted in the owner's report, and a voided entry, refer to the settlement, so they go before it.
  const counted: string[] = [];
  for (const name of ["deposit_settlement_topup_voids", "deposit_report_collections", "deposit_report_offsets", "deposit_report_entries"])
    if ((await client.query<{ present: boolean }>("SELECT to_regclass($1) IS NOT NULL AS present", [`app.${name}`])).rows[0].present) counted.push(name);
  // B-086 tables join the same single statement, last: no settlement or handover reader touches them.
  const b086Tables = screenshots.rows[0].present ? ", app.b086_upload_intents, app.b086_report_screenshots, app.b086_report_screenshot_links" : "";
  const countedTables = counted.map(name => `, app.${name}`).join("");
  // One private-table lock statement, beginning where settlement readers begin.
  // Keep the two admission/wait locks above ahead of every private table lock.
  if (evidence.rows[0].present) {
    await client.query(`LOCK TABLE app.deposit_settlement_records, app.deposit_settlement_versions,
      app.deposit_settlement_lines, app.deposit_settlement_evidence, app.b011_evidence_assets,
      app.b011_settlement_upload_intents, app.deposit_settlement_payments, app.deposit_settlement_topups,
      app.deposit_settlement_confirmations, app.deposit_settlement_revisions, app.b011_requests,
      app.handover_records, app.handover_versions, app.handover_upload_intents,
      app.handover_attachments, app.handover_version_attachments, app.handover_replies${countedTables}${b086Tables}
      IN ACCESS EXCLUSIVE MODE`);
  } else {
    await client.query(`LOCK TABLE app.handover_records, app.handover_versions, app.handover_upload_intents, app.handover_attachments, app.handover_version_attachments, app.handover_replies${b086Tables} IN ACCESS EXCLUSIVE MODE`);
  }
  if (screenshots.rows[0].present) {
    // Synthetic operator reset only: tombstone before removing immutable references.
    await client.query("INSERT INTO app.handover_gc_tombstones(storage_path,reason) SELECT storage_path,'demo_reset' FROM app.b086_upload_intents ON CONFLICT(storage_path) DO NOTHING");
    for (const name of ["b086_report_screenshot_links","b086_report_screenshots","b086_upload_intents"]) {
      await client.query(`ALTER TABLE app.${name} DISABLE TRIGGER USER`);
      await client.query(`DELETE FROM app.${name}`);
      await client.query(`ALTER TABLE app.${name} ENABLE TRIGGER USER`);
    }
  }
  if (evidence.rows[0].present) {
    await client.query(`INSERT INTO app.handover_gc_tombstones(storage_path,reason)
      SELECT storage_path,'demo_reset' FROM app.b011_settlement_upload_intents
      ON CONFLICT (storage_path) DO NOTHING`);
    // Same trusted operator capability used by seed.wipe; never exposed as a gateway.
    for (const name of [...counted, "deposit_settlement_evidence", "b011_evidence_assets", "b011_settlement_upload_intents",
      "deposit_settlement_confirmations", "deposit_settlement_payments", "deposit_settlement_topups",
      "deposit_settlement_versions", "deposit_settlement_revisions", "b011_requests", "deposit_settlement_lines", "deposit_settlement_records"]) {
      await client.query(`ALTER TABLE app.${name} DISABLE TRIGGER USER`);
      await client.query(`DELETE FROM app.${name}`);
      await client.query(`ALTER TABLE app.${name} ENABLE TRIGGER USER`);
    }
  }
  await client.query(`INSERT INTO app.handover_gc_tombstones(storage_path,reason)
    SELECT path,'demo_reset' FROM (
      SELECT storage_path AS path FROM app.handover_upload_intents
      UNION SELECT storage_path || '/sealed' FROM app.handover_upload_intents
      UNION SELECT storage_path FROM app.handover_attachments
    ) paths ON CONFLICT (storage_path) DO NOTHING`);
  for (const name of ["handover_version_attachments", "handover_replies", "handover_attachments", "handover_upload_intents", "handover_versions", "handover_records"]) {
    await client.query(`DELETE FROM app.${name}`);
  }
}

/** Trusted local/operator entry point: retryable, bounded and never marks a
 * tombstone complete. No scheduler is registered by this module. */
export async function reconcileHandoverDemoObjects(client: Client, limit: number) {
  if (!demoModeEnabled() || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("Handover cleanup requires local demo mode");
  return reconcileHandoverTombstones(client, limit);
}

/** Trusted operator reconciliation for the shared append-only tombstones, including B-086.
 * No scheduler. Call expiry enrollment separately; attached assets are never eligible. */
export async function reconcileHandoverTombstones(client: Client, limit: number, deps = { screenshot: deleteScreenshotObject, handover: deleteHandoverObject }) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("Invalid cleanup limit");
  const rows = await client.query<{id:string;storage_path:string}>(`SELECT t.id,t.storage_path FROM app.handover_gc_tombstones t
    LEFT JOIN LATERAL (SELECT max(attempted_at) AS last_attempt FROM app.handover_gc_attempts WHERE tombstone_id=t.id) a ON true
    ORDER BY a.last_attempt NULLS FIRST,t.recorded_at,t.id LIMIT $1`, [limit]);
  for (const row of rows.rows) {
    if (row.storage_path.includes("/payment-reports/") &&
      (await client.query<{safe:boolean}>("SELECT app.b086_gc_safe($1) safe", [row.storage_path])).rows[0]?.safe !== true) {
      await client.query(`INSERT INTO app.handover_gc_attempts(tombstone_id,outcome) VALUES($1,$2)`, [row.id,'skipped_unsafe']);
      continue;
    }
    let outcome = "delete_accepted";
    try { await (row.storage_path.includes("/payment-reports/") ? deps.screenshot : deps.handover)(row.storage_path); } catch { outcome = "storage_unavailable"; }
    await client.query(`INSERT INTO app.handover_gc_attempts(tombstone_id,outcome) VALUES($1,$2)`, [row.id,outcome]);
  }
  return rows.rowCount ?? 0;
}
