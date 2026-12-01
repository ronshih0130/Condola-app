// LPQ-77: the test:unit chunk runner and the mounted-browser layout of test:unit.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runAll, runChunk, splitChunks } from "./test-chunks.mjs";

test("splitChunks: '&&' separates chunks; an empty chunk is a configuration error", () => {
  assert.deepEqual(splitChunks(["tsx", "--test", "a.test.ts", "&&", "node", "b.test.ts"]), [["tsx", "--test", "a.test.ts"], ["node", "b.test.ts"]]);
  for (const bad of [[], ["&&", "a"], ["a", "&&"], ["a", "&&", "&&", "b"]]) assert.throws(() => splitChunks(bad), /empty chunk/);
});

test("runAll: every chunk runs even after a failure; the run fails when any chunk failed; nothing is retried", async () => {
  const ran = [], logs = [];
  const codes = { a: 0, b: 1, c: 0 };
  const result = await runAll(["a", "x.test.ts", "&&", "b", "&&", "c"], { run: async ([name]) => { ran.push(name); return codes[name]; }, log: line => logs.push(line), now: () => 0 });
  assert.deepEqual(ran, ["a", "b", "c"], "chunk c still runs after chunk b failed");
  assert.equal(result.code, 1);
  assert.match(logs.at(-1), /^# test-chunks FAIL: chunk 2\/3 exit=1; every chunk ran$/);
  assert.match(logs[0], /^# test-chunks chunk 1\/3 exit=0 seconds=0 files=1$/);
  const ok = await runAll(["a", "&&", "c"], { run: async () => 0, log: () => {}, now: () => 0 });
  assert.equal(ok.code, 0);
});

test("runChunk: real exit codes pass through; a command that cannot start fails", async () => {
  const signals = { on() {}, off() {} };
  assert.equal(await runChunk([process.execPath, "-e", "process.exit(3)"], { signals }), 3);
  assert.equal(await runChunk([process.execPath, "-e", ""], { signals }), 0);
  const warned = [];
  assert.equal(await runChunk(["condola-no-such-command-lpq77"], { signals, warn: line => warned.push(line) }), 127);
  assert.match(warned[0], /^test-chunks: could not start condola-no-such-command-lpq77: /);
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
