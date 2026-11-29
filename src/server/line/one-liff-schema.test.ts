import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
const migration = "supabase/migrations/20261128120000_line_one_liff.sql";
const sql = readFileSync(migration, "utf8");
test("PLT-34-AC4 migration preserves flags, old IDs, CHECK supersets and latest merged SQL bodies", () => {
 assert.doesNotMatch(sql, /(?:UPDATE|INSERT INTO|DELETE FROM)\s+(?:public\.)?platform_settings/i);
 assert.doesNotMatch(sql, /DROP\s+(COLUMN|CONSTRAINT)|SET\s+liff_id_(tenant|owner|vendor)|SET\s+(LOCAL\s+)?ROLE/i);
 const replacements: Record<string, [string,string][]> = {
  b037_prepare: [["ch.liff_id_tenant", "(SELECT cfg.liff_id FROM app.b033_liff_entry_config(p_org,'tenant') cfg)"]],
  b038_repair_context: [["(SELECT CASE r.persona WHEN 'tenant' THEN ch.liff_id_tenant ELSE ch.liff_id_owner END FROM public.line_channels ch WHERE ch.id=v_channel)", "(SELECT cfg.liff_id FROM app.b033_liff_entry_config(p_org,r.persona) cfg)"]],
  b120_deliverable: [["CASE r.persona WHEN 'tenant' THEN ch.liff_id_tenant WHEN 'vendor' THEN ch.liff_id_vendor ELSE ch.liff_id_owner END", "(SELECT cfg.liff_id FROM app.b033_liff_entry_config(p_org,r.persona) cfg)"]],
  b120_context: [["CASE r.persona WHEN 'tenant' THEN ch.liff_id_tenant WHEN 'vendor' THEN ch.liff_id_vendor ELSE ch.liff_id_owner END", "(SELECT cfg.liff_id FROM app.b033_liff_entry_config(p_org,r.persona) cfg)"], ["'liffId',liff,", "'liffId',liff,'liffMode',CASE WHEN app.b033_unified_enabled(p_org) THEN 'unified' ELSE 'legacy' END,"]],
 };
 for (const [name, changes] of Object.entries(replacements)) {
  const pattern = new RegExp(`CREATE(?: OR REPLACE)? FUNCTION app\\.${name}\\([\\s\\S]*?END \\$\\$;`, "i");
  let latest = "";
  for (const file of readdirSync("supabase/migrations").sort().filter(file => file < "20261128120000_line_one_liff.sql")) {
   const match = readFileSync(`supabase/migrations/${file}`, "utf8").match(pattern); if (match) latest = match[0];
  }
  assert.ok(latest, name);
  for (const [before, after] of changes) latest = latest.replaceAll(before, after);
  assert.equal(sql.match(pattern)?.[0], latest.replace(/^CREATE FUNCTION/, "CREATE OR REPLACE FUNCTION"), `${name}: preserve latest authority and business body`);
 }
});
test("PLT-34-AC4 private preference has RLS, no client/service table privileges, narrow service-only gateways", () => {
 assert.match(sql, /ALTER TABLE app\.b033_liff_preferences ENABLE ROW LEVEL SECURITY/);
 assert.match(sql, /REVOKE ALL ON app\.b033_liff_preferences FROM PUBLIC,anon,authenticated,service_role/);
 assert.doesNotMatch(sql, /CREATE POLICY|GRANT .* ON (?:TABLE )?app\.b033_liff_preferences/i);
 for (const signature of ["b033_liff_configure_unified(uuid,text)", "b033_unified_enabled(uuid)", "b033_liff_entry_config(uuid,text)", "b033_liff_bound(uuid,text)", "b033_liff_preference(uuid,text)", "b033_liff_remember(text,uuid,uuid)", "b033_liff_dismiss(text)"]) {
  assert.ok(sql.includes(`REVOKE ALL ON FUNCTION app.${signature} FROM PUBLIC,anon,authenticated`));
  assert.ok(sql.includes(`GRANT EXECUTE ON FUNCTION app.${signature} TO service_role`));
  assert.ok(readFileSync("scripts/check-function-privileges.sh", "utf8").includes(`app.${signature}`));
  assert.ok(readFileSync("supabase/rpc-allowlist.txt", "utf8").includes(`# service-only: app.${signature}`));
 }
});
