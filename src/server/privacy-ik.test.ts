import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const sql = readFileSync("supabase/migrations/20261231181500_privacy_ik_contact_audit.sql", "utf8");
const expected = ["id","org_id","user_id","is_owner","is_tenant","is_vendor","preferred_channel","archived_at","created_at","updated_at","phone_e164"];

function fields(variable: string) {
  const declaration = sql.match(new RegExp(`\\b${variable} CONSTANT text\\[\\] := ARRAY\\[([^\\]]+)\\]`));
  assert.ok(declaration);
  return Array.from(declaration[1].matchAll(/'([^']+)'/g), match => match[1]);
}

test("Privacy IK contact projection is closed to sensitive and future fields", () => {
  assert.deepEqual(fields("contact_fields"), expected);
  assert.match(sql, /WHEN key='phone_e164' THEN coalesce\(to_jsonb\(app\.privacy_ik_mask_phone/);
  assert.match(sql, /jsonb_each\(snapshot\)\s+WHERE key=ANY/);
  assert.ok(sql.indexOf("SELECT array_agg(k) INTO cols") < sql.indexOf("o := app.privacy_ik_project_snapshot(o,true)"));
  assert.match(sql, /n := app\.privacy_ik_project_snapshot\(n,true\)/);
  assert.match(sql, /app\.privacy_ik_mask_phone\(h.old_phone\) AS old_masked/);
  assert.match(sql, /app\.privacy_ik_mask_phone\(h.new_phone\) AS new_masked/);
  assert.match(sql, /a.old_row IS DISTINCT FROM app\.privacy_ik_project_snapshot/);
  assert.match(sql, /a.new_row IS DISTINCT FROM app\.privacy_ik_project_snapshot/);
  assert.match(sql, /lower\(TG_OP\)::public.audit_action,o,n,cols/);
});

test("Privacy IK historic LINE projection matches the existing writer allowlist", () => {
  const foundation = readFileSync("supabase/migrations/20261107000000_b033_line_shared_foundation.sql", "utf8");
  const declaration = foundation.match(/fields text\[\]:=ARRAY\[([^\]]+)\]/);
  assert.ok(declaration);
  assert.deepEqual(fields("line_fields"), Array.from(declaration[1].matchAll(/'([^']+)'/g), match => match[1]));
});
