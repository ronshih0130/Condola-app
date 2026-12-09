import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { handoffSecretReady } from "./invite-handoff";

// Staging 12/09: ESIGN_EMAIL_SECRET was missing, every handoff mint returned 503, and the accept card showed a
// 「用 LINE 加入」 that never got a link. The card must not offer the handoff the server cannot mint.
test("PLT-59 handoff secret gate: missing or short ESIGN_EMAIL_SECRET is not ready", () => {
  assert.equal(handoffSecretReady({}), false);
  assert.equal(handoffSecretReady({ ESIGN_EMAIL_SECRET: "" }), false);
  assert.equal(handoffSecretReady({ ESIGN_EMAIL_SECRET: "x".repeat(31) }), false);
  assert.equal(handoffSecretReady({ ESIGN_EMAIL_SECRET: "x".repeat(32) }), true);
});

test("PLT-59 accept card offers the LINE handoff only when the secret is ready (fails closed to the start/Email path)", () => {
  const page = readFileSync("src/app/accept/[token]/page.tsx", "utf8");
  assert.match(page, /lineEntry\.persona === "tenant" && handoffSecretReady\(\) && await lineCardEnabled\(lineEntry\.orgId\)/);
  const handoff = readFileSync("src/server/line/invite-handoff.ts", "utf8");
  assert.match(handoff, /if \(!handoffSecretReady\(\)\) rejectLine\(503, "line_unavailable"\)/, "mint and card share one readiness rule");
  // /login's LIFF entry does not mint a handoff, so its gate is unchanged.
  assert.doesNotMatch(readFileSync("src/server/line/card-gate.ts", "utf8"), /handoffSecretReady/);
});
