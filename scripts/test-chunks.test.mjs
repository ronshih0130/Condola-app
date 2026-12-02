// LPQ-77: the test:unit chunk runner and the mounted-browser layout of test:unit.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, chmodSync, rmSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import test from "node:test";
import { runAll, splitChunks, splitCommand, poolSize } from "./test-chunks.mjs";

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

test("poolSize uses the chunk concurrency or available parallelism minus one, with a floor of one", () => {
  assert.equal(poolSize(["node", "--test-concurrency=1"], () => 24), 1);
  assert.equal(poolSize(["tsx", "--test-concurrency=3"], () => 24), 3);
  assert.equal(poolSize(["tsx", "--test"], () => 8), 7);
  assert.equal(poolSize(["tsx", "--test"], () => 1), 1);
  assert.throws(() => poolSize(["tsx", "--test-concurrency=0"]), /invalid test concurrency/);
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
      if (!options.env.TEST_DIAG_DIR) {
        assert.deepEqual(spawnOptions, { detached: true, stdio: ["ignore", "pipe", "pipe"] });
      } else {
        assert.deepEqual({ detached: spawnOptions.detached, stdio: spawnOptions.stdio }, { detached: true, stdio: ["ignore", "pipe", "pipe"] });
      }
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
  const close = async (index, code = 0, signal = null) => {
    children[index].child.emit("close", code, signal);
    await flush();
  };
  return { options, children, logs, kills, gone, probes, advance, flush, close, signals, timers };
}

test("runAll isolates a stalled file, kills its group at the limit and grace, and runs every later file and chunk", async () => {
  const h = harness();
  const running = runAll(["tsx", "--test", "--test-concurrency=1", "hang.test.ts", "later.test.ts", "&&", "node", "--test", "next.test.mjs"], h.options);
  assert.equal(h.children.length, 1);
  assert.deepEqual(h.children[0].args, ["--test", "--test-concurrency=1", "hang.test.ts"]);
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
  h.children[0].child.stderr.emit("data", "a stderr");
  h.children[1].child.stderr.emit("data", "b stderr");
  assert.deepEqual(h.logs, []);
  await h.close(1);
  assert.equal(h.children.length, 3);
  await h.close(0);
  await h.close(2);
  assert.equal((await running).code, 0);
  assert.deepEqual(h.logs, [
    "# test-file b.test.ts\nb stdout\nb stderr\n# test-file b.test.ts exit=0 seconds=0",
    "# test-file a.test.ts\na stdout\na stderr\n# test-file a.test.ts exit=0 seconds=0",
    "# test-file c.test.ts\n# test-file c.test.ts exit=0 seconds=0",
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
  assert.match(h.logs[0], /could not start tsx: no such command/);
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

// Fake helpers and filesystem exercise the actual capture path without putting
// synthetic environment values on disk or invoking real process inspection.
function diagnosticHarness({ hangPs = false, hangSample = false, hangReport = false } = {}) {
  const h = harness();
  const helpers = [], signals = [], files = new Map(), fifoPaths = [];
  const report = pid => JSON.stringify({
    header: { processId: pid, commandLine: ["node", "--api-key", "fake-argument-value"] },
    javascriptStack: { stack: Array.from({ length: 18 }, (_, i) => `frame ${i}`) },
    libuv: [{ type: "timer", is_active: true }, { type: "timer", is_active: false }, { type: "tcp", is_active: true }],
    environmentVariables: { FAKE_TOKEN: "fake-env-value" },
    workers: [{ environmentVariables: { FAKE_PASSWORD: "fake-worker-value" }, header: { commandLine: ["node", "--secret", "fake-nested-argument"] } }],
  });
  let catIndex = 0;
  Object.assign(h.options, {
    env: { TEST_DIAG_DIR: "/fake/diag dir", NODE_OPTIONS: "--no-warnings" },
    io: {
      mkdirSync() {},
      mkdtempSync(path) { return path + "unique"; },
      writeFileSync(path, body) { files.set(basename(path), body); },
      existsSync(path) { return path === "/usr/bin/sample"; },
    },
    makeFifo(path) { fifoPaths.push(path); },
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
      if (command === "/bin/ps" && !hangPs) {
        respond(args.at(-1).endsWith("comm=")
          ? "100 100 /path with spaces/node\n101 100 node\n102 100 /bin/sh\n200 200 node\n"
          : "100 1 100 03:00 S node --api-key fake-secret-value\n101 100 100 03:00 S node postgres://fake:creds@host/db\n102 100 100 03:00 S sh " + "a".repeat(400) + "\n200 1 200 00:01 S other\n");
      } else if (command === "/bin/cat" && !hangReport) respond(report(100 + catIndex++));
      else if (command === "/usr/bin/sample" && !hangSample) respond("");
      return child;
    },
  });
  return { ...h, helpers, signals, files, fifoPaths };
}

test("timeout diagnostics inspect the owned group, signal every Node, redact before writing, then TERM", async () => {
  const h = diagnosticHarness();
  const running = runAll(["node", "src/../hang.test.mjs"], h.options);
  const nodeOptions = h.children[0].spawnOptions.env.NODE_OPTIONS;
  assert.match(nodeOptions, /^--no-warnings --report-on-signal --report-signal=SIGUSR2 --report-directory="/);
  assert.match(nodeOptions, /--report-filename=report.fifo$/);
  assert.equal(h.fifoPaths.length, 1);
  assert.equal(h.helpers.length, 0);
  h.advance(180000);
  assert.equal(h.kills.length, 0, "no TERM before diagnostics");
  await h.flush();
  assert.deepEqual(h.signals, [[100, "SIGUSR2"], [101, "SIGUSR2"]]);
  assert.equal(h.helpers.filter(x => x.command === "/usr/bin/sample").length, 2);
  assert.deepEqual(h.kills, [[100, "SIGTERM"]]);
  assert.match(h.files.get("processes.txt"), /100 1 100 03:00 S node \[REDACTED\]/);
  assert.match(h.files.get("processes.txt"), /101 100 100 03:00 S node \[REDACTED\]/);
  assert.equal(h.files.get("processes.txt").split("\n")[3].split(" ").slice(5).join(" ").length, 300);
  assert.doesNotMatch(h.files.get("processes.txt"), /fake|200 1 200/);
  for (const pid of [100, 101]) {
    const raw = h.files.get(`${pid}.report.json`);
    assert.doesNotMatch(raw, /environmentVariables|fake-env-value|fake-worker-value|fake-argument-value|fake-nested-argument/);
    assert.ok(JSON.parse(raw).javascriptStack);
  }
  const logs = h.logs.join("\n");
  assert.match(logs, /# test-file src\/\.\.\/hang.test.mjs diagnostics: /);
  assert.match(logs, /timer=2 \(active=1\), tcp=1 \(active=1\)/);
  assert.match(logs, /frame 14/);
  assert.doesNotMatch(logs, /frame 15|fake-/);
  h.gone.add(100);
  await h.close(0, null, "SIGTERM");
  assert.equal((await running).results[0].code, 124);
  assert.equal(h.timers.size, 0);
});

test("timeout diagnosis is bounded even when process listing, report readers or native samples hang", async () => {
  for (const failure of [{ hangPs: true, hangReport: true, hangSample: true }, { hangReport: true, hangSample: true }]) {
    const h = diagnosticHarness(failure);
    const running = runAll(["node", "hang.test.mjs", "later.test.mjs"], { ...h.options, parallelism: () => 1 });
    h.advance(180000);
    await h.flush();
    if (failure.hangPs) {
      h.advance(2000);
      await h.flush();
      assert.match(h.files.get("processes.txt"), /ps command listing unavailable/);
      h.advance(5000);
      await h.flush();
      assert.deepEqual(h.signals, [[100, "SIGUSR2"]]);
      h.advance(2999);
    } else {
      h.advance(2500);
      await h.flush();
      h.advance(2500);
      await h.flush();
      assert.deepEqual(h.signals, [[100, "SIGUSR2"], [101, "SIGUSR2"]]);
      assert.ok(h.helpers.filter(x => x.command === "/bin/cat").every(x => x.child.killed === "SIGKILL"));
      h.advance(4999);
    }
    assert.deepEqual(h.kills, []);
    h.advance(1);
    assert.deepEqual(h.kills, [[100, "SIGTERM"]]);
    await h.flush();
    assert.ok(h.helpers.filter(x => failure.hangPs || x.command === "/usr/bin/sample" || x.command === "/bin/cat").every(x => x.child.killed === "SIGKILL"));
    h.advance(5000);
    await h.flush();
    assert.deepEqual(h.kills, [[100, "SIGTERM"], [100, "SIGKILL"]]);
    await h.close(1);
    assert.equal((await running).code, 1);
    assert.equal(h.timers.size, 0);
  }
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

test("diagnostics off leaves NODE_OPTIONS untouched and runs no helpers", async () => {
  const h = diagnosticHarness();
  h.options.env = { NODE_OPTIONS: "--no-warnings" };
  const running = runAll(["node", "hang.test.mjs"], h.options);
  assert.equal(Object.hasOwn(h.children[0].spawnOptions, "env"), false);
  h.advance(180000);
  assert.deepEqual(h.kills, [[100, "SIGTERM"]]);
  assert.equal(h.helpers.length, 0);
  assert.equal(h.fifoPaths.length, 0);
  h.gone.add(100);
  await h.close(0, null, "SIGTERM");
  assert.equal((await running).code, 1);
});

test("real timeout: native Node signal report is saved without any environment section", { timeout: 25000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "lpq77-diag-"));
  try {
    const file = join(dir, "hang.test.mjs");
    const diag = join(dir, "diagnostics with spaces");
    writeFileSync(file, "setInterval(() => {}, 1000);");
    let failure;
    try {
      execFileSync(process.execPath, ["scripts/test-chunks.mjs", process.execPath, file], {
        env: { ...process.env, TEST_FILE_TIMEOUT_S: "2", TEST_DIAG_DIR: diag, SYNTHETIC_DIAG_SECRET: "fake-env-value" },
        encoding: "utf8", timeout: 22000, stdio: "pipe",
      });
    } catch (err) { failure = err; }
    assert.equal(failure?.status, 1, failure?.stderr);
    assert.match(failure.stderr, /TIMEOUT after 2s/);
    const folder = join(diag, readdirSync(diag)[0]);
    const entries = readdirSync(folder);
    const staging = entries.find(name => name.startsWith(".report-"));
    assert.ok(staging);
    const rawPaths = readdirSync(join(folder, staging));
    assert.deepEqual(rawPaths, ["report.fifo"]);
    assert.ok(lstatSync(join(folder, staging, rawPaths[0])).isFIFO(), "raw report is never a regular file");
    const reports = entries.filter(name => name.endsWith(".report.json"));
    assert.ok(reports.length > 0, failure.stderr);
    for (const name of reports) {
      const raw = readFileSync(join(folder, name), "utf8");
      assert.ok(JSON.parse(raw).javascriptStack);
      assert.doesNotMatch(raw, /environmentVariables|fake-env-value/);
    }
    assert.doesNotMatch(failure.stderr, /environmentVariables|fake-env-value/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("Node and tsx accept diagnostic NODE_OPTIONS without changing successful tests", { timeout: 25000 }, t => {
  const dir = mkdtempSync(join(tmpdir(), "lpq77-diag-pass-"));
  try {
    const file = join(dir, "pass.test.mjs");
    const fileTs = join(dir, "pass.test.ts");
    const source = 'import test from "node:test"; import assert from "node:assert/strict"; test("unchanged", () => assert.equal(2 + 2, 4));';
    writeFileSync(file, source);
    writeFileSync(fileTs, source);
    for (const cmd of [[process.execPath, "--test", file], [process.execPath, "--import", "tsx", "--test", fileTs], [process.execPath, "node_modules/.bin/tsx", "--test", fileTs]]) {
      const env = { ...process.env, TEST_DIAG_DIR: "", TEST_FILE_TIMEOUT_S: "10" };
      delete env.NODE_TEST_CONTEXT;
      const run = diag => spawnSync(process.execPath, ["scripts/test-chunks.mjs", ...cmd], {
        env: { ...env, TEST_DIAG_DIR: diag },
        encoding: "utf8", timeout: 15000, stdio: "pipe",
      });
      const baseline = run("");
      const enabled = run(join(dir, "diag"));
      // The local agent sandbox may deny tsx CLI's Unix socket, independently
      // of report flags. Still verify that enabling diagnostics changes neither
      // that result nor Node's acceptance of NODE_OPTIONS.
      if (cmd.includes("node_modules/.bin/tsx") && /listen EPERM: operation not permitted.*tsx-.*\.pipe/.test(baseline.stderr)) {
        assert.equal(enabled.status, baseline.status);
        assert.match(enabled.stderr, /listen EPERM: operation not permitted.*tsx-.*\.pipe/);
        t.diagnostic("tsx CLI execution blocked by sandbox IPC; Node --import tsx tests passed");
      } else {
        assert.equal(baseline.status, 0, baseline.stderr);
        assert.equal(enabled.status, 0, enabled.stderr);
        assert.match(enabled.stderr, /ok 1 - unchanged/);
      }
      assert.doesNotMatch(enabled.stderr, /not allowed in NODE_OPTIONS/);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const scriptWords = command => command.split(/\s+/).map(word => word === "'&&'" ? "&&" : word);
test("test:unit: every browser-launching test file runs only in the last chunk, one file at a time; no file is listed twice", () => {
  const command = JSON.parse(readFileSync("package.json", "utf8")).scripts["test:unit"];
  assert.ok(command.startsWith("node scripts/test-chunks.mjs "), command.slice(0, 60));
  assert.ok(!/(^|\s)&&(\s|$)/.test(command), "no unquoted shell && that would drop later chunks");
  const chunks = splitChunks(scriptWords(command).slice(2));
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
