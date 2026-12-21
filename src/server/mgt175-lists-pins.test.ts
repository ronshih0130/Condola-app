import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("MGT-175 four-list parity refreshes clone statistics after both fixtures and before the first list read", () => {
  const source = readFileSync(new URL("./mgt175-lists.integration.test.ts", import.meta.url), "utf8");
  const body = source.match(/^test\("MGT-175 seeded four-list parity[\s\S]*?^\}\);/m)?.[0] ?? "";
  const fixtures = body.indexOf("const own=await fixture(a),other=await fixture(b);");
  const firstRead = body.search(/\bawait\s+ready\s*\(/);
  assert.ok(fixtures >= 0 && firstRead > fixtures, "MGT-175 fixtures and first read must be identifiable");
  const setup = body.slice(fixtures, firstRead);
  const targets = setup.match(/^\s*await\s+query\(\s*`ANALYZE\s+([^`]+)`\s*\)/im)?.[1] ?? "";
  const tables = new Set(targets.split(",").map(name => name.trim()));
  for (const name of ["properties", "units", "rooms", "leases", "lease_parties", "contacts", "property_owners", "invitations",
    "invoices", "invoice_lines", "payments", "payment_allocations", "organizations", "org_members", "platform_settings"]) {
    assert.ok(tables.has(`public.${name}`), `MGT-175 missing pre-read statistics for public.${name}`);
  }
});
