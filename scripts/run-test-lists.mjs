// Single inventory for the unit runner, full RLS chain and both shard planners.
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { runAll, SEPARATOR } from './test-chunks.mjs';

const repo = new URL('../', import.meta.url);
const testPattern = /^(?:src|scripts)\/[\w./\[\]-]+\.test\.(?:tsx?|mjs)$/;
const unitPrefixes = [
  'tsx --test --test-force-exit',
  'tsx --test --test-force-exit',
  'tsx --test --test-force-exit',
  'node --import tsx --test --test-force-exit',
  'node --import tsx --test --test-concurrency=1 --test-force-exit',
];
const rlsPrefixes = [
  'tsx --test',
  'tsx --test --test-concurrency=1',
  'node --import tsx --test --test-concurrency=1',
];

/** @typedef {{prefix: string[], files: string[]}} Batch */

function manifests(directory, allowed, root) {
  const dir = new URL(`tests/lists/${directory}/`, root);
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  if (!entries.length) throw new Error(`Empty test list directory: ${directory}`);
  return entries.map(entry => {
    const name = `${directory}/${entry.name}`;
    if (!entry.isFile() || !/^[\w.-]+\.txt$/.test(entry.name)) throw new Error(`Unexpected test list entry: ${name}`);
    const [command, ...files] = readFileSync(new URL(entry.name, dir), 'utf8').trim().split(/\r?\n/);
    if (!allowed.includes(command) || !files.length) throw new Error(`Invalid prefix or empty test list: ${name}`);
    for (const file of files) {
      if (!testPattern.test(file) || file.split('/').some(part => part === '.' || part === '..' || part === '')) {
        throw new Error(`Invalid test path in ${name}: ${file}`);
      }
      if (!statSync(new URL(file, root), { throwIfNoEntry: false })?.isFile()) throw new Error(`Missing test file: ${file} (in ${name})`);
    }
    return { prefix: command.split(' '), files };
  });
}

function checkDirectories(directory, expected, root) {
  const actual = readdirSync(new URL(`tests/lists/${directory}/`, root)).sort();
  if (actual.join(' ') !== [...expected].sort().join(' ')) throw new Error(`Unexpected chunk directories in ${directory}: ${actual.join(', ')}`);
}

function testFiles(directory, root) {
  return readdirSync(new URL(`${directory}/`, root), { withFileTypes: true }).flatMap(entry => {
    const file = `${directory}/${entry.name}`;
    return entry.isDirectory() ? testFiles(file, root) : entry.isFile() && /\.test\.(?:tsx?|mjs)$/.test(entry.name) ? [file] : [];
  });
}

/** @param {URL} [root] */
export function loadTestLists(root = repo) {
  const chunks = unitPrefixes.map((_, i) => String(i + 1).padStart(2, '0'));
  const phases = ['before-base', 'b021-base', 'after-base'];
  const suites = readdirSync(new URL('tests/lists/', root)).sort();
  if (suites.join(' ') !== 'rls unit') throw new Error(`Unexpected suite directories: ${suites.join(', ')}`);
  checkDirectories('unit', chunks, root);
  checkDirectories('rls', phases, root);
  const unit = chunks.map((chunk, i) => ({
    prefix: unitPrefixes[i].split(' '),
    files: manifests(`unit/${chunk}`, [unitPrefixes[i]], root).flatMap(batch => batch.files),
  }));
  const [before, base, after] = phases.map(phase => manifests(`rls/${phase}`, rlsPrefixes, root));
  const rls = [...before, ...base, ...after];

  const seen = new Set();
  for (const file of [...unit, ...rls].flatMap(batch => batch.files)) {
    if (seen.has(file)) throw new Error(`Duplicate test file: ${file}`);
    seen.add(file);
  }
  // Standalone specialty scripts (worker, webkit, preflight, etc.) remain valid.
  const { scripts } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  for (const command of Object.values(scripts)) {
    for (const match of command.matchAll(/(?:^|[\s"'])(?:\.\/)?((?:src|scripts)\/[^\s"']+\.test\.(?:tsx?|mjs))(?=$|[\s"';&|])/g)) seen.add(match[1]);
  }
  const missing = [...testFiles('src', root), ...testFiles('scripts', root)].filter(file => !seen.has(file)).sort();
  if (missing.length) throw new Error(`Unregistered tests: add each to the appropriate test list or specialty script:\n${missing.join('\n')}`);
  return { unit, rls, 'rls:b021-base': base, before, after };
}

/** @param {'unit'|'rls'|'rls:b021-base'} suite @returns {Batch[]} */
export function listSuite(suite, root = repo) {
  if (!['unit', 'rls', 'rls:b021-base'].includes(suite)) throw new Error(`Unknown test suite: ${suite}`);
  return loadTestLists(root)[suite];
}

// Keep the nested npm lifecycle as well as the exact RLS invocation boundaries.
// The full chain validates all its lists before starting; the base command also
// validates them when invoked independently.
export function rlsCommands(suite, lists = loadTestLists()) {
  const commands = batches => batches.map(({ prefix, files }) => [...prefix, ...files]);
  if (suite === 'rls:b021-base') return commands(lists[suite]);
  if (suite !== 'rls') throw new Error(`Unknown RLS suite: ${suite}`);
  return [...commands(lists.before), ['npm', 'run', 'test:rls:b021-base'], ...commands(lists.after)];
}

export function runRls(commands, spawn = spawnSync) {
  // Match the legacy && chain's first-failure exit status.
  for (const [executable, ...args] of commands) {
    const result = spawn(executable, args, { stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.signal || result.status !== 0) return { status: result.status ?? 1, signal: result.signal };
  }
  return { status: 0, signal: null };
}

async function main() {
  const [suite, ...args] = process.argv.slice(2);
  if (args.length && !(args.length === 1 && args[0] === '--list')) throw new Error('Usage: run-test-lists.mjs unit|rls|rls:b021-base [--list]');
  const batches = listSuite(suite);
  if (args[0] === '--list') {
    console.log(JSON.stringify(batches, null, 2));
    return;
  }
  if (suite === 'unit') {
    process.exitCode = (await runAll(batches.flatMap((batch, i) => [...(i ? [SEPARATOR] : []), ...batch.prefix, ...batch.files]))).code;
    return;
  }
  const result = runRls(rlsCommands(suite));
  if (result.signal) process.kill(process.pid, result.signal);
  else process.exitCode = result.status;
}

// Compare real paths: a symlinked invocation path (e.g. macOS /tmp -> /private/tmp) must still run, never exit 0 silently.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch(error => { console.error(`test-lists: ${error.message}`); process.exitCode = 2; });
}
