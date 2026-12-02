// LPQ-77: the test:unit chunk runner and the mounted-browser layout of test:unit.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
    signals, now: () => time, timeoutMs: 180000, parallelism: () => 3,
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
      assert.deepEqual(spawnOptions, { detached: true, stdio: ["ignore", "pipe", "pipe"] });
      const child = new EventEmitter();
      child.pid = children.length + 100;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdout.destroy = child.stderr.destroy = () => {};
      children.push({ command, args, child });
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
