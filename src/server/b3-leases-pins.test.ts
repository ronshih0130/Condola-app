import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("B-071 / MGT-112 R3-LIST refreshes clone statistics after seeding and before either reader", () => {
  const source = readFileSync(new URL("./b3-leases.integration.test.ts", import.meta.url), "utf8");
  const body = source.match(/^test\("R3-LIST:[\s\S]*?^\}\);/m)?.[0] ?? "";
  const lastLease = body.lastIndexOf("await lease(");
  const firstRead = body.search(/\bawait\s+(?:searchLeases|read)\s*\(/);
  assert.ok(lastLease >= 0 && firstRead > lastLease, "R3-LIST fixture and first read must be identifiable");
  const setup = body.slice(lastLease, firstRead);
  const targets = setup.match(/^\s*await\s+db\.query\(\s*`ANALYZE\s+([^`]+)`\s*\)/im)?.[1] ?? "";
  const tables = new Set(targets.split(",").map(name => name.trim()));
  for (const name of ["leases", "lease_parties", "contacts", "properties", "units", "rooms", "organizations", "org_members", "platform_settings"]) {
    assert.ok(tables.has(`public.${name}`), `R3-LIST missing pre-read statistics for public.${name}`);
  }
});
