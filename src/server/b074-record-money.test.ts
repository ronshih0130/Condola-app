import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { RECORD_MONEY_CHOICES_SQL } from "./b074-record-money";

const MIGRATION = "supabase/migrations/20261231233000_b074_can_record_money.sql";

// MGT-143-AC4 / MGT-176-AC1 (CoS 12/21): the list asks the writer's own decision, per lease, as the signed-in role.
test("record-money filters each lease through app.b074_can_record_money", () => {
  // Spec-Change: MGT-157-AC14 lists leases that have ended or were terminated too, while a balance is open.
  assert.match(RECORD_MONEY_CHOICES_SQL, /WHERE l\.org_id = \$1 AND l\.status IN \('active', 'ended', 'terminated'\) AND inv\.balance > 0\s+AND app\.b074_can_record_money\(l\.org_id, l\.id\)\s+ORDER BY/);
  assert.doesNotMatch(RECORD_MONEY_CHOICES_SQL, /\bgates\b|mgt176_payee_s1|payment_results_v2|g\.m176|ELSE true/);
  assert.doesNotMatch(RECORD_MONEY_CHOICES_SQL, /SET (?:LOCAL )?ROLE|app\.b010_lease_collectors|app\.m176_\w+\(/i);
  assert.doesNotMatch(RECORD_MONEY_CHOICES_SQL, /^\s*WITH\b/);
});

test("the record-money decision migration adds one definer boolean with a pinned path and narrow grants", () => {
  const sql = readFileSync(MIGRATION, "utf8");
  const code = sql.replace(/--[^\n]*/g, "");
  assert.deepEqual([...code.matchAll(/CREATE (?:OR REPLACE )?FUNCTION\s+([\w.]+)/g)].map(m => m[1]), ["app.b074_can_record_money"]);
  assert.match(code, /CREATE FUNCTION app\.b074_can_record_money\(p_org uuid, p_lease uuid\) RETURNS boolean\s+LANGUAGE sql STABLE SECURITY DEFINER\s+SET search_path = pg_catalog, public, app\s+AS \$\$/);
  assert.match(code, /REVOKE ALL ON FUNCTION app\.b074_can_record_money\(uuid, uuid\) FROM PUBLIC, anon;/);
  assert.match(code, /GRANT EXECUTE ON FUNCTION app\.b074_can_record_money\(uuid, uuid\) TO authenticated, service_role;/);
  assert.deepEqual(code.match(/\b(?:GRANT|REVOKE)\b[^;]+/g), [
    "REVOKE ALL ON FUNCTION app.b074_can_record_money(uuid, uuid) FROM PUBLIC, anon",
    "GRANT EXECUTE ON FUNCTION app.b074_can_record_money(uuid, uuid) TO authenticated, service_role",
  ]);
  // Expand only: no trigger, table, policy or other function changes; read only.
  assert.doesNotMatch(code, /\b(?:ALTER|DROP|TRIGGER|POLICY|INSERT|UPDATE|DELETE|TRUNCATE|EXECUTE format)\b/i);
  assert.match(code, /app\.has_role\(p_org, ARRAY\['admin', 'manager', 'accountant'\]::public\.org_role\[\]\)/);
  assert.match(code, /WHERE l\.org_id = p_org AND l\.id = p_lease/);
  assert.match(code, /\), false\)\s+\$\$;/);
});
