import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { lineSwitchOn, transactionSettings } from "./tx-settings";

const on = { LINE_PLATFORM_ENABLED: "true", B137_LINE_PUSH_ENABLED: "true", LINE_LIVE_TRANSPORT: "true" };

test("PLT-55 F8 the app says its LINE switch: only three times exactly true is on", () => {
  assert.equal(lineSwitchOn(on), true);
  for (const key of Object.keys(on)) for (const value of [undefined, "", "false", "TRUE", "1", "on"]) {
    assert.equal(lineSwitchOn({ ...on, [key]: value }), false, `${key}=${value}`);
  }
  // A missing link address, limit or guard isn't a switch (D9).
  assert.equal(lineSwitchOn({ ...on, LINE_PUSH_MONTHLY_LIMIT: undefined, LINE_PUSH_QUOTA_GUARD: "false" }), true);
});

test("PLT-55 F8 only fixed words reach the SQL", () => {
  assert.equal(transactionSettings({ ...on, BRAND_V2: "true" }), "set_config('app.b120_env_v2', 'true', true), set_config('app.line_switch', 'on', true)");
  assert.equal(transactionSettings({ LINE_PLATFORM_ENABLED: "true'); DROP TABLE x;--", BRAND_V2: "'" }),
    "set_config('app.b120_env_v2', 'false', true), set_config('app.line_switch', 'off', true)");
});

/**
 * Every transaction the app opens by itself. One that writes says the settings, or stands here with the number of its
 * BEGINs and the reason why it can't make one of these messages: they are made when a payment, a repair job, a visit
 * time, an estimate, a handover record, an invitation or a binding is written.
 */
const REVIEWED: Record<string, [count: number, why: string]> = {
  "src/server/auth.ts": [8, "sign-in, second step, sessions, invitations by hand and team members; the join by invitation says them"],
  "src/server/b041-account-context.ts": [2, "reads, and switches the company of a session"],
  "src/server/esign/line-identity.ts": [1, "the signer's LINE identity"],
  "src/server/id-docs.ts": [1, "the watermarked copy of an ID photo"],
  "src/server/join-code.ts": [1, "the code sent by Email before somebody joins; the join itself is in auth.ts"],
  "src/server/move-out-notice.ts": [1, "a move-out notice on a lease"],
  "src/server/onboarding-progress.ts": [2, "the setup steps of a company"],
  "src/server/partners.ts": [1, "the number of partner prices"],
  "src/server/payee.ts": [1, "bank accounts"],
  "src/server/portal-invite.ts": [1, "the claim on a link while somebody joins with it; the join itself is in auth.ts"],
  "src/server/repair-owner-override.ts": [1, "who decides about repairs, no estimate"],
  "src/server/repair-owner-policy.ts": [3, "who decides about repairs, no estimate"],
  "src/server/sandbox.ts": [2, "sample companies, never live"],
  "src/server/seed.ts": [1, "sample data"],
  "src/server/signup.ts": [2, "a new company and its first account"],
  "src/server/sms/request-otp.ts": [1, "one-time codes"],
  "src/server/staff-profile.ts": [1, "the name of a staff member"],
  "src/server/tenant-directory-edit.ts": [2, "a contact's details"],
  // Savepoints inside a transaction that has said them already.
  "src/server/monthly-rent-writer.ts": [1, "a savepoint"], "src/server/payment-result-events.ts": [1, "a savepoint"], "src/server/period-due-components.ts": [1, "a savepoint"],
  // Test stand-ins that live outside *.test.*.
  "src/app/api/vendor-job/http-retry-fixture.ts": [1, "a stand-in for tests"], "src/server/r34-handover-schedule-fixtures.ts": [2, "a fixture for tests"],
};
/** These say the settings right after BEGIN. */
const SAYS = ["src/server/auth.ts", "src/server/bank-matching.ts", "src/server/db.ts", "src/server/line/login-link.ts", "src/server/notification-center.ts"];

const OWN_BEGIN = /(["'`])BEGIN(?=\1|[ ;$])/g;
const sources = () => execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "src"], { encoding: "utf8" }).split("\0")
  .filter(file => /\.(ts|tsx|js|mjs)$/.test(file) && !/\.test\.|\.spec\.|-fixture\.|test-/.test(file) || /http-retry-fixture|schedule-fixtures/.test(file));

test("PLT-55 F8 every own transaction says it, or its record says why it needn't", () => {
  const found = new Map<string, { silent: number; says: number }>();
  for (const file of new Set(sources())) {
    let text: string;
    try { text = readFileSync(file, "utf8"); } catch { continue; } // Deleted, not committed yet.
    const all = [...text.matchAll(OWN_BEGIN)];
    if (all.length === 0) continue;
    let says = 0;
    for (const match of all) if (/transactionSettings\(|authenticatedClaims\(|setOrgContext\(/.test(text.slice(match.index, match.index + 1600).split(/COMMIT/)[0])) says++;
    found.set(file, { silent: all.length - says, says });
  }
  const silent = Object.fromEntries([...found].filter(([, n]) => n.silent > 0).map(([file, n]) => [file, n.silent]).sort());
  assert.deepEqual(silent, Object.fromEntries(Object.entries(REVIEWED).map(([file, [count]]) => [file, count]).sort()));
  for (const file of SAYS) assert.ok((found.get(file)?.says ?? 0) > 0, file);
  for (const [, why] of Object.values(REVIEWED)) assert.ok(why.length > 5);
});

test("PLT-55 F8 nobody says one of the two settings by hand", () => {
  for (const file of sources()) {
    if (file === "src/server/tx-settings.ts") continue;
    let text: string;
    try { text = readFileSync(file, "utf8"); } catch { continue; }
    assert.doesNotMatch(text, /set_config\(\s*'app\.(b120_env_v2|line_switch)'/, file);
  }
});
