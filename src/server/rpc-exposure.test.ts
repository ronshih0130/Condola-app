import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

function read(file: string) {
  return readFileSync(file, "utf8");
}

test("B-104 helpers are app-only service gateways, absent from the RPC allowlist", () => {
  const sql = read("supabase/migrations/20261115160000_b104_vendor_b013_read_helpers.sql");
  assert.doesNotMatch(sql, /CREATE (?:OR REPLACE )?FUNCTION public\./);
  const compact = sql.replace(/\s+/g, "");
  for (const signature of [
    "b104_current_repair_version(uuid,uuid)", "b104_vendor_command_exists(uuid,uuid,uuid)",
    "b104_vendor_latest_event(uuid,uuid,uuid,uuid)",
  ]) {
    assert.ok(compact.includes(`REVOKEEXECUTEONFUNCTIONapp.${signature}FROMPUBLIC,anon,authenticated;`));
    assert.ok(compact.includes(`GRANTEXECUTEONFUNCTIONapp.${signature}TOservice_role;`));
    assert.ok(!read("supabase/rpc-allowlist.txt").includes(signature.split("(")[0]));
    assert.ok(read("scripts/check-function-privileges.sh").includes(`app.${signature}`));
  }
});

function walkSources(dir: string): string {
  const chunks: string[] = [];
  function walk(current: string) {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx|js|mjs)$/.test(entry.name)) chunks.push(read(full));
    }
  }
  walk(dir);
  return chunks.join("\n");
}

function resolveImport(fromFile: string, spec: string): string | null {
  const base = spec.startsWith("@/")
    ? path.join("src", spec.slice(2))
    : spec.startsWith(".")
      ? path.resolve(path.dirname(fromFile), spec)
      : null;
  if (!base) return null;
  const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, path.join(base, "index.ts"), path.join(base, "index.tsx")];
  return candidates.find((candidate) => {
    try {
      return readFileSync(candidate, "utf8") !== undefined;
    } catch {
      return false;
    }
  }) ?? null;
}

function clientGraph(): string[] {
  const files: string[] = [];
  function walk(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry.name)) files.push(full);
    }
  }
  walk("src");
  const seen = new Set<string>();
  const queue = files.filter((file) => read(file).startsWith('"use client"') || read(file).startsWith("'use client'"));
  const bundled: string[] = [];
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = read(file);
    if (source.startsWith('"use server"') || source.startsWith("'use server'")) continue;
    bundled.push(file);
    // Whole-statement `import type` / `export type` is erased at compile time and never reaches the
    // browser bundle, so it is not followed; every other import/export (incl. mixed `{ type X, y }`) is.
    for (const match of source.matchAll(/(?:^|[;\n])\s*(import|export)(\s+type)?\b[^;]*?\bfrom\s+["']([^"']+)["']/g)) {
      if (match[2]) continue;
      const next = resolveImport(file, match[3]);
      if (next) queue.push(next);
    }
  }
  return bundled;
}

test("the browser bundle has no Supabase client or RPC URL", () => {
  assert.doesNotMatch(read("package.json"), /@supabase\//);
  const bundled = clientGraph();
  assert.ok(bundled.some((file) => file.endsWith("auth-hash.tsx")));
  const joined = bundled.map((file) => read(file)).join("\n");
  assert.doesNotMatch(joined, /NEXT_PUBLIC_SUPABASE/);
  assert.doesNotMatch(joined, /SUPABASE_ANON_KEY/);
  assert.doesNotMatch(joined, /SUPABASE_SERVICE_ROLE_KEY/);
  assert.doesNotMatch(joined, /createClient\s*\(/);
  assert.doesNotMatch(joined, /\/rest\/v1\/rpc/);
  assert.doesNotMatch(joined, /@supabase\//);
  assert.doesNotMatch(walkSources("src/app"), /rest\/v1\/rpc/);
});

test("the session cookie is an app token and tx pins app.active_org_id before SET ROLE", () => {
  const auth = read("src/server/auth.ts");
  assert.match(read("src/lib/cookie-names.ts"), /SESSION_COOKIE = "condola_session"/);
  assert.match(auth, /name: cookieName\(SESSION_COOKIE\)/);
  assert.match(auth, /randomBytes\(32\)/);
  const db = read("src/server/db.ts");
  const pin = db.indexOf("set_config('app.active_org_id'");
  const role = db.indexOf("SET LOCAL ROLE authenticated");
  assert.ok(pin > 0 && pin < role);
  assert.match(db, /SET LOCAL ROLE service_role/);
});

test("PR-015 two owner reader replacements stay private to app and service_role", () => {
  const sql = read("supabase/migrations/20261115130000_b013_current_owner_authority.sql");
  assert.doesNotMatch(sql, /CREATE (?:OR REPLACE )?FUNCTION public\./);
  const signatures = [
    "b013_owner_pending(uuid,uuid,text,uuid)",
    "b013_owner_history(uuid,uuid,text,uuid,uuid)",
  ];
  assert.deepEqual([...sql.matchAll(/CREATE OR REPLACE FUNCTION app\.(\w+)/g)].map(match => match[1]),
    signatures.map(signature => signature.split("(")[0]));
  assert.doesNotMatch(sql, /CURRENT_DATE/i);
  assert.doesNotMatch(sql, /app\.b013_decide_estimate/);
  const compact = sql.replace(/\s+/g, "");
  for (const signature of signatures) {
    assert.ok(compact.includes(`REVOKEALLONFUNCTIONapp.${signature}FROMPUBLIC,anon,authenticated,service_role;`));
    assert.ok(compact.includes(`GRANTEXECUTEONFUNCTIONapp.${signature}TOservice_role;`));
    assert.ok(!read("supabase/rpc-allowlist.txt").includes(signature.split("(")[0]));
  }
});

test("the lock migration checks caller org and revokes the country trigger", () => {
  const sql = read("supabase/migrations/20261030100000_lock_public_function_execute.sql");
  assert.match(sql, /app\.active_org_id/);
  assert.match(sql, /current_user = 'authenticated'/);
  assert.match(sql, /transaction org mismatch/);
  assert.match(sql, /invoice org mismatch/);
  assert.match(sql, /public\.fn_org_country_setting\(\)/);
  assert.match(sql, /REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated/);
  assert.doesNotMatch(sql, /REVOKE EXECUTE ON FUNCTION public\.post_reversal\(uuid, text\)/);
  assert.match(sql, /REVOKE EXECUTE ON FUNCTION public\.post_reversal\(uuid, text, uuid\) FROM PUBLIC, anon/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.post_reversal\(uuid, text, uuid\) TO authenticated, service_role/);
  assert.match(sql, /REVOKE EXECUTE ON FUNCTION public\.utility_runs_fill_unit_id\(\) FROM PUBLIC, anon, authenticated/);
  assert.match(sql, /REVOKE EXECUTE ON FUNCTION public\.utility_runs_reuse_open_period\(\) FROM PUBLIC, anon, authenticated/);
  assert.match(sql, /REVOKE EXECUTE ON FUNCTION app\.audit_event\(uuid, text, jsonb\) FROM PUBLIC, anon/);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION app\.audit_event\(uuid, text, jsonb\) TO authenticated/);
  assert.doesNotMatch(sql, /REVOKE EXECUTE ON FUNCTION public\.fn_invoice_recalc/);
  assert.doesNotMatch(sql, /REVOKE EXECUTE ON FUNCTION public\.line_lease_picker/);
  assert.doesNotMatch(sql, /REVOKE EXECUTE ON FUNCTION public\.condola_property_address_key/);
  assert.match(sql, /ALTER FUNCTION public\.condola_property_address_key\(text\) SET search_path = pg_catalog/);
  assert.match(sql, /sort before this one, so the\n-- REVOKEs apply and do not NOTICE-skip/);
});

test("B3b exact signatures are inventoried without authenticated RPC permission", () => {
  const allow = read("supabase/rpc-allowlist.txt");
  for (const signature of ["app.b3_staff_repair_turns(uuid,uuid,text,uuid,uuid,uuid,text,jsonb,integer)", "app.b3_vendor_repair_turn(text)"]) {
    assert.ok(allow.includes(`# service-only: ${signature}`));
    assert.ok(!allow.split("\n").filter(line => !line.startsWith("#")).includes(signature));
  }
  assert.doesNotMatch(read("supabase/migrations/20261115170100_b3_staff_repair_turns.sql"), /CREATE FUNCTION public\./);
  assert.doesNotMatch(read("supabase/migrations/20261231234500_b3_vendor_direct_decline.sql"), /CREATE (?:OR REPLACE )?FUNCTION public\./i);
  assert.doesNotMatch(read("supabase/migrations/20261115170200_b3_vendor_repair_turn.sql"), /CREATE FUNCTION public\./);
});

test("B-093 owner gateways are inventoried service-only, never authenticated RPC", () => {
  const allow = read("supabase/rpc-allowlist.txt");
  for (const signature of ["app.b093_owner_decided(uuid,uuid,text,uuid,jsonb,integer)", "app.b093_owner_decided_ticket(uuid,uuid,text,uuid,uuid)"]) {
    assert.ok(allow.includes(`# service-only: ${signature}`));
    assert.ok(!allow.split("\n").filter(line => !line.startsWith("#")).some(line => line.includes("b093_")));
  }
  assert.doesNotMatch(read("supabase/migrations/20261115200000_b093_owner_decided.sql"), /FUNCTION public\./);
});

test("MF-3 top-up gateways are inventoried service-only, never authenticated RPC", () => {
  const allow = read("supabase/rpc-allowlist.txt");
  for (const signature of ["app.mf3_topup_record(uuid,uuid,text,uuid,uuid,uuid,uuid,bigint,date,text)", "app.mf3_topup_view(uuid,uuid,text,uuid,text,uuid)"]) {
    assert.ok(allow.includes(`# service-only: ${signature}`));
    assert.ok(!allow.split("\n").filter(line => !line.startsWith("#")).some(line => line.includes("mf3_")));
  }
  assert.doesNotMatch(read("supabase/migrations/20261116140000_mf3_deposit_topup.sql"), /FUNCTION public\./);
});

test("B-063 vendor workbench gateway is inventoried service-only, never authenticated RPC", () => {
  const allow = read("supabase/rpc-allowlist.txt");
  assert.ok(allow.includes("# service-only: app.b063_vendor_workbench(text,uuid)"));
  assert.ok(!allow.split("\n").filter(line => !line.startsWith("#")).some(line => line.includes("b063_")));
  assert.doesNotMatch(read("supabase/migrations/20261116100000_b063_vendor_workbench.sql"), /FUNCTION public\./);
});

test("B-109 shared-meter gateways are inventoried service-only, never authenticated RPC", () => {
  const allow = read("supabase/rpc-allowlist.txt");
  for (const signature of ["app.b109_shared_meter_save(uuid,uuid,text,uuid,uuid,uuid,uuid[],text,numeric)", "app.b109_shared_meter_view(uuid,uuid,text,uuid,uuid)",
    "app.b109_shared_meter_split(uuid,uuid,text,uuid,uuid,date,numeric,bigint)"]) assert.ok(allow.includes(`# service-only: ${signature}`), signature);
  assert.ok(!allow.split("\n").filter(line => !line.startsWith("#")).some(line => line.includes("b109_")));
  assert.doesNotMatch(read("supabase/migrations/20261116180000_b109_shared_meter.sql"), /FUNCTION public\./);
});

test("B-076a phone-history reader is inventoried service-only, never authenticated RPC", () => {
  const allow = read("supabase/rpc-allowlist.txt");
  assert.ok(allow.includes("# service-only: app.b076a_phone_history(uuid,uuid,text,uuid,uuid,bigint,integer)"));
  assert.ok(!allow.split("\n").filter(line => !line.startsWith("#")).some(line => line.includes("b076a_")));
  assert.doesNotMatch(read("supabase/migrations/20261116170000_b076a_phone_history.sql"), /FUNCTION public\./);
});

test("B-076 S3 record-history reader is inventoried service-only, never authenticated RPC", () => {
  const allow = read("supabase/rpc-allowlist.txt");
  assert.ok(allow.includes("# service-only: app.b076_record_history(uuid,uuid,text,uuid,text,uuid,bigint,integer)"));
  assert.ok(!allow.split("\n").filter(line => !line.startsWith("#")).some(line => line.includes("b076_")));
  assert.doesNotMatch(read("supabase/migrations/20261122100000_b076_record_history.sql"), /FUNCTION public\./);
});

test("B-094 owner-renewal gateways are inventoried service-only, never authenticated RPC", () => {
  const allow = read("supabase/rpc-allowlist.txt");
  for (const signature of ["app.b094_owner_renewal_home(uuid,uuid,text,uuid)", "app.b094_owner_renewal_answer(uuid,uuid,text,uuid,uuid,uuid,integer,text)", "app.b094_owner_renewal_answer(uuid,uuid,text,uuid,uuid,uuid,integer,integer,text)"])
    assert.ok(allow.includes(`# service-only: ${signature}`), signature);
  assert.ok(!allow.split("\n").filter(line => !line.startsWith("#")).some(line => line.includes("b094_")));
  assert.doesNotMatch(read("supabase/migrations/20261211090000_b094_owner_renewal.sql"), /FUNCTION public\./);
  assert.doesNotMatch(read("supabase/migrations/20261219090000_b094_owner_renewal_r2.sql"), /FUNCTION public\./);
});

test("B-109b functions are inventoried service-only, never authenticated RPC", () => {
  const allow = read("supabase/rpc-allowlist.txt");
  for (const signature of ["app.b109_split_shares(jsonb,bigint,bigint)", "app.b109b_run_config(uuid,uuid,text,uuid,uuid,date,date)"])
    assert.ok(allow.includes(`# service-only: ${signature}`), signature);
  assert.ok(!allow.split("\n").filter(line => !line.startsWith("#")).some(line => line.includes("b109b_") || line.includes("b109_split")));
  assert.doesNotMatch(read("supabase/migrations/20261116230000_b109b_shared_meter_bills.sql"), /FUNCTION public\./);
});

test("B-091 owner-rule gateways are inventoried service-only, never authenticated RPC", () => {
  const allow = read("supabase/rpc-allowlist.txt");
  for (const signature of ["app.b091_owner_rule_set(uuid,uuid,text,uuid,uuid,text,integer,text)", "app.b091_owner_rule_view(uuid,uuid,text,uuid)",
    "app.b091_staff_rule_changes(uuid,uuid,text,uuid,uuid,bigint,integer)"]) assert.ok(allow.includes(`# service-only: ${signature}`), signature);
  assert.ok(!allow.split("\n").filter(line => !line.startsWith("#")).some(line => line.includes("b091_")));
  assert.doesNotMatch(read("supabase/migrations/20261116240000_b091_owner_rules.sql"), /FUNCTION public\./);
});

test("J3.2 complete-bill read gateway is inventoried service-only, never authenticated RPC", () => {
  const allow = read("supabase/rpc-allowlist.txt");
  assert.ok(allow.includes("# service-only: app.j32_full_bill_preview(uuid,uuid,text,uuid,date)"));
  assert.ok(!allow.split("\n").filter(line => !line.startsWith("#")).some(line => line.includes("j32_")));
  assert.doesNotMatch(read("supabase/migrations/20261212090000_j32_full_bill_plan.sql"), /FUNCTION public\./);
});

test("J3.2 complete-bill issue command is inventoried service-only, never authenticated RPC", () => {
  const allow = read("supabase/rpc-allowlist.txt");
  assert.ok(allow.includes("# service-only: app.j32_full_bill_issue(uuid,uuid,text,uuid,uuid,uuid,date,text)"));
  assert.doesNotMatch(read("supabase/migrations/20261212100000_j32_full_bill_issue.sql"), /FUNCTION public\./);
});

test("J3.2 electricity registration gateway is inventoried service-only, never authenticated RPC", () => {
  const allow = read("supabase/rpc-allowlist.txt");
  assert.ok(allow.includes("# service-only: app.j32_electricity_sync(uuid,uuid,text,uuid,uuid,text)"));
  assert.doesNotMatch(read("supabase/migrations/20261212110000_j32_electricity_registration.sql"), /FUNCTION public\./);
});

test("MGT-136-AC1: bill history marks are inventoried service-only, never authenticated RPC", () => {
  const allow = read("supabase/rpc-allowlist.txt");
  const signature = "app.j32_bill_history_marks(uuid,uuid,text,uuid,uuid[])";
  assert.ok(allow.includes(`# service-only: ${signature}`));
  assert.ok(!allow.split("\n").filter(line => !line.startsWith("#")).some(line => line.includes(signature)));
  const sql = read("supabase/migrations/20261215100000_j32_bill_history.sql");
  assert.doesNotMatch(sql, /FUNCTION public\./);
  assert.ok(sql.includes(`REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC,anon,authenticated`));
  assert.ok(sql.includes(`GRANT EXECUTE ON FUNCTION ${signature} TO service_role`));
});

test("MGT-174-AC2 room resend replaces only the existing private app claim", () => {
  const sql = read("supabase/migrations/20261220090000_mgt172_room_resend.sql");
  assert.deepEqual([...sql.matchAll(/CREATE (?:OR REPLACE )?FUNCTION (\w+\.\w+)/g)].map(m => m[1]), ["app.b005_resend_claim"]);
  assert.doesNotMatch(read("supabase/rpc-allowlist.txt"), /b005_resend_claim/);
});

test("MGT-185a AC12 no hold function is exposed over RPC", () => {
  const sql = read("supabase/migrations/20261231234960_mgt185a_deposit_hold.sql");
  assert.doesNotMatch(sql, /FUNCTION public\./i);
  assert.doesNotMatch(read("supabase/rpc-allowlist.txt"), /mgt185a_/i);
  assert.doesNotMatch(sql, /GRANT\s+EXECUTE/i);
  for (const name of ["enabled", "bill", "unanswered", "due", "evidence"]) assert.ok(sql.includes("CREATE FUNCTION app.mgt185a_" + name + "("));
});
