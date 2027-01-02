// LPQ-77: the test:unit chunk runner and the mounted-browser layout of test:unit.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, chmodSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import test from "node:test";
import { listSuite } from "./run-test-lists.mjs";
import { runAll, splitChunks, splitCommand, poolSize, inProcessPrefix, tapSummary, tapTotals } from "./test-chunks.mjs";

// The Mac lane sets TEST_UNIT_POOL for the whole unit step. These tests pin their
// own pool sizes, so they must not inherit it (this file runs in its own process).
delete process.env.TEST_UNIT_POOL;

test("splitChunks: '&&' separates chunks; an empty chunk is a configuration error", () => {
  assert.deepEqual(splitChunks(["tsx", "--test", "a.test.ts", "&&", "node", "b.test.ts"]), [["tsx", "--test", "a.test.ts"], ["node", "b.test.ts"]]);
  for (const bad of [[], ["&&", "a"], ["a", "&&"], ["a", "&&", "&&", "b"]]) assert.throws(() => splitChunks(bad), /empty chunk/);
});

test("splitCommand preserves both runner prefixes and their file order", () => {
  for (const prefix of [
    ["tsx", "--test", "--test-force-exit"],
    ["node", "--import", "tsx", "--test", "--test-concurrency=1", "--test-force-exit"],
  ]) {
    const files = ["a.test.tsx", "b.test.mjs", "c.test.ts"];
    assert.deepEqual(splitCommand([...prefix, ...files]), { prefix, files });
  }
  assert.throws(() => splitCommand(["node", "--test"]), /expected a command prefix/);
  assert.throws(() => splitCommand(["node", "a.test.ts", "--test"]), /expected a command prefix/);
});

test("poolSize: TEST_UNIT_POOL replaces the default pool, never a chunk's own concurrency", () => {
  assert.equal(poolSize(["tsx", "--test"], () => 10, { TEST_UNIT_POOL: "5" }), 5);
  assert.equal(poolSize(["tsx", "--test"], () => 10, { TEST_UNIT_POOL: "" }), 9);
  assert.equal(poolSize(["tsx", "--test"], () => 10, {}), 9);
  assert.equal(poolSize(["node", "--test-concurrency=1"], () => 10, { TEST_UNIT_POOL: "5" }), 1);
  assert.equal(poolSize(["tsx", "--test-concurrency=8"], () => 10, { TEST_UNIT_POOL: "5" }), 8);
  assert.equal(poolSize(["tsx", "--test"], undefined, { TEST_UNIT_POOL: "1" }), 1);
  assert.equal(poolSize(["tsx", "--test"], () => 10, { TEST_UNIT_POOL: "9999" }), 9999);
  assert.throws(() => poolSize(["tsx", "--test-concurrency=3"], () => 10, { TEST_UNIT_POOL: "x" }), /invalid TEST_UNIT_POOL/);
  for (const bad of ["0", "-1", "2.5", "five", " 5", "5 ", "05", "10000"]) {
    assert.throws(() => poolSize(["tsx", "--test"], () => 10, { TEST_UNIT_POOL: bad }), /invalid TEST_UNIT_POOL/);
  }
});

test("poolSize reads TEST_UNIT_POOL from process.env by default", () => {
  process.env.TEST_UNIT_POOL = "5";
  try {
    assert.equal(poolSize(["tsx", "--test"], () => 10), 5);
  } finally {
    delete process.env.TEST_UNIT_POOL;
  }
  assert.equal(poolSize(["tsx", "--test"], () => 10), 9);
});

test("poolSize uses the chunk concurrency or available parallelism minus one, with a floor of one", () => {
  assert.equal(poolSize(["node", "--test-concurrency=1"], () => 24), 1);
  assert.equal(poolSize(["tsx", "--test-concurrency=3"], () => 24), 3);
  assert.equal(poolSize(["tsx", "--test"], () => 8), 7);
  assert.equal(poolSize(["tsx", "--test"], () => 1), 1);
  assert.throws(() => poolSize(["tsx", "--test-concurrency=0"]), /invalid test concurrency/);
});

test("both concurrency forms are validated and stripped by the same parser, with the last flag winning", () => {
  for (const flags of [["--test-concurrency=1"], ["--test-concurrency", "1"],
    ["--test-concurrency=3", "--test-concurrency", "1"], ["--test-concurrency", "3", "--test-concurrency=1"]]) {
    assert.equal(poolSize(["node", ...flags], () => 8), 1);
    assert.deepEqual(inProcessPrefix(["node", ...flags]), ["node", "--test-reporter=tap"]);
  }
  for (const flags of [["--test-concurrency"], ["--test-concurrency", "0"], ["--test-concurrency=0"],
    ["--test-concurrency", "nope"], ["--test-concurrency=1.5"], ["--test-concurrency", "--test"]]) {
    for (const parse of [poolSize, inProcessPrefix]) {
      assert.throws(() => parse(["node", ...flags]), /invalid test concurrency/);
    }
  }
});

test("in-process prefixes strip test runner flags, retain runtime flags and install the TAP reporter", () => {
  assert.deepEqual(inProcessPrefix(["tsx", "--test", "--test-force-exit", "--test-concurrency=4", "--no-warnings"]),
    [process.execPath, "--import", "tsx", "--no-warnings", "--test-reporter=tap"]);
  assert.deepEqual(inProcessPrefix(["node", "--import", "tsx", "--test", "--test-concurrency=1"]),
    ["node", "--import", "tsx", "--test-reporter=tap"]);
  assert.deepEqual(inProcessPrefix([process.execPath, "node_modules/.bin/tsx", "--test"]),
    [process.execPath, "--import", "tsx", "--test-reporter=tap"]);
  assert.deepEqual(inProcessPrefix([process.execPath, "--test"]), [process.execPath, "--test-reporter=tap"]);
});

test("node runtime flags before a tsx entrypoint are preserved and the CLI is replaced", () => {
  assert.deepEqual(inProcessPrefix(["node", "--no-warnings", "node_modules/.bin/tsx", "--test"]),
    ["node", "--no-warnings", "--import", "tsx", "--test-reporter=tap"]);
  assert.deepEqual(inProcessPrefix(["node", "--max-old-space-size=4096", "node_modules/tsx/dist/cli.mjs", "--test"]),
    ["node", "--max-old-space-size=4096", "--import", "tsx", "--test-reporter=tap"]);
  assert.deepEqual(inProcessPrefix(["node", "--require", "./setup.cjs", "--import", "tsx", "--test"]),
    ["node", "--require", "./setup.cjs", "--import", "tsx", "--test-reporter=tap"]);
});

test("unsupported test flags and unrecognized prefix forms are configuration errors", () => {
  for (const flags of [["--test-only"], ["--test-name-pattern", "example"], ["--test-name-pattern", "--foo"],
    ["--test-shard=1/2"], ["--test-timeout", "400"], ["--test-timeout=400"], ["--test-skip-pattern", "slow"],
    ["--test-reporter=spec"], ["--test-reporter-destination", "stdout"], ["--test-unknown"], ["--test-force-exit=true"]]) {
    for (const parse of [poolSize, inProcessPrefix]) {
      assert.throws(() => parse(["node", "--test", ...flags]), err => err.message.includes(flags[0].split("=")[0]));
    }
  }
  for (const prefix of [["npm", "exec", "tsx", "--test"], ["node", "other.mjs", "--test"],
    ["tsx", "other.mjs", "--test"], ["node", "--", "node_modules/.bin/tsx", "--test"], ["node", "--import"]]) {
    assert.throws(() => inProcessPrefix(prefix), /configuration error/);
  }
});

test("invalid later chunk configuration fails before any file is spawned", async () => {
  const h = harness();
  let spawns = 0;
  const argv = ["node", "first.test.mjs", "&&", "node", "--test-only", "later.test.mjs"];
  await assert.rejects(runAll(argv, { ...h.options, spawnImpl() { spawns++; throw Error("unexpected spawn"); } }), /--test-only/);
  assert.equal(spawns, 0);
  const cli = spawnSync(process.execPath, ["scripts/test-chunks.mjs", ...argv], { encoding: "utf8", timeout: 5000 });
  assert.equal(cli.status, 2, cli.stderr);
  assert.match(cli.stderr, /--test-only/);
  assert.doesNotMatch(cli.stderr, /# test-file /);
});

const summaryTap = (tests, pass, fail = 0, cancelled = 0, skipped = 0, todo = 0) =>
  `# tests ${tests}\n# pass ${pass}\n# fail ${fail}\n# cancelled ${cancelled}\n# skipped ${skipped}\n# todo ${todo}\n`;
const passTap = "ok 1 - works\n1..1\n" + summaryTap(1, 1);

test("file verdict requires a successful exit and complete, consistent final summary, not TAP result text", async () => {
  for (const [code, tap, stderr, expected, reason] of [
    [7, passTap, "", 7, "non-zero exit (7)"],
    [0, "    not ok 1 - child\n" + passTap, "", 0, null],
    [0, "ok 1 - incomplete\n    1..1\n", "1..1\n", 1, "missing TAP summary"],
    [0, "1..0\n" + summaryTap(0, 0), "", 1, "zero tests"],
    [0, "", "", 1, "missing TAP summary"],
    [0, passTap.replace("# cancelled 0\n", ""), "", 1, "missing TAP summary"],
    [0, passTap.replace("# todo 0\n", ""), "", 1, "missing TAP summary"],
    [0, summaryTap(1, 0, 1), "", 1, "fail=1"],
    [0, summaryTap(1, 0, 0, 1), "", 1, "cancelled=1"],
    [0, summaryTap(2, 1), "", 1, "counts don't add up"],
    [0, "Bail out! abort\n" + passTap, "", 1, "Bail out!"],
    [0, passTap, "not ok 1 - this is stderr\n", 0, null],
    [0, summaryTap(1, 1), "", 0, null],
    [0, "1..999\nnot ok 1 - stray\n" + passTap, "", 0, null],
    [0, summaryTap(1, 0, 1) + passTap, "", 0, null],
    [0, passTap + summaryTap(1, 0, 1), "", 1, "fail=1"],
    [0, passTap + summaryTap(1, 1).replace("# cancelled 0\n", ""), "", 1, "missing TAP summary"],
    [0, summaryTap(1, 1).replace("# pass 1\n", "stray output\n# pass 1\n"), "", 1, "missing TAP summary"],
    [0, passTap + "\n# duration_ms 1.234\n\n", "", 0, null],
    [0, passTap + "ok 2 - late\n", "", 1, "summary not final"],
    [0, passTap + "not ok 2 - late\n", "", 1, "summary not final"],
    [0, passTap + "1..2\n", "", 1, "summary not final"],
    [0, passTap + "# duration_ms 1.234\n# Subtest: late\n", "", 1, "summary not final"],
    [0, passTap + "unexpected output\n", "", 1, "summary not final"],
  ]) {
    const h = harness();
    const running = runAll(["node", "a.test.mjs"], h.options);
    h.children[0].child.stderr.emit("data", stderr);
    await h.close(0, code, null, tap);
    assert.equal((await running).results[0].files[0].code, expected, tap);
    const metrics = JSON.parse(h.logs.find(line => line.startsWith("# test-file-metrics ")).split(" ").slice(3).join(" "));
    if (reason === null) assert.equal(metrics.reason, null);
    else assert.ok(metrics.reason.includes(reason), metrics.reason);
  }
});

test("real Node file with an early summary, later failure and exit zero fails without a final summary", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lpq77-early-summary-"));
  try {
    const file = join(dir, "early-summary.test.mjs");
    writeFileSync(file, `import test from "node:test"; import assert from "node:assert/strict";
      test("early", () => console.log(${JSON.stringify(summaryTap(1, 1))}));
      test("later failure", () => assert.equal(1, 2));
      test("exit", async () => { await new Promise(resolve => setTimeout(resolve, 100)); process.exit(0); });`);
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const native = spawnSync(process.execPath, ["--test-reporter=tap", file], { env, encoding: "utf8", timeout: 5000 });
    assert.equal(native.status, 0, native.stderr);
    assert.match(native.stdout, /# todo 0\n[\s\S]*not ok 2 - later failure/);
    assert.doesNotMatch(native.stdout, /^# fail 1$/m);
    const logs = [];
    const result = await runAll([process.execPath, "--test", file], { env: {}, timeoutMs: 5000, log: line => logs.push(line) });
    assert.equal(result.code, 1, logs.join("\n"));
    assert.match(logs.join("\n"), /summary not final/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("TAP parity uses Node summary counts, not suite/nested plan counts, and tracks incomplete files", () => {
  const nested = tapSummary("TAP version 13\n    ok 1 - child # SKIP\n    not ok 2 - failure\n    1..2\nnot ok 1 - suite\n1..1\n" +
    summaryTap(2, 0, 1, 0, 1));
  assert.deepEqual(nested.counts, { tests: 2, pass: 0, fail: 1, cancelled: 0, skipped: 1, todo: 0 });
  assert.deepEqual(tapTotals([nested, tapSummary(passTap), tapSummary("ok 1 - partial\n")]),
    { tests: 3, pass: 1, fail: 1, cancelled: 0, skipped: 1, todo: 0, counted: 2, uncounted: 1 });
});

test("real Node files use final TAP counts even with directives, interleaved output and exit zero failures", { timeout: 25000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "lpq77-real-verdict-"));
  try {
    const fixtures = [
      ["pass", 'test("pass", () => { console.log("not ok 1 - just a log"); assert.equal(1, 1); });', 0, null],
      ["assertion", 'test("assertion", () => assert.equal(1, 2));', 1, "fail=1"],
      ["zero", 'describe("empty suite", () => {});', 1, "zero tests"],
      ["early-exit", 'test("never runs", () => { throw Error("never"); }); console.log("1..1\\nok 1 - fake"); process.exit(0);', 1, "missing TAP summary"],
      ["uncaught-zero-exit", 'process.on("exit", () => { process.exitCode = 0; }); test("uncaught", async () => { await new Promise(resolve => { setImmediate(() => { throw Error("uncaught"); }); setTimeout(resolve, 20); }); });', 1, "fail=1", true],
      ["todo", 'test("todo", { todo: true }, () => assert.equal(1, 2));', 0, null],
      ["skip", 'test("skip", { skip: true }, () => { throw Error("never"); });', 0, null],
      ["busy", 'process.on("exit", () => { process.exitCode = 0; }); test("busy", () => { process.stdout.write("busy"); assert.equal(1, 2); });', 1, "fail=1", true],
    ];
    for (const [name, source, expected, reason, nativeZeroExit] of fixtures) await t.test(name, async () => {
      const file = join(dir, `${name}.test.mjs`);
      writeFileSync(file, 'import { test, describe } from "node:test"; import assert from "node:assert/strict";\n' + source);
      if (nativeZeroExit) {
        const env = { ...process.env };
        delete env.NODE_TEST_CONTEXT;
        const native = spawnSync(process.execPath, ["--test-reporter=tap", file], { env, encoding: "utf8", timeout: 5000 });
        assert.equal(native.status, 0, native.stderr);
        assert.match(native.stdout, /^# fail 1$/m);
      }
      const logs = [];
      const result = await runAll([process.execPath, "--test", file], { env: {}, timeoutMs: 5000, log: line => logs.push(line) });
      assert.equal(result.code, expected, logs.join("\n"));
      const metrics = JSON.parse(logs.find(line => line.startsWith("# test-file-metrics ")).slice(`# test-file-metrics ${file} `.length));
      if (reason === null) assert.equal(metrics.reason, null);
      else assert.ok(metrics.reason.includes(reason), metrics.reason);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("exit lag starts at the last complete TAP result line, not the delayed plan or pipe close", async () => {
  const h = harness();
  const running = runAll(["node", "a.test.mjs"], h.options);
  const { child } = h.children[0];
  child.stdout.emit("data", "ok 1 - first\n");
  h.advance(500);
  child.stdout.emit("data", "ok 2 - la");
  h.advance(500);
  child.stdout.emit("data", "st\n");
  h.advance(31000);
  child.stdout.emit("data", "1..2\n" + summaryTap(2, 2));
  child.emit("exit", 0);
  h.advance(2000);
  await h.close(0, 0, null, "");
  const result = (await running).results[0].files[0];
  assert.equal(result.exitLagMs, 31000);
  assert.equal(result.code, 0);
});

// A manually advanced clock and mock children keep timeout/kill/ordering tests deterministic.
function harness() {
  let time = 0, id = 0;
  const timers = new Map(), children = [], kills = [], logs = [], gone = new Set(), probes = [];
  const signals = new EventEmitter();
  const options = {
    signals, env: {}, now: () => time, timeoutMs: 180000, parallelism: () => 3,
    setTimer(fn, delay) { const key = ++id; timers.set(key, { at: time + delay, fn }); return key; },
    clearTimer(key) { timers.delete(key); },
    kill(pid, signal) {
      if (signal === 0) {
        probes.push(pid);
        if (gone.has(pid)) throw Object.assign(new Error("no such group"), { code: "ESRCH" });
      } else kills.push([pid, signal]);
    },
    log(line) { logs.push(line); },
    spawnImpl(command, args, spawnOptions) {
      assert.deepEqual({ detached: spawnOptions.detached, stdio: spawnOptions.stdio }, { detached: true, stdio: ["ignore", "pipe", "pipe"] });
      assert.equal(spawnOptions.env.NODE_TEST_CONTEXT, undefined);
      assert.equal(spawnOptions.env.NODE_OPTIONS, process.env.NODE_OPTIONS);
      const child = new EventEmitter();
      child.pid = children.length + 100;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdout.destroy = child.stderr.destroy = () => {};
      children.push({ command, args, child, spawnOptions });
      return child;
    },
  };
  const advance = ms => {
    const target = time + ms;
    for (;;) {
      const next = [...timers].filter(([, timer]) => timer.at <= target).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      time = next[1].at;
      timers.delete(next[0]);
      next[1].fn();
    }
    time = target;
  };
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const close = async (index, code = 0, signal = null, tap = code === 0 && !signal ? passTap : "") => {
    if (tap) children[index].child.stdout.emit("data", tap);
    children[index].child.emit("close", code, signal);
    await flush();
  };
  return { options, children, logs, kills, gone, probes, advance, flush, close, signals, timers };
}

test("both concurrency forms run one file at a time", async () => {
  for (const flags of [["--test-concurrency=1"], ["--test-concurrency", "1"]]) {
    const h = harness();
    const running = runAll(["tsx", "--test", ...flags, "a.test.ts", "b.test.ts"], h.options);
    assert.equal(h.children.length, 1);
    await h.close(0);
    assert.equal(h.children.length, 2);
    await h.close(1);
    assert.equal((await running).code, 0);
  }
});

test("runAll isolates a stalled file, kills its group at the limit and grace, and runs every later file and chunk", async () => {
  const h = harness();
  const running = runAll(["tsx", "--test", "--test-concurrency=1", "hang.test.ts", "later.test.ts", "&&", "node", "--test", "next.test.mjs"], h.options);
  assert.equal(h.children.length, 1);
  assert.deepEqual(h.children[0].args, ["--import", "tsx", "--test-reporter=tap", "hang.test.ts"]);
  h.advance(179999);
  assert.deepEqual(h.kills, []);
  h.advance(1);
  assert.deepEqual(h.kills, [[100, "SIGTERM"]]);
  // A leader exit during grace must not cancel the descendant-group SIGKILL.
  await h.close(0, null, "SIGTERM");
  h.advance(4999);
  assert.equal(h.children.length, 1);
  h.advance(1);
  await h.flush();
  assert.deepEqual(h.kills, [[100, "SIGTERM"], [100, "SIGKILL"]]);
  assert.equal(h.children[1].args.at(-1), "later.test.ts");
  await h.close(1, 3);
  assert.equal(h.children[2].args.at(-1), "next.test.mjs");
  await h.close(2);
  const result = await running;
  assert.equal(result.code, 1);
  assert.deepEqual(result.results.map(chunk => chunk.code), [124, 0]);
  assert.ok(h.logs.includes("# test-file hang.test.ts\n# test-file hang.test.ts TIMEOUT after 180s"));
  assert.ok(h.logs.includes("# test-chunks chunk 1/2 exit=124 seconds=185 files=2"));
  assert.equal(h.logs.at(-1), "# test-chunks FAIL: hang.test.ts TIMEOUT, later.test.ts exit=3; every chunk ran");
  assert.equal(h.timers.size, 0);
});

test("runAll respects the default pool and emits contiguous output blocks in completion order", async () => {
  const h = harness();
  const running = runAll(["tsx", "--test", "a.test.ts", "b.test.ts", "c.test.ts"], h.options);
  assert.equal(h.children.length, 2);
  h.children[0].child.stdout.emit("data", "a stdout\n");
  h.children[1].child.stdout.emit("data", "b stdout\n");
  h.children[0].child.stderr.emit("data", "a stderr\n");
  h.children[1].child.stderr.emit("data", "b stderr\n");
  assert.deepEqual(h.logs, []);
  await h.close(1);
  assert.equal(h.children.length, 3);
  await h.close(0);
  await h.close(2);
  assert.equal((await running).code, 0);
  assert.deepEqual(h.logs.filter(line => !line.startsWith("# test-file-metrics") && !line.startsWith("# test-chunks TAP totals")), [
    `# test-file b.test.ts\nb stdout\nb stderr\n${passTap}# test-file b.test.ts exit=0 seconds=0`,
    `# test-file a.test.ts\na stdout\na stderr\n${passTap}# test-file a.test.ts exit=0 seconds=0`,
    `# test-file c.test.ts\n${passTap}# test-file c.test.ts exit=0 seconds=0`,
    "# test-chunks chunk 1/1 exit=0 seconds=0 files=3",
    "# test-chunks PASS: all 1 chunks",
  ]);
});

test("runAll reports nonzero exits, signals and spawn failures by file", async () => {
  const h = harness();
  const running = runAll(["tsx", "--test-concurrency=3", "fail.test.ts", "signal.test.ts", "missing.test.ts"], h.options);
  assert.equal(h.children.length, 3);
  h.children[2].child.emit("error", new Error("no such command"));
  await h.close(2, -2);
  await h.close(0, 3);
  await h.close(1, null, "SIGTERM");
  const result = await running;
  assert.equal(result.code, 1);
  assert.deepEqual(result.results[0].files.map(file => file.code), [3, 128, 127]);
  assert.match(h.logs[0], /could not start .*node: no such command/);
  assert.equal(h.logs.at(-1), "# test-chunks FAIL: fail.test.ts exit=3, signal.test.ts exit=128, missing.test.ts exit=127; every chunk ran");
});

test("SIGINT and SIGTERM stop every active group, skip queued files and chunks, and preserve the signal exit code", async () => {
  for (const [signal, code] of [["SIGTERM", 143], ["SIGINT", 130]]) {
    const h = harness();
    const running = runAll(["tsx", "--test", "a.test.ts", "b.test.ts", "c.test.ts", "&&", "node", "--test", "d.test.mjs"], h.options);
    assert.equal(h.children.length, 2);
    h.signals.emit(signal);
    assert.deepEqual(h.kills, [[100, "SIGTERM"], [101, "SIGTERM"]]);
    h.gone.add(100);
    await h.close(0, null, "SIGTERM");
    assert.equal(h.children.length, 2);
    h.advance(5000);
    await h.flush();
    assert.equal(h.children.length, 2, "no queued file or later chunk may start");
    const result = await running;
    assert.equal(result.code, code);
    assert.equal(result.results.length, 1);
    assert.deepEqual(h.kills.slice(2), [[101, "SIGKILL"]]);
    assert.equal(h.logs.filter(line => /skipped 2 files.*1 chunk/.test(line)).length, 1);
    assert.equal(h.signals.listenerCount(signal), 0);
    assert.equal(h.timers.size, 0);
  }
});

test("a second signal immediately escalates active groups, including a file already timing out", async () => {
  const h = harness();
  const running = runAll(["tsx", "--test-concurrency=2", "a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts"], h.options);
  h.advance(1000);
  await h.close(0);
  // b is already timing out, but c has not reached its deadline yet.
  h.advance(179000);
  h.signals.emit("SIGINT");
  h.signals.emit("SIGTERM");
  assert.deepEqual(h.kills, [[101, "SIGTERM"], [102, "SIGTERM"], [101, "SIGKILL"], [102, "SIGKILL"]]);
  await h.flush();
  assert.equal(h.children.length, 3);
  assert.equal((await running).code, 130);
  assert.equal(h.timers.size, 0);
});

test("a signal between chunks prevents the next chunk from starting", async () => {
  const h = harness();
  const log = h.options.log;
  h.options.log = line => {
    log(line);
    if (line.startsWith("# test-chunks chunk 1/2")) h.signals.emit("SIGTERM");
  };
  const running = runAll(["tsx", "a.test.ts", "&&", "tsx", "b.test.ts"], h.options);
  await h.close(0);
  assert.equal(h.children.length, 1);
  assert.equal((await running).code, 143);
  assert.equal(h.logs.filter(line => /skipped 1 file.*1 chunk/.test(line)).length, 1);
});

test("a closed child whose group is gone cancels escalation without waiting for grace", async () => {
  const h = harness();
  const running = runAll(["tsx", "--test", "a.test.ts"], h.options);
  h.signals.emit("SIGTERM");
  h.gone.add(100);
  await h.close(0, null, "SIGTERM");
  assert.equal(h.timers.size, 0);
  assert.equal((await running).code, 143);
  h.advance(5000);
  assert.deepEqual(h.kills, [[100, "SIGTERM"]]);
  assert.deepEqual(h.probes, [100]);
});

test("delayed escalation probes again and sends SIGKILL only to a surviving group", async () => {
  for (const groupGone of [true, false]) {
    const h = harness();
    const running = runAll(["tsx", "--test", "a.test.ts"], h.options);
    h.advance(180000);
    await h.close(0, null, "SIGTERM");
    assert.deepEqual(h.probes, [100]);
    assert.deepEqual(h.kills, [[100, "SIGTERM"]]);
    if (groupGone) h.gone.add(100);
    h.advance(5000);
    assert.equal((await running).code, 1);
    assert.deepEqual(h.probes, [100, 100]);
    assert.deepEqual(h.kills, groupGone ? [[100, "SIGTERM"]] : [[100, "SIGTERM"], [100, "SIGKILL"]]);
    assert.equal(h.timers.size, 0);
  }
});

// Inject native helper responses, including fields that must NEVER be persisted.
const forbidden = ["fake-multiline-first", "fake-multiline-second", "https://user:pass@", "ghp_", "sk-", "AKIA", process.cwd(), "fake-env-value"];
const sensitive = forbidden.join("\n");
const sampleOutput = `Analysis of sampling node
Path: ${process.cwd()}/node
Arguments: ${sensitive}
Call graph:
    200 Thread_123 DispatchQueue_fake-env-value
    + 200 node::NodeMainInstance::Run()  (in node) + 11  [0x1234]
    +   200 v8::internal::Execution::Call(v8::Isolate*)  (in node) + 20  [0x1235]
    +     200 uv_run  (in node) + 40  [0x1236] (${process.cwd()}/source.cc:1)
    +     200 ${sensitive.replaceAll("\n", " ")}  (in node) + 40  [0x1237]
    +     200 ???  (in <unknown binary>)  [0x1238]

Total number in stack (recursive counted multiple, when >=5):
    200 fake-env-value
Binary Images:
    ${sensitive}
`;

function diagnosticHarness({ hangPs = false, hangStart = false, hangSample = false, psRows = [] } = {}) {
  const h = harness();
  const helpers = [], signals = [], files = new Map(), temp = new Set(), dirs = [];
  let psCalls = 0;
  Object.assign(h.options, {
    env: { TEST_DIAG_DIR: "/fake/diag dir", NODE_OPTIONS: "--no-warnings" },
    io: {
      mkdirSync(path) { dirs.push(path); },
      mkdtempSync(path) { const dir = path + "unique"; temp.add(dir); return dir; },
      rmSync(path) { temp.delete(path); },
      writeFileSync(path, body) { files.set(basename(path), body); },
      existsSync(path) { return path === "/usr/bin/sample"; },
      lstatSync() { return { isFile: () => true, size: Buffer.byteLength(sampleOutput) }; },
      readFileSync() { return sampleOutput; },
    },
    signalPid(pid, signal) { signals.push([pid, signal]); },
    diagnosticSpawn(command, args) {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stdout.destroy = () => {};
      child.kill = signal => { child.killed = signal; };
      child.unref = () => {};
      helpers.push({ command, args, child });
      const respond = body => queueMicrotask(() => {
        if (child.killed) return;
        child.stdout.emit("data", Buffer.from(body));
        child.emit("close", 0);
      });
      if (command === "/bin/ps") {
        const index = psCalls++;
        // pid 103 is a Node grandchild with scrubbed env; no diagnostic signal
        // is safe for it. comm, unlike command, does not request argv.
        assert.deepEqual(args, ["-ww", "-c", "-axo", "pid=,ppid=,pgid=,etime=,stat=,comm="]);
        if (!hangPs && !(hangStart && index === 0)) respond(`100 1 100 03:00 S ${process.cwd()}/path with spaces/node\n101 100 100 03:00 S node\n102 100 100 03:00 S /bin/sh\n103 101 100 00:01 S node\n200 1 200 00:01 S node\n${psRows[index] ?? ""}`);
      } else if (command === "/usr/bin/sample" && !hangSample) respond(sampleOutput);
      return child;
    },
  });
  return { ...h, helpers, signals, files, temp, dirs };
}

function assertNoSecrets(body) {
  for (const value of forbidden) assert.ok(!body.includes(value), "unexpected field in saved diagnostics");
}

test("timeout diagnostics allowlist process metadata and native call graph; never signal individual pids", async t => {
  const h = diagnosticHarness();
  // Intercept real PID signalling too, so a regression cannot signal a real
  // process that happens to have one of the synthetic PIDs.
  t.mock.method(process, "kill", (pid, signal) => { h.signals.push([pid, signal]); });
  const running = runAll(["node", join(process.cwd(), "hang.test.mjs")], h.options);
  assert.equal(h.children[0].spawnOptions.env.NODE_OPTIONS, process.env.NODE_OPTIONS);
  assert.equal(h.dirs.length, 0);
  assert.equal(h.temp.size, 0);
  assert.equal(h.helpers.length, 0);
  h.advance(180000);
  assert.equal(h.kills.length, 0, "no TERM before diagnostics");
  await h.flush();
  assert.deepEqual(h.signals, [], "not even the scrubbed-env grandchild is signalled");
  assert.deepEqual(h.helpers.filter(x => x.command === "/usr/bin/sample").map(x => x.args[0]), ["100", "101", "103"]);
  assert.deepEqual(h.kills, [[100, "SIGTERM"]]);
  assert.match(h.files.get("processes.txt"), /100 1 100 03:00 S node/);
  assert.match(h.files.get("processes.txt"), /103 101 100 00:01 S node/);
  assert.match(h.files.get("processes.txt"), /hang\.test\.mjs/);
  assert.doesNotMatch(h.files.get("processes.txt"), /200 1 200/);
  for (const pid of [100, 101, 103]) {
    const graph = h.files.get(`${pid}.sample.txt`);
    assert.match(graph, /node::NodeMainInstance::Run/);
    assert.match(graph, /v8::internal::Execution::Call/);
    assert.match(graph, /uv_run/);
    assert.doesNotMatch(graph, /Binary Images|Path:|Arguments:|DispatchQueue|0x1234|\(in node\)/);
  }
  assert.deepEqual([...h.files.keys()].sort(), ["100.sample.txt", "101.sample.txt", "103.sample.txt", "processes-at-start.txt", "processes.txt"]);
  for (const data of h.files.values()) assertNoSecrets(data);
  assert.equal(h.temp.size, 0);
  h.gone.add(100);
  await h.close(0, 0);
  assert.equal((await running).results[0].code, 124, "late exit 0 still fails");
  assert.equal(h.timers.size, 0);
});

test("timeout diagnosis is bounded even when process listing or native samples hang", async () => {
  for (const failure of [{ hangPs: true, hangSample: true }, { hangSample: true }]) {
    const h = diagnosticHarness(failure);
    const running = runAll(["node", "hang.test.mjs", "later.test.mjs"], { ...h.options, parallelism: () => 1 });
    h.advance(180000);
    await h.flush();
    if (failure.hangPs) {
      h.advance(1999);
      assert.deepEqual(h.kills, []);
      h.advance(1);
      await h.flush();
      assert.match(h.files.get("processes.txt"), /ps executable listing unavailable/);
      assert.equal(h.helpers.filter(x => x.command === "/usr/bin/sample").length, 0);
      assert.deepEqual(h.kills, [[100, "SIGTERM"]]);
      assert.ok(h.helpers.every(x => x.child.killed === "SIGKILL"));
      h.advance(5000);
      await h.flush();
      await h.close(1);
      assert.equal((await running).code, 1);
      assert.equal(h.timers.size, 0);
      continue;
    } else {
      h.advance(9999);
    }
    assert.deepEqual(h.kills, []);
    h.advance(1);
    assert.deepEqual(h.kills, [[100, "SIGTERM"]]);
    await h.flush();
    assert.ok(h.helpers.filter(x => failure.hangPs || x.command === "/usr/bin/sample").every(x => x.child.killed === "SIGKILL"));
    assert.deepEqual(h.signals, []);
    assert.equal(h.temp.size, 0);
    h.advance(5000);
    await h.flush();
    assert.deepEqual(h.kills, [[100, "SIGTERM"], [100, "SIGKILL"]]);
    await h.close(1);
    assert.equal((await running).code, 1);
    assert.equal(h.timers.size, 0);
  }
});

test("files completing before the start snapshot create no directories, helpers or artifacts", async () => {
  const h = diagnosticHarness();
  const running = runAll(["node", "pass.test.mjs"], h.options);
  await h.close(0);
  assert.equal((await running).code, 0);
  assert.equal(h.dirs.length, 0);
  assert.equal(h.temp.size, 0);
  assert.equal(h.helpers.length, 0);
  assert.equal(h.files.size, 0);
});

test("start snapshot is taken once, silently, and discarded on normal completion", async () => {
  const h = diagnosticHarness();
  const running = runAll(["node", "pass.test.mjs"], h.options);
  h.advance(1999);
  assert.equal(h.helpers.length, 0);
  h.advance(1);
  await h.flush();
  assert.equal(h.helpers.length, 1);
  assert.equal(h.helpers[0].command, "/bin/ps");
  h.advance(10000);
  await h.flush();
  assert.equal(h.helpers.length, 1);
  assert.equal(h.logs.length, 0);
  assert.equal(h.dirs.length, 0);
  await h.close(0);
  assert.equal((await running).code, 0);
  assert.equal(h.files.size, 0);
  assert.equal(h.timers.size, 0);
  assert.ok(h.logs.every(line => !line.includes("esbuild at start:")));
});

test("timeout writes start and timeout snapshots with exact in-group esbuild presence", async () => {
  for (const start of [false, true]) for (const timeout of [false, true]) {
    const rows = present => `104 100 100 00:01 S esbuild-helper\n105 200 200 00:01 S esbuild\n106 100 100 00:01 S ${present ? `${process.cwd()}/path with spaces/esbuild` : "not-esbuild"}\n`;
    const h = diagnosticHarness({ psRows: [rows(start), rows(timeout)] });
    const running = runAll(["node", "hang.test.mjs"], h.options);
    h.advance(2000);
    await h.flush();
    assert.equal(h.helpers.length, 1);
    assert.equal(h.files.size, 0);
    assert.equal(h.logs.length, 0);
    h.advance(178000);
    await h.flush();
    const summary = `esbuild at start: ${start ? "yes" : "no"}; at timeout: ${timeout ? "yes" : "no"}`;
    assert.equal(h.helpers.filter(x => x.command === "/bin/ps").length, 2);
    for (const [name, present] of [["processes-at-start.txt", start], ["processes.txt", timeout]]) {
      const listing = h.files.get(name);
      assert.match(listing, /100 1 100 03:00 S node/);
      assert.match(listing, /104 100 100 00:01 S esbuild-helper/);
      assert.doesNotMatch(listing, /105 200 200/);
      assert.equal(/^106 100 100 00:01 S esbuild$/m.test(listing), present);
      assertNoSecrets(listing);
    }
    assert.ok(h.files.get("processes.txt").split("\n").includes(summary));
    assert.equal(h.logs.filter(line => line.includes(summary)).length, 1);
    h.gone.add(100);
    await h.close(0);
    assert.equal((await running).code, 1);
    assert.equal(h.timers.size, 0);
  }
});

test("hung start snapshot is bounded and never delays file completion", async () => {
  for (const finishEarly of [false, true]) {
    const h = diagnosticHarness({ hangStart: true });
    const running = runAll(["node", "pass.test.mjs"], h.options);
    h.advance(2000);
    assert.equal(h.helpers.length, 1);
    if (!finishEarly) {
      h.advance(1999);
      assert.equal(h.helpers[0].child.killed, undefined);
      h.advance(1);
      assert.equal(h.helpers[0].child.killed, "SIGKILL");
    }
    await h.close(0);
    assert.equal((await running).code, 0);
    assert.equal(h.helpers[0].child.killed, "SIGKILL");
    assert.equal(h.timers.size, 0);
    assert.equal(h.files.size, 0);
    assert.equal(h.dirs.length, 0);
  }
});

test("timeout cancels an unfinished start snapshot without waiting for it", async () => {
  const h = diagnosticHarness({ hangStart: true, psRows: ["", "106 100 100 00:01 S esbuild\n"] });
  const running = runAll(["node", "hang.test.mjs"], { ...h.options, timeoutMs: 2500 });
  h.advance(2000);
  assert.equal(h.helpers.length, 1);
  h.advance(500);
  await h.flush();
  assert.equal(h.helpers[0].child.killed, "SIGKILL");
  assert.match(h.files.get("processes-at-start.txt"), /ps executable listing unavailable/);
  assert.match(h.files.get("processes.txt"), /esbuild at start: no; at timeout: yes/);
  assert.deepEqual(h.kills, [[100, "SIGTERM"]]);
  h.gone.add(100);
  await h.close(0);
  assert.equal((await running).code, 1);
  assert.equal(h.timers.size, 0);
});

test("an interruption cancels in-flight diagnostics and preserves existing signal escalation", async () => {
  const h = diagnosticHarness({ hangPs: true });
  const running = runAll(["node", "hang.test.mjs", "later.test.mjs"], { ...h.options, parallelism: () => 1 });
  h.advance(180000);
  assert.equal(h.kills.length, 0);
  h.options.signals.emit("SIGINT");
  assert.deepEqual(h.kills, [[100, "SIGTERM"]]);
  assert.ok(h.helpers.every(x => x.child.killed === "SIGKILL"));
  h.options.signals.emit("SIGTERM");
  assert.deepEqual(h.kills, [[100, "SIGTERM"], [100, "SIGKILL"]]);
  assert.equal((await running).code, 130);
  assert.equal(h.children.length, 1);
  assert.equal(h.timers.size, 0);
});

test("interrupting hung native samples kills helpers and removes private staging", async () => {
  const h = diagnosticHarness({ hangSample: true });
  const running = runAll(["node", "hang.test.mjs"], h.options);
  h.advance(180000);
  await h.flush();
  assert.equal(h.temp.size, 1);
  assert.equal(h.helpers.filter(x => x.command === "/usr/bin/sample").length, 3);
  h.options.signals.emit("SIGINT");
  h.options.signals.emit("SIGTERM");
  await h.flush();
  assert.equal((await running).code, 130);
  assert.deepEqual(h.kills, [[100, "SIGTERM"], [100, "SIGKILL"]]);
  assert.ok(h.helpers.filter(x => x.command === "/usr/bin/sample").every(x => x.child.killed === "SIGKILL"));
  assert.equal(h.temp.size, 0);
  assert.deepEqual([...h.files.keys()].sort(), ["processes-at-start.txt", "processes.txt"]);
  assert.equal(h.timers.size, 0);
});

test("diagnostics off leaves NODE_OPTIONS untouched and runs no helpers", async () => {
  const h = diagnosticHarness();
  h.options.env = { NODE_OPTIONS: "--no-warnings" };
  const running = runAll(["node", "hang.test.mjs"], h.options);
  assert.equal(h.children[0].spawnOptions.env.NODE_OPTIONS, process.env.NODE_OPTIONS);
  h.advance(180000);
  assert.deepEqual(h.kills, [[100, "SIGTERM"]]);
  assert.equal(h.helpers.length, 0);
  assert.equal(h.dirs.length, 0);
  h.gone.add(100);
  await h.close(0, null, "SIGTERM");
  assert.equal((await running).code, 1);
});

test("real run: reports and SIGUSR2 behave normally; timeout artifacts are allowlisted", { timeout: 30000 }, t => {
  const dir = mkdtempSync(join(tmpdir(), "lpq77-diag-"));
  try {
    const diag = join(dir, "diagnostics with spaces");
    const reportFile = join(dir, "report.test.mjs");
    const signalFile = join(dir, "signal.test.mjs");
    const hangFile = join(dir, "hang.test.mjs");
    writeFileSync(reportFile, `import assert from "node:assert/strict";
      import test from "node:test";
      test("report", () => {
      process.chdir(${JSON.stringify(dir)});
      assert.equal(process.report.reportOnSignal, false);
      assert.ok(process.report.writeReport());
      });
    `);
    writeFileSync(signalFile, `import assert from "node:assert/strict";
      import test from "node:test";
      test("signal", async () => {
      assert.equal(process.report.reportOnSignal, false);
      const received = new Promise((resolve, reject) => {
        const deadline = setTimeout(() => reject(new Error("SIGUSR2 not received")), 1000);
        process.once("SIGUSR2", () => { clearTimeout(deadline); resolve(); });
      });
      process.kill(process.pid, "SIGUSR2");
      await received;
      });
    `);
    writeFileSync(hangFile, `import { spawn } from "node:child_process";
      spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", ${JSON.stringify(sensitive)}], { env: {}, stdio: "ignore" });
      setInterval(() => {}, 1000);
    `);
    const run = (...files) => spawnSync(process.execPath, ["scripts/test-chunks.mjs", process.execPath, ...files], {
      // The fixture intentionally writes a normal report. Give it only
      // synthetic environment data, not the invoking shell's credentials.
      env: { NODE_OPTIONS: "", TEST_FILE_TIMEOUT_S: "2", TEST_DIAG_DIR: diag, SYNTHETIC_DIAG_SECRET: "fake-env-value" },
      encoding: "utf8", timeout: 22000, stdio: "pipe",
    });
    const passing = run(reportFile, signalFile);
    assert.equal(passing.status, 0, passing.stderr);
    assert.equal(existsSync(diag), false, "passing runs leave no diagnostic directory");
    const failure = run(hangFile);
    assert.equal(failure.status, 1, failure.stderr);
    assert.match(failure.stderr, /TIMEOUT after 2s/);
    const folder = join(diag, readdirSync(diag)[0]);
    const entries = readdirSync(folder);
    assert.ok(entries.includes("processes.txt"));
    const listing = readFileSync(join(folder, "processes.txt"), "utf8");
    if (!listing.includes("ps executable listing unavailable")) {
      assert.ok(listing.split("\n").filter(row => /^\d+ .* node(?:js)?$/.test(row)).length >= 2, "runner and scrubbed-env grandchild listed");
    }
    assert.ok(entries.includes("processes-at-start.txt"));
    assert.ok(entries.every(name => name === "processes.txt" || name === "processes-at-start.txt" || /^\d+\.sample\.txt$/.test(name)));
    for (const name of entries) assertNoSecrets(readFileSync(join(folder, name), "utf8"));
    // A successful sample with an unrecognized shape is a regression, not
    // an OS permissions failure that the sandbox can excuse.
    assert.doesNotMatch(failure.stderr, /no recognized native call graph/);
    if (!entries.some(name => name.endsWith(".sample.txt"))) t.diagnostic("native sample unavailable (platform or process-inspection permissions); injected samples cover parsing");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Node and tsx run successful tests unchanged with diagnostics enabled", { timeout: 25000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "lpq77-diag-pass-"));
  try {
    const file = join(dir, "pass.test.mjs");
    const fileTs = join(dir, "pass.test.ts");
    const source = 'import test from "node:test"; import assert from "node:assert/strict"; test("unchanged", () => assert.equal(2 + 2, 4));';
    writeFileSync(file, source);
    writeFileSync(fileTs, source);
    for (const cmd of [[process.execPath, "--test", file], [process.execPath, "--import", "tsx", "--test", fileTs],
      ["node_modules/.bin/tsx", "--test", fileTs], [process.execPath, "node_modules/.bin/tsx", "--test", fileTs],
      [process.execPath, "--no-warnings", "node_modules/.bin/tsx", "--test", fileTs],
      [process.execPath, "--max-old-space-size=4096", "node_modules/tsx/dist/cli.mjs", "--test", fileTs]]) {
      const env = { ...process.env, TEST_DIAG_DIR: "", TEST_FILE_TIMEOUT_S: "10" };
      delete env.NODE_TEST_CONTEXT;
      const run = diag => spawnSync(process.execPath, ["scripts/test-chunks.mjs", ...cmd], {
        env: { ...env, TEST_DIAG_DIR: diag },
        encoding: "utf8", timeout: 15000, stdio: "pipe",
      });
      const baseline = run("");
      const enabled = run(join(dir, "diag"));
      assert.equal(baseline.status, 0, baseline.stderr);
      assert.equal(enabled.status, 0, enabled.stderr);
      assert.match(enabled.stderr, /ok 1 - unchanged/);
      assert.equal(existsSync(join(dir, "diag")), false);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("test:unit: every actual chunk prefix becomes a standalone Node process with the tsx loader and TAP", () => {
  const chunks = listSuite("unit");
  assert.equal(chunks.length, 5);
  for (const { prefix } of chunks) {
    const runner = prefix[0] === "tsx" ? process.execPath : "node";
    assert.deepEqual(inProcessPrefix(prefix), [runner, "--import", "tsx", "--test-reporter=tap"], prefix.join(" "));
  }
});

test("test:unit: every browser-launching test file runs only in the last chunk, one file at a time; no file is listed twice", () => {
  const command = JSON.parse(readFileSync("package.json", "utf8")).scripts["test:unit"];
  assert.equal(command, "node scripts/run-test-lists.mjs unit");
  const chunks = listSuite("unit").map(({ prefix, files }) => [...prefix, ...files]);
  const last = chunks.at(-1);
  assert.deepEqual(last.slice(0, 6), ["node", "--import", "tsx", "--test", "--test-concurrency=1", "--test-force-exit"]);
  const files = chunks.flat().filter(word => /\.test\.(?:tsx?|mjs)$/.test(word));
  assert.equal(new Set(files).size, files.length, "a file listed twice");
  const launches = path => /\b(?:launchListBrowser|launchMountedBrowser|chromium\.launch)\(/.test(readFileSync(path, "utf8"));
  for (const [index, chunk] of chunks.entries()) for (const file of chunk.filter(word => /\.test\.(?:tsx?|mjs)$/.test(word))) {
    if (file === "scripts/test-chunks.test.mjs") continue;
    assert.equal(launches(file), index === chunks.length - 1, `${file} (chunk ${index + 1})`);
  }
});

test("mounted-chrome.sh: adds MacAppCodeSignClone to Playwright's own --disable-features list, keeps every other argument", () => {
  const dir = mkdtempSync(join(tmpdir(), "lpq77-chrome-"));
  const fake = join(dir, "chrome");
  writeFileSync(fake, "#!/bin/sh\nfor a; do printf '%s\\n' \"$a\"; done\n"); chmodSync(fake, 0o755);
  const run = (...args) => execFileSync("scripts/mounted-chrome.sh", args, { encoding: "utf8", env: { ...process.env, MOUNTED_CHROME_BIN: fake } }).trimEnd().split("\n");
  assert.deepEqual(run("--headless", "--disable-features=A,B", "--user-data-dir=/tmp/x y", "--remote-debugging-pipe"),
    ["--headless", "--disable-features=A,B,MacAppCodeSignClone", "--user-data-dir=/tmp/x y", "--remote-debugging-pipe"]);
  assert.deepEqual(run("--headless"), ["--headless", "--disable-features=MacAppCodeSignClone"], "no list: one switch, never a second list");
  assert.ok(readdirSync("scripts").includes("mounted-chrome.sh"));
});
