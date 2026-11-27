import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { Client } from "pg";
import nextHeaders from "next/headers";
import { actionPreviewCode } from "./signup-actions";
import { startSignup } from "./signup";

// OQ-15 / PR-070: public preview and signup share failure admission.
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

for (const scenario of ["unknown", "expired", "inactive", "used", "format", "valid", "empty", "read-error", "write-error", "submit-locked", "submit-invalid", "submit-empty", "submit-error"]) {
  test(`OQ-15 ${scenario}`, async () => {
    let failures = 0, partners = 0, counters = 0;
    mock.method(nextHeaders, "headers", async () => new Headers({ "x-real-ip": "192.0.2.16" }));
    mock.method(Client.prototype, "connect", async () => {});
    mock.method(Client.prototype, "end", async () => {});
    mock.method(Client.prototype, "query", async (sql: string, values: unknown[]) => {
      if (sql.includes("portal_invite_attempts")) {
        counters++;
        assert.equal(values[0], "partner-code:192.0.2.16");
        if (scenario === "read-error" || scenario === "submit-error") throw new Error("counter unavailable");
        if (sql.includes("INSERT")) {
          if (scenario === "write-error") throw new Error("counter write unavailable");
          failures++; return { rows: [] };
        }
        return { rows: scenario === "submit-locked" ? [{ locked_until: new Date(Date.now() + 60000) }] : [] };
      }
      if (sql.includes("FROM partner_codes")) {
        partners++;
        if (["unknown", "write-error", "submit-invalid"].includes(scenario)) return { rows: [] };
        return { rows: [{ code: "VALID", partner_name: "Partner", standard_price: 20, pro_price: 30, free_units: 5, trial_months: 3, price_lock_months: 12, active: scenario !== "inactive", expires_at: scenario === "expired" ? new Date(0) : null, uses: scenario === "used" ? 100 : 0, max_uses: 100 }] };
      }
      // Existing confirmed account avoids all signup writes/outbound after code validation.
      if (sql.includes("FROM auth.users u")) return { rows: [{ id: "synthetic", email_confirmed_at: new Date(), has_firm: true }] };
      if (sql.includes("AS ok")) return { rows: [{ ok: false }] };
      if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql) || sql.includes("SELECT crypt")) return { rows: [] };
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    try {
      if (scenario.startsWith("submit-")) {
        const run = () => startSignup({ email: "oq15@example.invalid", password: "Fresh1234", confirm: "Fresh1234", partnerCode: scenario === "submit-empty" ? "" : "VALID", origin: "http://localhost", consent: true, meta: { ip: "192.0.2.16", ua: null } });
        if (scenario === "submit-error") await assert.rejects(run, /counter unavailable/);
        else assert.deepEqual(await run(), { ok: false, error: "duplicate" });
        assert.equal(partners, scenario === "submit-invalid" ? 1 : 0);
        assert.equal(failures, scenario === "submit-invalid" ? 1 : 0);
        if (scenario === "submit-empty") assert.equal(counters, 0);
      } else {
        const result = await actionPreviewCode(scenario === "empty" ? " " : scenario === "format" ? "!" : "VALID");
        assert.equal(result.state, scenario === "valid" ? "valid" : scenario === "empty" ? "empty" : "invalid");
        assert.equal(failures, ["unknown", "expired", "inactive", "used", "format"].includes(scenario) ? 1 : 0);
        if (scenario === "read-error" || scenario === "empty") assert.equal(partners, 0);
        if (scenario === "empty") assert.equal(counters, 0);
      }
    } finally { mock.restoreAll(); }
  });
}

test("OQ-15 shared counter reaches invite limit, expires, and isolates IP/prefix", async () => {
  const { previewPartnerCodeLimited, partnerCodeAttemptKey, PARTNER_CODE_ATTEMPT_LIMIT } = await import("./partner-code-limit");
  const { inviteAttemptLocked } = await import("./portal-invite");
  const { LOCKOUT_MS } = await import("./lockout");
  const rows = new Map<string, { failed_count: number; locked_until: Date | null }>();
  let partnerReads = 0;
  mock.method(Client.prototype, "connect", async () => {});
  mock.method(Client.prototype, "end", async () => {});
  mock.method(Client.prototype, "query", async (sql: string, values: unknown[]) => {
    const key = String(values[0]);
    if (sql.includes("portal_invite_attempts")) {
      if (sql.includes("INSERT")) rows.set(key, { failed_count: Number(values[1]), locked_until: values[2] as Date | null });
      return { rows: rows.has(key) ? [rows.get(key)] : [] };
    }
    assert.ok(sql.includes("FROM partner_codes"));
    partnerReads++;
    return { rows: key === "VALID" ? [{ code: key, active: true, uses: 0, max_uses: 100, expires_at: null }] : [] };
  });
  try {
    assert.equal(partnerCodeAttemptKey(null), "partner-code:unknown");
    assert.equal(partnerCodeAttemptKey("   "), "partner-code:unknown");
    assert.equal(partnerCodeAttemptKey("x".repeat(200)), `partner-code:${"x".repeat(128)}`);
    const before = Date.now();
    for (let i = 0; i < PARTNER_CODE_ATTEMPT_LIMIT; i++) await previewPartnerCodeLimited("NOPE", " 192.0.2.17 ");
    const row = rows.get("partner-code:192.0.2.17")!;
    assert.equal(row.failed_count, PARTNER_CODE_ATTEMPT_LIMIT);
    assert.ok(row.locked_until!.getTime() >= before + LOCKOUT_MS);
    assert.ok(row.locked_until!.getTime() <= Date.now() + LOCKOUT_MS);
    const reads = partnerReads;
    assert.deepEqual(await previewPartnerCodeLimited("VALID", "192.0.2.17"), { state: "invalid", reason: "unknown" });
    assert.equal(partnerReads, reads);
    assert.equal(await inviteAttemptLocked("192.0.2.17"), false);
    assert.equal((await previewPartnerCodeLimited("VALID", "192.0.2.18")).state, "valid");
    assert.equal(rows.has("partner-code:192.0.2.18"), false);
    row.locked_until = new Date(0);
    assert.equal((await previewPartnerCodeLimited("VALID", "192.0.2.17")).state, "valid");
    assert.equal(row.failed_count, PARTNER_CODE_ATTEMPT_LIMIT);
    await previewPartnerCodeLimited("NOPE", "192.0.2.17");
    assert.deepEqual(rows.get("partner-code:192.0.2.17"), { failed_count: 1, locked_until: null });
  } finally { mock.restoreAll(); }
});
