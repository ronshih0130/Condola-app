import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { loopLagMonitor, phaseClock, redact, watchdog, wranglerLogTail, writeLineSync } from "./id-worker-diagnostics";

test("IDW_DIAG_REDACT: key material, tokens and connection strings never reach the CI log", () => {
  const hex = "ab".repeat(32);
  const out = redact(`ID_DOC_HMAC_KEY: ${hex}\nDATABASE_URL=postgres://u:p@127.0.0.1:25432/condola\nok line`);
  assert.equal(out.includes(hex), false, "IDW_DIAG_REDACT hex key");
  assert.equal(out.includes("u:p@"), false, "IDW_DIAG_REDACT db url");
  assert.match(out, /ok line/, "IDW_DIAG_REDACT keeps ordinary text");
  assert.equal(redact(`token ${"A1b2".repeat(12)}`).includes("A1b2A1b2"), false, "IDW_DIAG_REDACT long token");
});

test("IDW_DIAG_REDACT_SHAPES: base64 edges, short named secrets, auth headers, cookies, JWTs, credential URLs", () => {
  const cases: Array<[string, string]> = [
    [`x +${"Ab9_".repeat(9)}`, "Ab9_Ab9_"],
    [`x -${"Zq8-".repeat(9)}`, "Zq8-Zq8-"],
    [`API_SECRET=short1234`, "short1234"],
    [`"session_token": "s3ss"`, "s3ss"],
    [`Authorization: Bearer abc.def-ghi`, "abc.def-ghi"],
    [`Authorization: Basic dTpw`, "dTpw"],
    [`Cookie: condola_session=c00k; other=1`, "c00k"],
    [`eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln`, "eyJzdWIiOiIxIn0"],
    [`https://user:pw@example.test/x`, "user:pw"],
    [`DATABASE_URL="postgres:\\/\\/u:p@127.0.0.1:25432\\/condola"`, "u:p@"],
    [`Authorization: Token t0k3n`, "t0k3n"],
    [`"Cookie": "a=1; sid=s1d"`, "s1d"],
  ];
  for (const [input, secret] of cases) {
    assert.equal(redact(input).includes(secret), false, `IDW_DIAG_REDACT_SHAPES ${input.slice(0, 12)}`);
  }
  const file = "/home/runner/work/condola/condola/node_modules/wrangler/wrangler-dist/cli.js";
  assert.equal(redact(file), file, "IDW_DIAG_REDACT_SHAPES file paths stay readable");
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
    assert.equal(wranglerLogTail(80, ""), "(no wrangler log written)", "IDW_DIAG_LOG_TAIL empty path");
    mkdirSync(path.join(dir, "logs"));
    const logs = path.join(dir, "logs");
    assert.equal(wranglerLogTail(80, logs), "(no wrangler log written)", "IDW_DIAG_LOG_TAIL empty dir");
    writeFileSync(path.join(logs, "old.log"), "old run\n");
    utimesSync(path.join(logs, "old.log"), 1, 1);
    writeFileSync(path.join(logs, "new.log"), `line1\nsecret ${"cd".repeat(32)}\nline3\n`);
    const tail = wranglerLogTail(2, logs);
    assert.equal(tail.includes("old run"), false, "IDW_DIAG_LOG_TAIL newest file only");
    assert.equal(tail.includes("line1"), false, "IDW_DIAG_LOG_TAIL last lines only");
    assert.match(tail, /secret <hex>\nline3$/, "IDW_DIAG_LOG_TAIL redacted tail, trailing newline ignored");
    assert.match(wranglerLogTail(1, path.join(logs, "new.log")), /^line3$/, "IDW_DIAG_LOG_TAIL path may be a file");
    assert.equal(wranglerLogTail(80, "   "), "(no wrangler log written)", "IDW_DIAG_LOG_TAIL blank path");
    writeFileSync(path.join(dir, "big.log"), `${"x".repeat(70 * 1024)}PARTIAL\nlast\n`);
    assert.equal(wranglerLogTail(80, path.join(dir, "big.log")), "last", "IDW_DIAG_LOG_TAIL drops the partial first line of a long log");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("IDW_DIAG_WATCHDOG: fires once after the delay unless cancelled, unref'd, and never throws", () => {
  const pending = new Map<number, () => void>();
  let unrefs = 0;
  let next = 0;
  const timers = {
    setTimeout: (fn: () => void) => { const id = ++next; pending.set(id, fn); return { id, unref: () => { unrefs += 1; } }; },
    clearTimeout: (timer: never) => { pending.delete((timer as { id: number }).id); },
  };
  let fired = 0;
  watchdog(170_000, () => { fired += 1; }, timers);
  const cancel = watchdog(170_000, () => { fired += 100; }, timers);
  watchdog(170_000, () => { throw new Error("boom"); }, timers);
  cancel();
  assert.equal(unrefs, 3, "IDW_DIAG_WATCHDOG unref");
  assert.doesNotThrow(() => { for (const fn of pending.values()) fn(); }, "IDW_DIAG_WATCHDOG swallows onFire errors");
  assert.equal(fired, 1, "IDW_DIAG_WATCHDOG");
});

test("IDW_DIAG_LOOP_LAG: each beat reports its lateness and the phase; unref'd, cancellable, never throws", () => {
  let tick: (() => void) | undefined;
  let unrefs = 0;
  let cleared = 0;
  const timers = {
    setInterval: (fn: () => void) => { tick = fn; return { unref: () => { unrefs += 1; } }; },
    clearInterval: () => { cleared += 1; },
  };
  let clock = 1_000;
  const lines: string[] = [];
  const stop = loopLagMonitor(5_000, (line) => lines.push(line), () => "verify:connect", () => clock, timers);
  clock = 6_000; tick?.();
  clock = 41_000; tick?.();
  assert.deepEqual(lines, [
    "[id-worker] loop beat lag 0ms in phase verify:connect",
    "[id-worker] loop beat lag 30000ms in phase verify:connect",
  ], "IDW_DIAG_LOOP_LAG");
  assert.equal(unrefs, 1, "IDW_DIAG_LOOP_LAG unref");
  loopLagMonitor(5_000, () => { throw new Error("boom"); }, () => "x", () => clock, timers);
  assert.doesNotThrow(() => tick?.(), "IDW_DIAG_LOOP_LAG swallows report errors");
  stop();
  assert.equal(cleared, 1, "IDW_DIAG_LOOP_LAG cancel");
});

test("IDW_DIAG_WRITE_SYNC: one newline-terminated line to fd 2; a failed write is ignored", () => {
  const writes: Array<[number, string]> = [];
  writeLineSync("a", (fd, text) => writes.push([fd, text]));
  writeLineSync("b\n", (fd, text) => writes.push([fd, text]));
  assert.deepEqual(writes, [[2, "a\n"], [2, "b\n"]], "IDW_DIAG_WRITE_SYNC");
  assert.doesNotThrow(() => writeLineSync("c", () => { throw new Error("EPIPE"); }), "IDW_DIAG_WRITE_SYNC ignores errors");
});
