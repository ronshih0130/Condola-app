import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { listSuite, rlsCommands, runRls } from "./run-test-lists.mjs";

const root = new URL("../", import.meta.url);

test("package.json wires test:rls and test:rls:b021-base to the list runner", async () => {
  const { readFileSync } = await import("node:fs");
  const scripts = JSON.parse(readFileSync(new URL("package.json", root), "utf8")).scripts;
  assert.equal(scripts["test:rls"], "node scripts/run-test-lists.mjs rls");
  assert.equal(scripts["test:rls:b021-base"], "node scripts/run-test-lists.mjs rls:b021-base");
});

test("the runner still runs when invoked through a symlinked path", async () => {
  const { mkdtempSync, symlinkSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { spawnSync } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "test-lists-link-"));
  try {
    const link = join(dir, "scripts");
    symlinkSync(new URL("scripts", root).pathname, link);
    const out = spawnSync(process.execPath, [join(link, "run-test-lists.mjs"), "unit", "--list"], { cwd: new URL(".", root).pathname, encoding: "utf8" });
    assert.equal(out.status, 0, out.stderr);
    assert.ok(out.stdout.trim().length > 0, "a symlinked invocation must not exit 0 without output");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("test:rls (including b021-base) lists each existing test file exactly once", () => {
  const files = listSuite("rls").flatMap(batch => batch.files);
  const seen = new Set();
  for (const file of files) {
    assert.ok(!seen.has(file), `duplicate RLS test file: ${file}`);
    assert.ok(existsSync(new URL(file, root)), `missing RLS test file: ${file}`);
    seen.add(file);
  }
});

test("lists explicit entries before auto-collected tests and rejects duplicate, missing or invalid entries", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { pathToFileURL } = await import("node:url");
  const { loadTestLists } = await import("./run-test-lists.mjs");
  const directory = mkdtempSync(join(tmpdir(), "test-lists-fixture-"));
  const fixture = pathToFileURL(directory + "/");
  const write = (file, contents = "") => {
    const path = join(directory, file);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, contents);
  };
  try {
    write("scripts/special.test.mjs");
    write("src/special.test.ts");
    const worker = "src/server/id-worker.integration.test.ts";
    write(worker);
    write("package.json", JSON.stringify({ scripts: {
      specialty: "tsx --test src/special.test.ts scripts/special.test.mjs",
      "test:worker": `tsx --test ${worker}`,
    } }));
    write("tests/lists/not-in-ci.txt");
    const real = listSuite("unit");
    for (const [i, { prefix }] of real.entries()) {
      const file = `src/u${i}.test.ts`;
      write(file);
      write(`tests/lists/unit/0${i + 1}/100.txt`, `${prefix.join(" ")}\n${file}\n`);
    }
    for (const phase of ["before-base", "b021-base", "after-base"]) {
      write(`src/${phase}.test.ts`);
      write(`tests/lists/rls/${phase}/100.txt`, `tsx --test\nsrc/${phase}.test.ts\n`);
    }
    write("src/first.test.ts");
    const extra = "tests/lists/unit/01/001-pr.txt";
    write(extra, "tsx --test --test-force-exit\nsrc/first.test.ts\n");
    assert.deepEqual(loadTestLists(fixture).unit[0].files, [
      "src/first.test.ts", "src/u0.test.ts", "scripts/special.test.mjs", "src/special.test.ts",
    ]);
    write(extra, "tsx --test --test-force-exit\nsrc/u0.test.ts\n");
    assert.throws(() => loadTestLists(fixture), /Duplicate test file: src\/u0/);
    write(extra, "tsx --test --test-force-exit\nsrc/missing.test.ts\n");
    assert.throws(() => loadTestLists(fixture), /Missing test file: src\/missing/);
    write(extra, "tsx --test --test-force-exit\nsrc/first.test.ts\n");
    write("scripts/auto-collected.test.mjs");
    assert.deepEqual(loadTestLists(fixture).unit[0].files, [
      "src/first.test.ts", "src/u0.test.ts", "scripts/auto-collected.test.mjs", "scripts/special.test.mjs", "src/special.test.ts",
    ]);
    write(extra, "node --test\nsrc/first.test.ts\n");
    assert.throws(() => loadTestLists(fixture), /Invalid prefix/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("full RLS keeps the nested npm lifecycle, serial invocation boundaries and fail-fast behavior", () => {
  const direct = rlsCommands("rls");
  const base = rlsCommands("rls:b021-base");
  const nested = direct.filter(command => command[0] === "npm");
  assert.deepEqual(nested, [["npm", "run", "test:rls:b021-base"]]);
  const expanded = direct.flatMap(command => command[0] === "npm" ? base : [command]);
  assert.deepEqual(expanded, listSuite("rls").map(({ prefix, files }) => [...prefix, ...files]));
  const calls = [];
  const result = runRls(direct, (command, args, options) => {
    calls.push([command, ...args]);
    assert.deepEqual(options, { stdio: "inherit" });
    return { status: calls.length === 2 ? 17 : 0, signal: null };
  });
  assert.deepEqual(calls, direct.slice(0, 2));
  assert.deepEqual(result, { status: 17, signal: null });
});
