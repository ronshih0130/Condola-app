import { readFileSync } from "node:fs";
import type { Client } from "pg";

const NAME = "20261231235860_deposit_in_owner_report.sql";
/** Puts back the functions as they were before MGT-236, for a test of the undo of an earlier migration that changed the same ones. The script
 * refuses while anything has counted for an owner (its own test is in deposit-in-owner-report.integration.test.ts), so the records of this
 * disposable database go first. */
export async function undoOwnerReport(db: Client) {
  for (const table of ["deposit_report_collections", "deposit_report_offsets", "deposit_report_entries"]) {
    await db.query(`ALTER TABLE app.${table} DISABLE TRIGGER USER`);
    await db.query(`DELETE FROM app.${table}`);
    await db.query(`ALTER TABLE app.${table} ENABLE TRIGGER USER`);
  }
  await db.query(readFileSync(`scripts/rollback/${NAME}`, "utf8"));
}
export const redoOwnerReport = (db: Client) => db.query(readFileSync(`supabase/migrations/${NAME}`, "utf8"));
