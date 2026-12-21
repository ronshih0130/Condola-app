import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { classifyMigration, commentOnly } from "./migration-classification.mjs";

// Exercise the real manifest generator without ever connecting to a database.
test("migration manifest includes every changed SQL file and classifies unsafe changes", () => {
  const tmp = mkdtempSync(path.join(tmpdir(), "condola-manifest-"));
  try {
    const stub = path.join(tmp, "psql");
    writeFileSync(stub, "#!/bin/sh\nexit 1\n");
    chmodSync(stub, 0o755);
    const env = { ...process.env, PATH: `${tmp}:${process.env.PATH}` };
    delete env.DATABASE_URL;
    const out = path.join(tmp, "artifact");
    execFileSync(process.execPath, ["scripts/write-pr-migrations.mjs", out], { env, stdio: "pipe" });
    const manifest = readFileSync(path.join(out, "MANIFEST.md"), "utf8");
    const changed = execFileSync("git", ["diff", "--name-only", "2bedb895306726310252aac26f742baeaa6f3ea9", "HEAD", "--", "supabase/migrations"], { encoding: "utf8" })
      .split("\n").filter((file) => file.endsWith(".sql")).map((file) => path.basename(file));
    const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard", "--", "supabase/migrations"], { encoding: "utf8" })
      .split("\n").filter((file) => file.endsWith(".sql")).map((file) => path.basename(file));
    const expected = [...new Set([...changed, ...untracked])];
    const recorded = [...manifest.matchAll(/^\| ([^|]+\.sql) \|/gm)].map((match) => match[1]);
    assert.deepEqual([...recorded].sort(), [...expected].sort());
    assert.match(manifest, /^\| 20261231100000_calc_s1_statement_offsets\.sql \| A \| no \|/m);
    assert.match(manifest, /^\| 20261231110000_calc_s1_payment_allocations_invoice_idx\.sql \| A \| yes \|/m);
    assert.match(manifest, /^\| 20261231212000_applicant_retention_purge\.sql \| A \| no \|.*Ron migration GO/m);
    const copied = readdirSync(out).filter((name) => name.endsWith(".sql"));
    assert.deepEqual([...copied].sort(), [...expected].sort());
    for (const file of ["20261030150400_ticket_job_type_reserve.sql", "20261030150500_revoke_public_function_execute.sql", "20261030151200_id_purge_dry_run_guard.sql", "20261030151500_paper_lease_versions.sql", "20261031100201_b001_esign_internal_helpers.sql"]) {
      assert.match(manifest, new RegExp(`\\| ${file.replaceAll(".", "\\.")} \\| A \\| no \\|`));
    }
    // F14 / RULES.md rule 12: privileged functions and EXECUTE changes need Ron GO.
    const f14 = manifest.split("\n").find(line => line.startsWith("| 20261231213000_f14_line_event_allowlist.sql |"));
    assert.ok(f14);
    assert.match(f14, /\| A \| no \|/);
    assert.match(f14, /f14_suppress_line_claim/);
    assert.match(f14, /f14_email_fallback_scope/);
    assert.match(f14, /Ron migration GO/);
    // MGT-131-AC9 / TEN-57-AC8: new grants and constraints are not add-only.
    const r34 = manifest.split("\n").find(line => line.startsWith("| 20261127190000_mgt131_handover_schedule.sql |"));
    assert.ok(r34);
    assert.match(r34, /\| A \| no \|/);
    assert.match(r34, /renewal_drafted still missing/);
    // TEN-57 r3.1 shared planned notices: private constraints and grants are not add-only.
    const b089 = manifest.split("\n").find(line => line.startsWith("| 20261127130000_b089_tenant_intent.sql |"));
    assert.ok(b089);
    assert.match(b089, /\| A \| no \|/);
    assert.match(b089, /No actual move-out write-through/);
    const r3mo = manifest.split("\n").find(line => line.startsWith("| 20261127220000_b011_r3mo_cancel_and_refund_proof.sql |"));
    assert.ok(r3mo);
    assert.match(r3mo, /\| A \| no \|/);
    assert.match(r3mo, /MGT-168-AC5\/AC6/);
    // B-041 S-a1 / PLT-34: inert DDL still contains constraints and revokes.
    const b041 = manifest.split("\n").find(line => line.startsWith("| 20261127090000_b041_sa1_foundation.sql |"));
    assert.ok(b041);
    assert.match(b041, /\| A \| no \|/);
    assert.match(b041, /No functions, triggers, inserts, grants, flag rows/);
    // B-041 S-a2.1 / MGT-154-AC5: a new trigger changing existing writer locking is not add-only.
    const sa2 = manifest.split("\n").find(line => line.startsWith("| 20261130090000_b041_sa2_member_status_cleanup.sql |"));
    assert.ok(sa2);
    assert.match(sa2, /\| A \| no \|/);
    assert.match(sa2, /BEFORE UPDATE OF status trigger on public\.org_members that changes existing writer locking/);
    assert.match(sa2, /No flag, data or outbound change/);
    // B-041 S-a2.3: rewritten LINE gateway bodies and a new trigger on an existing table are not add-only.
    const sa23 = manifest.split("\n").find(line => line.startsWith("| 20261130110000_b041_sa2_3_line_writer_locks.sql |"));
    assert.ok(sa23);
    assert.match(sa23, /\| A \| no \|/);
    assert.match(sa23, /retiring the seed 33 channel\+hash and seed 101 hash keys/);
    assert.match(sa23, /with no owner rows every result is unchanged/);
    // B-041 S-a2.5: lineage guards on existing tables and two redefinitions are not add-only.
    const sa25 = manifest.split("\n").find(line => line.startsWith("| 20261201090000_b041_sa2_5_lineage.sql |"));
    assert.ok(sa25);
    assert.match(sa25, /\| A \| no \|/);
    assert.match(sa25, /app\.line_session_lineage_guard/);
    assert.match(sa25, /with no owner rows \(owner adoption OFF everywhere\) every existing LINE and Email result is unchanged/i);
    // B-135 option (c): the CHECK and two writer redefinitions are not add-only.
    const b135 = manifest.split("\n").find(line => line.startsWith("| 20261202090000_b135_deposit_custodian.sql |"));
    assert.ok(b135);
    assert.match(b135, /\| A \| no \|/);
    assert.match(b135, /no default or backfill/);
    assert.match(b135, /app\.b011_receipt_write and app\.b011_receipt_void/);
    // B-041 S-a2.4: shadow-mode read-only accessors; new EXECUTE grants are not add-only.
    const sa24 = manifest.split("\n").find(line => line.startsWith("| 20261130140000_b041_sa2_4_session_context.sql |"));
    assert.ok(sa24);
    assert.match(sa24, /\| A \| no \|/);
    assert.match(sa24, /app\.b041_session_context \(authenticated and service_role EXECUTE; PUBLIC and anon revoked\)/);
    assert.match(sa24, /no authorization result changes/);
    // B-041 S-a2.2: inert, but new grants, flag rows and write guards are not add-only.
    const sa22 = manifest.split("\n").find(line => line.startsWith("| 20261130100000_b041_sa2_2_primitives.sql |"));
    assert.ok(sa22);
    assert.match(sa22, /\| A \| no \|/);
    assert.match(sa22, /app\.require_active_line_owner \(defined, not called\)/);
    assert.match(sa22, /No caller, existing-function, existing-row or outbound change/);
    assert.match(manifest, /20261127100000_b011_mgt110_receipts\.sql \| A \| no \|/);
    assert.match(manifest, /20261127200000_b011_receipt_record_stale\.sql \| A \| no \|/);
    const b030 = manifest.split("\n").find(line => line.startsWith("| 20261107070000_b030_usage_subscription_state.sql |"));
    assert.ok(b030);
    assert.match(b030, /\| A \| no \|/);
    assert.match(b030, /constraints/);
    assert.match(b030, /revokes/);
    assert.match(b030, /grants role-specific gateway EXECUTE/);
    assert.match(b030, /assignment trigger/);
    const b104 = manifest.split("\n").find(line => line.startsWith("| 20261115160000_b104_vendor_b013_read_helpers.sql |"));
    assert.ok(b104);
    assert.match(b104, /\| A \| yes \|/);
    assert.match(b104, /ACLs apply only to these new functions/);
    const p015 = manifest.split("\n").find(line => line.startsWith("| 20261115130000_b013_current_owner_authority.sql |"));
    assert.ok(p015);
    assert.match(p015, /\| A \| no \|/);
    assert.match(p015, /PR-015 \/ B-080 Tier 2/);
    assert.match(p015, /only the two readers app\.b013_owner_pending and app\.b013_owner_history/);
    assert.match(p015, /org-local date property-owner authority predicate/);
    assert.match(p015, /Leaves app\.b013_decide_estimate unchanged/);
    assert.doesNotMatch(p015, /CURRENT_DATE/i);
    const p015Sql = readFileSync(path.join(out, "20261115130000_b013_current_owner_authority.sql"), "utf8");
    assert.deepEqual([...p015Sql.matchAll(/CREATE OR REPLACE FUNCTION app\.(\w+)/g)].map(match => match[1]),
      ["b013_owner_pending", "b013_owner_history"]);
    assert.doesNotMatch(p015Sql, /CURRENT_DATE/i);
    assert.match(manifest, /20261025120000_id_consent_notice\.sql \| A \| yes \|/);
    assert.match(readFileSync(path.join(out, "PERMISSIONS.md"), "utf8"), /Live database check was not run/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});


test("historical migration changes examine additions and deletions before classification", () => {
  const header = "diff --git a/m.sql b/m.sql\n--- a/m.sql\n+++ b/m.sql\n@@ -1,2 +1,2 @@\n";
  const comments = `${header}--- old comment\n+-- new comment\n-\n+\n`;
  assert.equal(commentOnly(comments), true);
  assert.equal(classifyMigration("M", comments, undefined).addOnly, true);
  assert.equal(classifyMigration("R", comments, undefined).addOnly, true);
  const removedDdl = `${header}-ALTER TABLE t ADD COLUMN x text;\n+-- removed old DDL\n`;
  assert.equal(commentOnly(removedDdl), false);
  assert.throws(() => classifyMigration("M", removedDdl, { addOnly: true, reason: "old added classification" }), /explicit re-review/);
  assert.throws(() => classifyMigration("R", removedDdl, { addOnly: true }), /explicit re-review/);
  assert.throws(() => classifyMigration("M", "", { addOnly: true }), /explicit re-review/);
  assert.throws(() => classifyMigration("A", "", undefined), /no add-only classification/);
  assert.throws(() => classifyMigration("D", "", { addOnly: true }), /no add-only classification/);
});

test("B-005 S4a admission gate and privileges are not add-only",()=>{
  const source=readFileSync("scripts/write-pr-migrations.mjs","utf8");
  assert.match(source,/"supabase\/migrations\/20261127180000_b005_s4a_signup.sql": \{\s+addOnly: false/);
});

test("APPLICANT retention migration requires Ron's migration GO", () => {
  const source = readFileSync("scripts/write-pr-migrations.mjs", "utf8");
  assert.match(source, /"supabase\/migrations\/20261231212000_applicant_retention_purge.sql": \{\s+addOnly: false,\s+reason: "[^"]*Ron migration GO/);
});
