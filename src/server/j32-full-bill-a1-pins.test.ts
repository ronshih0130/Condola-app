import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";

// MGT-169-AC6 / MGT-170. Pin the scalar planner and every helper whose logic A1
// inlines, including transitive helpers. Both planners still call j32_plan_row.
const reviewed = {
  j32_full_bill_plan: "051e5e54ec8e8c59adaf7df19ab964506180c53be423f7aeed64fa6c80eae3dd",
  read_effective_move_out_notice: "19fd6364a3c9297ddc7b579aa113ebda83df41278095c2c66f76c2844e2b9949",
  j32_postlease_end: "0781f4c55114d368333025f9edf3704001356f78141bca827147b6bf38477bbc",
  j32_postlease_offerable: "7245d200d9e03a867139243845cb98a2f66429dba8df1a0cf9a519b8bb6d6c2e",
  j32_registration_current: "2b7f8c26a23eab02e152b320088c609cba786426cdb998c88ac0515ce2e1b291",
  j32_registration_unbilled: "f41f68a254077ffd98021e06ec4591241c5c2fdb15e8b87d42c3b312482deb17",
  j32_same_electricity_period: "cb8ce5214fb09a2f9fc363b1f31d99a6d61e7f6b6ded7e1cc6fdda88ed94e924",
  j32_allocation_deducted: "f5bd35a5316383e867379c1018cb4b5f202f59d25a36c7e66341220618e748fc",
  j32_electricity_deducted: "59f0c114f331ca19aecec5c2062e645b30541e19553e83b62a4d73e26a9aaff5",
  b011_receipt_total: "d4bb09edfe02aaadf3ae5b5b281ab7990b79e411ffb4b73c3c713ab33f261749",
};

test("A1 pins the exact scalar planner and inlined helper definitions", () => {
  const migrations = new URL("../../supabase/migrations/", import.meta.url);
  const names = Object.keys(reviewed).join("|");
  const ddl = new RegExp(`\\b(CREATE(?:\\s+OR\\s+REPLACE)?|ALTER|DROP)\\s+FUNCTION\\s+(?:IF\\s+EXISTS\\s+)?(?:"?app"?\\s*\\.\\s*)?"?(${names})"?\\s*\\(`, "gi");
  const latest = new Map<string, { file: string; hash?: string }>();
  // Scan future migrations as well as the reviewed source files so a replacement
  // cannot leave the earlier bytes intact and still pass this check.
  for (const file of readdirSync(migrations).filter(file => file.endsWith(".sql")).sort()) {
    const sql = readFileSync(new URL(file, migrations), "utf8");
    for (const match of sql.matchAll(ddl)) {
      const name = match[2].toLowerCase();
      latest.set(name, { file });
      if (!match[1].toUpperCase().startsWith("CREATE")) continue;
      const source = sql.slice(match.index);
      const opening = /^[^;]*?\bAS\s+(\$(?:[A-Za-z_]\w*)?\$)/i.exec(source);
      if (!opening) continue;
      const closing = source.indexOf(opening[1], opening[0].length);
      if (closing === -1) continue;
      const end = closing + opening[1].length;
      const terminator = /^\s*;/.exec(source.slice(end));
      if (!terminator) continue;
      const definition = source.slice(0, end + terminator[0].length);
      latest.set(name, { file, hash: createHash("sha256").update(definition).digest("hex") });
    }
  }
  for (const [name, hash] of Object.entries(reviewed)) {
    const current = latest.get(name);
    assert.equal(current?.hash, hash,
      `update app.j32_full_bill_plans (A1 batch planner) together with app.${name} (${current?.file ?? "definition missing"})`);
  }
});

test("MGT-169-AC6 / MGT-170: refresh A1 fixture statistics before the read-only comparison", () => {
  const source = readFileSync(new URL("./j32-full-bill-a1.integration.test.ts", import.meta.url), "utf8");
  const setup = source.match(/async function compare\([\s\S]*?\breturn\s+snapshot\s*\(/)?.[0] ?? "";
  const targets = setup.match(/^\s*await\s+h\.db\.query\(\s*`ANALYZE\s+([^`]+)`\s*\)/im)?.[1] ?? "";
  const tables = new Set(targets.split(",").map(name => name.trim()));
  for (const table of ["public.leases", "public.units", "public.utility_allocation_lines", "app.j32_electricity_registrations"]) {
    assert.ok(tables.has(table), `A1 missing pre-snapshot statistics for ${table}`);
  }
});
