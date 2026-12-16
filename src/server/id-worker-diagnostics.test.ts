import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { phaseClock, redact, watchdog, wranglerLogTail } from "./id-worker-diagnostics";

test("IDW_DIAG_REDACT: key material, tokens and connection strings never reach the CI log", () => {
  const hex = "ab".repeat(32);
  const out = redact(`ID_DOC_HMAC_KEY: ${hex}\nDATABASE_URL=postgres://u:p@127.0.0.1:25432/condola\nok line`);
  assert.equal(out.includes(hex), false, "IDW_DIAG_REDACT hex key");
  assert.equal(out.includes("u:p@"), false, "IDW_DIAG_REDACT db url");
  assert.match(out, /ok line/, "IDW_DIAG_REDACT keeps ordinary text");
  assert.equal(redact(`token ${"A1b2".repeat(12)}`).includes("A1b2A1b2"), false, "IDW_DIAG_REDACT long token");
});

test("IDW_DIAG_PHASES: each phase reports the previous phase's elapsed time and the current phase is known", () => {
  let now = 0;
  const lines: string[] = [];
  const clock = phaseClock((line) => lines.push(line), () => now);
  now = 5; clock.phase("seed");
  now = 125; clock.phase("boot");
  assert.equal(clock.current(), "boot", "IDW_DIAG_PHASES current phase");
  assert.deepEqual(lines, [
    "[id-worker] phase start 5ms (total 5ms)",
    "[id-worker] phase seed 120ms (total 125ms)",
  ], "IDW_DIAG_PHASES lines");
  assert.equal(clock.elapsed(), 125, "IDW_DIAG_PHASES elapsed");
});

test("IDW_DIAG_LOG_TAIL: newest wrangler log only, redacted; a note when wrangler wrote none", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "idw-diag-"));
  try {
    assert.equal(wranglerLogTail(80, path.join(dir, "missing")), "(no wrangler log written)", "IDW_DIAG_LOG_TAIL missing dir");
    mkdirSync(path.join(dir, "logs"));
    const logs = path.join(dir, "logs");
    assert.equal(wranglerLogTail(80, logs), "(no wrangler log written)", "IDW_DIAG_LOG_TAIL empty dir");
    writeFileSync(path.join(logs, "old.log"), "old run\n");
    utimesSync(path.join(logs, "old.log"), 1, 1);
    writeFileSync(path.join(logs, "new.log"), `line1\nsecret ${"cd".repeat(32)}\nline3`);
    const tail = wranglerLogTail(2, logs);
    assert.equal(tail.includes("old run"), false, "IDW_DIAG_LOG_TAIL newest file only");
    assert.equal(tail.includes("line1"), false, "IDW_DIAG_LOG_TAIL last lines only");
    assert.match(tail, /secret <hex>\nline3/, "IDW_DIAG_LOG_TAIL redacted tail");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("IDW_DIAG_WATCHDOG: fires once after the delay unless cancelled", async () => {
  let fired = 0;
  watchdog(10, () => { fired += 1; });
  const cancel = watchdog(10, () => { fired += 100; });
  cancel();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(fired, 1, "IDW_DIAG_WATCHDOG");
});
