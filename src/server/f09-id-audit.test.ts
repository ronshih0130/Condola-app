import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const migration = readFileSync("supabase/migrations/20261231205000_f09_id_audit_minimize.sql", "utf8");
const cleanup = readFileSync("scripts/f09-id-audit-minimize.sql", "utf8");

test("F09 purge and historical cleanup share a single owner-only audit writer", () => {
  const writer = migration.match(/CREATE FUNCTION app\.f09_minimize_id_audit\([\s\S]*?\$\$;/)?.[0];
  assert.ok(writer, "missing shared F09 writer");
  assert.match(writer, /SECURITY DEFINER SET search_path = pg_catalog, pg_temp/);
  assert.match(writer, /UPDATE public\.audit_log\b/);
  assert.equal(migration.match(/UPDATE public\.audit_log\b/g)?.length, 1);
  assert.match(migration, /REVOKE ALL ON FUNCTION app\.f09_minimize_id_audit\([^;]+FROM PUBLIC, anon, authenticated, service_role/);
  assert.match(migration, /PERFORM app\.f09_minimize_id_audit\(candidate, OLD\.id\)/);
  assert.match(cleanup, /app\.f09_minimize_id_audit\(/);
  assert.doesNotMatch(cleanup, /\bUPDATE\s+(?:public\.)?audit_log\b/i);
});

test("F03 keeps both receipt types and both operations protected after F09", () => {
  const original = readFileSync("supabase/migrations/20261231203000_id_photo_consent_audit.sql", "utf8");
  const trigger = /TRIGGER id_photo_audit_no_change\s+BEFORE[\s\S]*?;/;
  const definition = original.match(trigger)?.[0];
  assert.ok(definition);
  assert.equal(migration.match(trigger)?.[0], definition);
  assert.match(migration, /REVOKE ALL ON (?:TABLE )?app\.f09_audit_minimizations FROM PUBLIC, anon, authenticated, service_role/);
  assert.match(migration, /ALTER TABLE app\.f09_audit_minimizations ENABLE ROW LEVEL SECURITY/);
});
