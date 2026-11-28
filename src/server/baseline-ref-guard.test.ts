import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

// A test baseline read with `git show origin/main:<file>` silently stops being a "before" baseline once the
// feature it guards merges (B-086 #364, B-005 S4a). Baselines must pin a fixed commit SHA.
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? files(`${dir}/${e.name}`) : /\.test\.(?:tsx?|mjs)$/.test(e.name) ? [`${dir}/${e.name}`] : []);
}
test("no test reads a moving origin/main ref as a baseline", () => {
  const offenders = [...files("src"), ...files("scripts")].filter(p => p !== "src/server/baseline-ref-guard.test.ts")
    .filter(p => /['"`]origin\/main:/.test(readFileSync(p, "utf8")));
  assert.deepEqual(offenders, [], "pin these baselines to a fixed commit SHA instead of origin/main:");
});
