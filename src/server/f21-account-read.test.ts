import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
const migration = (file: string) => read("../../supabase/migrations/" + file + ".sql");
const j2 = migration("20261231181000_privacy_j2_payee_audit");
const f21 = migration("20261231214000_f21_audited_account_read");

// These migrations use untagged dollar quotes. pg_proc.prosrc includes both
// boundary newlines, so compare the bytes between the delimiters verbatim.
function body(sql: string, name: string) {
  const definition = sql.split("FUNCTION " + name + "(")[1];
  const source = definition?.split("$$")[1];
  assert.ok(source, name);
  return source;
}

function between(source: string, start: string, end: string) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, start);
  return source.slice(from, to);
}

test("F21 / TEN-06 pins the deployed predecessors, including J2's private gateway and snapshot", () => {
  const preflight = f21.split("END $preflight$")[0];
  const details = migration("20261031100000_payee_details");
  for (const [sql, name] of [
    [j2, "app.m176_gateway"], [j2, "app.m176_gateway_internal"],
    [j2, "app.payee_gateway"], [j2, "app.payee_log_bank_snapshot"],
    [migration("20261227090000_mgt176_payee_s1"), "app.m176_account"],
    [migration("20261031100200_tenant_payee_read"), "public.tenant_payee_account"],
    [migration("20261110210000_b003_payee_protected_nickname_only"), "app.payee_bank_guard"],
    [details, "app.payee_number_sync"], [details, "app.audit_payee_number"],
  ]) {
    const digest = createHash("md5").update(body(sql, name)).digest("hex");
    const pin = preflight.split("p.oid='" + name + "(")[1]?.split("END IF;")[0];
    assert.ok(pin?.includes("IS DISTINCT FROM '" + digest + "'"), name + " predecessor drift");
  }
});

test("F21 / TEN-06 preserves J2's only three access insert sites and one delegation", () => {
  assert.doesNotMatch(f21, /m176_gateway_with_attempt|CREATE (?:OR REPLACE )?FUNCTION app\.(?:m176_gateway|payee_log_bank_snapshot)\(/i);
  const inserts = (sql: string) => sql.match(/INSERT INTO app\.payee_access_log\b[^;]*;/gi) ?? [];
  assert.equal(inserts(j2).length, 3);
  assert.deepEqual(inserts(f21), inserts(j2).map(insert =>
    insert.replace("v_row.account_last5", "v_account->>'account_last5'")));
  for (const [name, start, end] of [
    ["app.m176_gateway_internal", "-- J2: disclosure", "RETURN jsonb_build_object"],
    ["app.payee_gateway", "v_m176:=", "IF v_reason='ok' AND v_data IS NULL"],
  ]) {
    assert.equal(between(body(f21, name), start, end), between(body(j2, name), start, end), name);
  }
  const gateway = body(f21, "app.payee_gateway");
  for (const insert of inserts(gateway)) {
    assert.match(gateway.split(insert)[1], /^\s*IF NOT FOUND THEN RAISE EXCEPTION 'payee access audit unavailable'/);
  }
  assert.doesNotMatch(body(f21, "app.f21_read_account_number"), /\b(INSERT|UPDATE|DELETE)\b/i);
});

test("F21 / MGT-176 display and disclosure paths share the private projection", () => {
  const internal = body(f21, "app.m176_gateway_internal");
  const gateway = body(f21, "app.payee_gateway");
  assert.match(body(f21, "app.m176_account"), /app\.f21_read_account_number\(p_org,p_id,'masked'\)/);
  assert.match(internal, /app\.f21_read_account_number\(p_org,aid,'tenant'\)/);
  const views = Array.from(gateway.matchAll(/app\.f21_read_account_number\(p_org,[^,]+,'(\w+)'\)/g), match => match[1]);
  assert.deepEqual(views, ["cached", "cached", "tenant", "settings", "masked"]);
  assert.doesNotMatch(gateway + internal, /\bb\.account_last5|right\(.*?,\s*5\)/i);
  assert.doesNotMatch(read("./queries.ts"), /\baccount_last5\b/);
});

test("F21 / MGT-04 bounds the mask and checks live settings permission before disclosure", () => {
  assert.match(body(f21, "app.f21_safe_last5"), /right\(digits,least\(5,length\(digits\)\/2\)\)/);
  const reader = body(f21, "app.f21_read_account_number");
  const cached = between(reader, "IF p_view='cached'", "RETURN account;");
  assert.doesNotMatch(cached, /payee_account_numbers/);
  assert.match(cached, /f21_suffix_limit/);
  assert.match(reader, /'account_last5',app\.f21_safe_last5\(n\.account_number\)/);
  const admission = between(body(f21, "app.payee_gateway"), "v_live_org :=", "AND p_op = 'settings' THEN");
  assert.match(admission, /v_role <> 'admin'\s+OR app\.b056_member_paused\(v_live_org,v_actor\)/);
  assert.match(admission, /OR NOT coalesce\('settings.edit'=ANY\(app\.b017_effective\(v_live_org,v_actor\)\),false\)/);
});
