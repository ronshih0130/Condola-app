import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { Client } from "pg";
import nextHeaders from "next/headers";
import { actionPreviewCode } from "./signup-actions";

// OQ-15 / PR-070 red-on-base regression: imports only code that exists on base.
test("OQ-15 locked preview hides a valid code without querying partners", async () => {
  let partners = 0;
  mock.method(nextHeaders, "headers", async () => new Headers({ "x-forwarded-for": " 192.0.2.15, 192.0.2.99", "x-real-ip": "192.0.2.88" }));
  mock.method(Client.prototype, "connect", async () => {});
  mock.method(Client.prototype, "end", async () => {});
  mock.method(Client.prototype, "query", async (sql: string, values: unknown[]) => {
    if (sql.includes("portal_invite_attempts")) {
      assert.equal(values[0], "partner-code:192.0.2.15");
      return { rows: [{ locked_until: new Date(Date.now() + 60_000) }] };
    }
    if (sql.includes("partner_codes")) partners++;
    return { rows: [{ code: "VALID", active: true, uses: 0, max_uses: 100, expires_at: null }] };
  });
  try {
    assert.deepEqual(await actionPreviewCode("VALID"), { state: "invalid", reason: "unknown" });
    assert.equal(partners, 0);
  } finally { mock.restoreAll(); }
});
