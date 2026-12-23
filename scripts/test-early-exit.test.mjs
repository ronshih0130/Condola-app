import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// The database lists run under `node --test`. There, a file that ends its own process with code 0
// counts as one passed test, and the tests after that point never run. (Unit files are safe: the unit
// runner fails a file without a complete final summary.)
const earlyExit = /\bprocess\s*(?:\?\.|\.)\s*(?:exit|reallyExit)\b(?!Code)|\bprocess\s*(?:\?\.)?\[\s*["'`](?:exit|reallyExit)["'`]|import\s[^;"']*\{[^}]*\bexit\b[^}]*\}\s*from\s*["'](?:node:)?process["']|\{[^{}]*\bexit\b[^{}]*\}\s*=\s*process\b/;
// Command-line programs: they do this only when started directly.
const allowed = new Map([['e2e/b005-s1-accept-fixtures.ts', 2], ['e2e/mgt172-visual-fixtures.ts', 2],
  ['e2e/mgt173-visual-fixtures.ts', 2], ['src/server/seed.ts', 1]]);
const root = new URL('../', import.meta.url);

test('the pattern finds the usual ways to end the process and nothing else', () => {
  for (const line of ['process.exit(0)', 'process . exit()', 'process?.exit(0)', 'process["exit"](0)', "process['reallyExit'](0)",
    'const stop = process.exit;', 'import { exit } from "node:process";', 'import process, { exit } from "node:process";', 'const { exit } = process;', "import { env, exit as stop } from 'process';"]) assert.match(line, earlyExit);
  for (const line of ['process.exitCode = 1', 'process.on("exit", stop)', 'child.exit()', 'import { env } from "node:process";', 'const { env } = process;']) assert.doesNotMatch(line, earlyExit);
});

test('no test or code that tests load can end the process early', () => {
  // Tests also load helpers from tests/ and e2e/.
  const files = ['src', 'tests', 'e2e'].flatMap(directory => readdirSync(new URL(directory + '/', root), { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile() && /\.(?:[cm]?[jt]s|[jt]sx)$/.test(entry.name))
    .map(entry => `${entry.parentPath}/${entry.name}`);
  assert.ok(files.length > 1000, `only ${files.length} files found`);
  const found = new Map();
  for (const file of files) {
    let text;
    // Another test may remove its own temporary file between the listing and the read.
    try { text = readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    const count = text.split(new RegExp(earlyExit, 'g')).length - 1;
    if (count) found.set(relative(fileURLToPath(root), file), count);
  }
  assert.deepEqual([...found].sort(), [...allowed],
    'process.exit would skip the remaining tests and still pass. Throw an error or set process.exitCode instead.');
});
