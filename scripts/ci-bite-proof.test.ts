// THROWAWAY (never merges): Mac CI cutover bite proof, hub DECISIONS 2026-11-22 #7.
// This test fails on purpose so the hosted ci.yml run and the self-hosted
// ci-shadow.yml dispatch on the same SHA must both go red at test:unit.
import assert from "node:assert/strict";
import test from "node:test";

test("CI-BITE-PROOF: a deliberately failing assertion turns both CI lanes red", () => {
  assert.equal(2 + 2, 5, "CI-BITE-PROOF: deliberate red, this branch never merges");
});
