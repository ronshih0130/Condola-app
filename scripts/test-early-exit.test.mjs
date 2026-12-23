import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

// The database lists run under `node --test`. There, a file that ends its own process with code 0
// counts as one passed test, and the tests after that point never run. (Unit files are safe: the unit
// runner fails a file without a complete final summary.)
const earlyExit = /\bprocess\s*(?:\?\.|\.)\s*(?:exit|reallyExit)\b(?!Code)|\bprocess\s*(?:\?\.)?\[\s*["'`](?:exit|reallyExit)["'`]|import\s*\{[^}]*\bexit\b[^}]*\}\s*from\s*["'](?:node:)?process["']/;
// Command-line only: runs when started directly and ends with code 1.
const allowed = new Map([['src/server/seed.ts', 1]]);
const root = new URL('../', import.meta.url);

test('the pattern finds every way to end the process and nothing else', () => {
  for (const line of ['process.exit(0)', 'process . exit()', 'process?.exit(0)', 'process["exit"](0)', "process['reallyExit'](0)",
    'const stop = process.exit;', 'import { exit } from "node:process";', "import { env, exit as stop } from 'process';"]) assert.match(line, earlyExit);
  for (const line of ['process.exitCode = 1', 'process.on("exit", stop)', 'child.exit()', 'import { env } from "node:process";']) assert.doesNotMatch(line, earlyExit);
});

test('no code under src can end a test process early', () => {
  const files = readdirSync(new URL('src/', root), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && /\.(?:[cm]?[jt]s|[jt]sx)$/.test(entry.name))
    .map(entry => `${entry.parentPath}/${entry.name}`);
  assert.ok(files.length > 1000, `only ${files.length} files found under src`);
  const found = new Map();
  for (const file of files) {
    const count = readFileSync(file, 'utf8').split(new RegExp(earlyExit, 'g')).length - 1;
    if (count) found.set(file.slice(file.lastIndexOf('/src/') + 1), count);
  }
  assert.deepEqual([...found].sort(), [...allowed],
    'process.exit would skip the remaining tests and still pass. Throw an error or set process.exitCode instead.');
});
