import { readFileSync } from "node:fs";
import type { Client } from "pg";

const PARTS = "20261231235910_report_fee_parts.sql", DAY = "20261231235960_ownership_company_day.sql", READER = "20261231235980_one_report_reader.sql";
const NAME = "20261231235860_deposit_in_owner_report.sql", VOID = "20261231235870_void_deposit_topup.sql",
  SHARE = "20261231235890_deposit_share_after_correction.sql", FEE = "20261231235895_whole_dollar_fee.sql";
const run = (db: Client, folder: string, name: string) => db.query(readFileSync(`${folder}/${name}`, "utf8"));
/** Puts back the functions as they were before MGT-236, for a test of the undo of an earlier migration that changed the same ones. The scripts
 * refuse while anything has counted for an owner or an entry is voided (their own tests are in deposit-in-owner-report.integration.test.ts and
 * void-deposit-topup.integration.test.ts), so the records of this disposable database go first. */
export async function undoOwnerReport(db: Client) {
  for (const table of ["deposit_settlement_topup_voids", "deposit_report_collections", "deposit_report_offsets", "deposit_report_entries"]) {
    await db.query(`ALTER TABLE app.${table} DISABLE TRIGGER USER`);
    await db.query(`DELETE FROM app.${table}`);
    await db.query(`ALTER TABLE app.${table} ENABLE TRIGGER USER`);
  }
  await run(db, "scripts/rollback", READER);
  await run(db, "scripts/rollback", DAY);
  await run(db, "scripts/rollback", PARTS);
  await run(db, "scripts/rollback", SHARE);
  await run(db, "scripts/rollback", VOID);
  await run(db, "scripts/rollback", NAME);
}
export async function redoOwnerReport(db: Client) {
  await run(db, "supabase/migrations", NAME);
  await run(db, "supabase/migrations", VOID);
  await run(db, "supabase/migrations", SHARE);
  await run(db, "supabase/migrations", FEE); // its two functions went with NAME, so there was nothing to undo of it
  await run(db, "supabase/migrations", PARTS);
  await run(db, "supabase/migrations", DAY);
  await run(db, "supabase/migrations", READER);
}
