import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { dirStats, loopLagMonitor, phaseClock, redact, watchdog, withDeadline, wranglerLogTail, writeLineSync } from "./id-worker-diagnostics";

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
  let interval = 0;
  let unrefs = 0;
  const handle = { unref: () => { unrefs += 1; } };
  const cleared: unknown[] = [];
  const timers = {
    setInterval: (fn: () => void, ms: number) => { tick = fn; interval = ms; return handle; },
    clearInterval: (timer: never) => { cleared.push(timer); },
  };
  let clock = 1_000;
  let phase = "verify:client-created";
  const lines: string[] = [];
  const stop = loopLagMonitor(5_000, (line) => lines.push(line), () => phase, () => clock, timers);
  assert.equal(interval, 5_000, "IDW_DIAG_LOOP_LAG interval");
  clock = 5_990; tick?.(); // early by 10 ms: clamped to 0
  clock = 10_990; tick?.(); // on time
  phase = "verify:connect-resolved";
  clock = 45_990; tick?.(); // stalled 30 s
  clock = 50_990; tick?.(); // on time again: expected resets after a stall
  assert.deepEqual(lines, [
    "[id-worker] loop beat lag 0ms in phase verify:client-created",
    "[id-worker] loop beat lag 0ms in phase verify:client-created",
    "[id-worker] loop beat lag 30000ms in phase verify:connect-resolved",
    "[id-worker] loop beat lag 0ms in phase verify:connect-resolved",
  ], "IDW_DIAG_LOOP_LAG");
  assert.equal(unrefs, 1, "IDW_DIAG_LOOP_LAG unref");
  stop();
  assert.deepEqual(cleared, [handle], "IDW_DIAG_LOOP_LAG cancel clears its own timer");
  loopLagMonitor(5_000, () => { throw new Error("boom"); }, () => "x", () => clock, timers);
  assert.doesNotThrow(() => tick?.(), "IDW_DIAG_LOOP_LAG swallows report errors");
});

test("IDW_DIAG_WRITE_SYNC: whole newline-terminated line to fd 2 across short writes; errors end it quietly", () => {
  const take = (chunk: number) => {
    const out: Array<[number, string]> = [];
    const write = (fd: number, buffer: Buffer, offset: number, length: number) => {
      const n = Math.min(chunk, length);
      out.push([fd, buffer.subarray(offset, offset + n).toString()]);
      return n;
    };
    return { out, write };
  };
  const one = take(1_000);
  writeLineSync("a", one.write);
  writeLineSync("b\n", one.write);
  assert.deepEqual(one.out, [[2, "a\n"], [2, "b\n"]], "IDW_DIAG_WRITE_SYNC");
  const short = take(3);
  writeLineSync("abcdefg", short.write);
  assert.deepEqual(short.out.map(([, text]) => text), ["abc", "def", "g\n"], "IDW_DIAG_WRITE_SYNC short writes");
  let calls = 0;
  writeLineSync("stuck", () => { calls += 1; return 0; });
  assert.equal(calls, 1, "IDW_DIAG_WRITE_SYNC stops on a zero-byte write");
  assert.doesNotThrow(() => writeLineSync("c", () => { throw Object.assign(new Error("EAGAIN"), { code: "EAGAIN" }); }), "IDW_DIAG_WRITE_SYNC ignores errors");
});

test("IDW_DIAG_DEADLINE: done in time, timeout when late, rejections pass through, late rejection is handled, timer cleared", async () => {
  const handles: Array<{ fn: () => void; cleared: boolean }> = [];
  const timers = {
    setTimeout: (fn: () => void) => { const h = { fn, cleared: false }; handles.push(h); return h; },
    clearTimeout: (timer: never) => { (timer as { cleared: boolean }).cleared = true; },
  };
  assert.equal(await withDeadline(Promise.resolve(1), 30_000, timers), "done", "IDW_DIAG_DEADLINE done");
  let release: () => void = () => undefined;
  const late = withDeadline(new Promise<void>((resolve) => { release = resolve; }), 30_000, timers);
  handles[1].fn();
  assert.equal(await late, "timeout", "IDW_DIAG_DEADLINE timeout");
  release();
  await assert.rejects(withDeadline(Promise.reject(new Error("stop failed")), 30_000, timers), /stop failed/, "IDW_DIAG_DEADLINE rejection");
  let fail: (error: Error) => void = () => undefined;
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    const lateFail = withDeadline(new Promise<void>((_, reject) => { fail = reject; }), 30_000, timers);
    handles[3].fn();
    assert.equal(await lateFail, "timeout", "IDW_DIAG_DEADLINE late rejection still times out");
    fail(new Error("late"));
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(unhandled, [], "IDW_DIAG_DEADLINE late rejection is not unhandled");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
  assert.ok(handles.every((h) => h.cleared), "IDW_DIAG_DEADLINE timers cleared");
});

test("IDW_DIAG_DIR_STATS: async recursive count and bytes; caps entries and time; missing dir reports its code", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "idw-stats-"));
  try {
    mkdirSync(path.join(dir, "a", "b"), { recursive: true });
    writeFileSync(path.join(dir, "one"), "12345");
    writeFileSync(path.join(dir, "a", "b", "two"), "123");
    assert.deepEqual(await dirStats(dir), { files: 2, bytes: 8 }, "IDW_DIAG_DIR_STATS");
    assert.equal((await dirStats(dir, { maxEntries: 1 })).truncated, true, "IDW_DIAG_DIR_STATS entry cap");
    let clock = 0;
    assert.equal((await dirStats(dir, { budgetMs: 5, now: () => (clock += 10) })).truncated, true, "IDW_DIAG_DIR_STATS time cap");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(await dirStats(dir), { files: 0, bytes: 0, error: "ENOENT" }, "IDW_DIAG_DIR_STATS missing");
});
