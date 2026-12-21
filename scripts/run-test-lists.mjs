// Single inventory for the unit runner, full RLS chain and both shard planners.
// Collect new tests after explicit entries. Add manifests only to override the defaults.
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runAll, runChunk, SEPARATOR, splitCommand } from './test-chunks.mjs';

const repo = new URL('../', import.meta.url);
const testPattern = /^(?:src|scripts)\/[\w./\[\]-]+\.test\.(?:tsx?|mjs)$/;
const rlsTestPattern = /^src\/.+\.integration\.test\.tsx?$/;
export const SHARED_CONDOLA_DEPENDENCY_KEY = 'shared-condola';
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

const exclusionsName = 'not-in-ci.txt';
// CI runs this exact path in its dedicated test:worker lane.
const workerCiFile = 'src/server/id-worker.integration.test.ts';
// The .test. suffix here identifies a Wrangler configuration.
const wranglerTestConfig = 'src/server/esign/wrangler.test.jsonc';
// Helper modules imported by tests; they contain no tests of their own.
// Listed by exact path so any other unclassified .test. file still fails closed.
const testHelperModules = new Set(['src/server/b062-owner-payments.test.fixture.ts']);

/** @typedef {{prefix: string[], files: string[], dependencyKey?: string}} Batch */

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
  return readdirSync(join(root, directory), { withFileTypes: true }).flatMap(entry => {
    const file = `${directory}/${entry.name}`;
    if (entry.isSymbolicLink()) throw new Error(`Unexpected symlink in test scan: ${file}`);
    if (entry.isDirectory()) return testFiles(file, root);
    if (!entry.isFile() || !entry.name.includes('.test.')) return [];
    if (entry.name.includes('.integration.test.') && !rlsTestPattern.test(file)) {
      throw new Error(`${file} matches no test collector`);
    }
    return [file];
  });
}

function validateWorkerScript(root, discovered) {
  const { scripts } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  const command = scripts?.['test:worker'];
  const args = typeof command === 'string' ? command.trim().split(/[ \t]+/) : [];
  const file = args.pop();
  if (file !== workerCiFile || !/^tsx --test(?: --test-timeout=\d+)?(?: --test-force-exit)?$/.test(args.join(' '))) {
    throw new Error(`test:worker must run only ${workerCiFile}`);
  }
  if (!discovered.has(file)) throw new Error(`Missing test file: ${file} (in test:worker)`);
}

/** @param {URL} [root] */
export function loadTestLists(root = repo) {
  const rootPath = fileURLToPath(root);
  const discovered = new Set(['src', 'scripts'].flatMap(directory => {
    if (lstatSync(join(rootPath, directory)).isSymbolicLink()) {
      throw new Error(`Unexpected symlink in test scan: ${directory}`);
    }
    return testFiles(directory, rootPath);
  }).sort());
  const notInCi = new Set(readFileSync(new URL(`tests/lists/${exclusionsName}`, root), 'utf8')
    .split(/\r?\n/).map(line => line.split('#', 1)[0].trim()).filter(Boolean));
  for (const file of notInCi) {
    if (!discovered.has(file)) throw new Error(`Missing test file: ${file} (in notInCi)`);
  }
  validateWorkerScript(root, discovered);

  const chunks = unitPrefixes.map((_, i) => String(i + 1).padStart(2, '0'));
  const phases = ['before-base', 'b021-base', 'after-base'];
  const suites = readdirSync(new URL('tests/lists/', root)).filter(entry => entry !== exclusionsName).sort();
  if (suites.join(' ') !== 'rls unit') throw new Error(`Unexpected suite directories: ${suites.join(', ')}`);
  checkDirectories('unit', chunks, root);
  checkDirectories('rls', phases, root);
  const unit = chunks.map((chunk, i) => ({
    prefix: unitPrefixes[i].split(' '),
    files: manifests(`unit/${chunk}`, [unitPrefixes[i]], root).flatMap(batch => batch.files),
  }));
  const [before, base, after] = phases.map(phase => manifests(`rls/${phase}`, rlsPrefixes, root));

  const explicit = new Set();
  for (const file of [...unit, ...before, ...base, ...after].flatMap(batch => batch.files)) {
    if (file === workerCiFile) throw new Error(`Test file listed in a manifest and test:worker: ${file}`);
    if (notInCi.has(file)) throw new Error(`Test file listed in CI and notInCi: ${file}`);
    if (explicit.has(file)) throw new Error(`Duplicate test file: ${file}`);
    explicit.add(file);
  }

  // Keep unclassified RLS tests together with other shared-state tests.
  const autoRls = { prefix: rlsPrefixes[1].split(' '), files: [], dependencyKey: SHARED_CONDOLA_DEPENDENCY_KEY };
  for (const file of discovered) {
    if (notInCi.has(file) || file === workerCiFile || file === wranglerTestConfig || testHelperModules.has(file)) continue;
    if (!testPattern.test(file)) throw new Error(`${file} matches no test collector`);
    if (explicit.has(file)) continue;
    if (rlsTestPattern.test(file)) autoRls.files.push(file);
    else if (file.startsWith('src/') && file.endsWith('.test.tsx')) unit[4].files.push(file);
    else if (file.endsWith('.test.ts') || file.endsWith('.test.mjs')) unit[0].files.push(file);
    else throw new Error(`${file} matches no test collector`);
  }
  if (autoRls.files.length) after.push(autoRls);

  return { unit, rls: [...before, ...base, ...after], 'rls:b021-base': base, before, after };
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

function summarize(commands, codes, log) {
  const failures = [];
  for (const [i, code] of codes.entries()) {
    if (!code) continue;
    const { prefix, files } = splitCommand(commands[i]);
    failures.push(`# segment ${i + 1}/${commands.length} exit=${code} command=${prefix.join(' ')}\n# files: ${files.join(' ')}`);
  }
  log(`# test-lists summary: total=${commands.length} run=${codes.length} failed=${failures.length}`);
  for (const failure of failures) log(failure);
  return codes.find(code => code !== 0) ?? 0;
}

export function runRls(commands, spawn = spawnSync, { keepGoing = false, log = console.error } = {}) {
  const codes = [];
  for (const [i, [executable, ...args]] of commands.entries()) {
    if (keepGoing) log(`# test-lists segment ${i + 1}/${commands.length}`);
    const result = spawn(executable, args, { stdio: 'inherit' });
    if (!keepGoing) {
      // Match the legacy && chain's first-failure exit status.
      if (result.error) throw result.error;
      if (result.signal || result.status !== 0) return { status: result.status ?? 1, signal: result.signal };
    } else {
      if (result.error) log(`# test-lists: ${result.error.message}`);
      codes.push(result.error ? 2 : result.status ?? 1);
    }
  }
  return { status: keepGoing ? summarize(commands, codes, log) : 0, signal: null };
}

export async function runUnit(commands, { keepGoing = false, run = runChunk, log = console.error } = {}) {
  const argv = commands.flatMap((command, i) => i ? [SEPARATOR, ...command] : command);
  let started = 0;
  const { code, results } = await runAll(argv, {
    log,
    run(command, options) {
      if (keepGoing) log(`# test-lists segment ${++started}/${commands.length}`);
      return run(command, options);
    },
  });
  if (!keepGoing) return code;
  // runAll already continues through failures, but normally collapses them to 1.
  const firstFailure = summarize(commands, results.map(result => result.code), log);
  return code === 130 || code === 143 ? code : firstFailure || code;
}

async function main() {
  const [suite, ...args] = process.argv.slice(2);
  if (args.length > 1 || (args.length && !['--list', '--keep-going'].includes(args[0]))) {
    throw new Error('Usage: run-test-lists.mjs unit|rls|rls:b021-base [--list|--keep-going]');
  }
  const batches = listSuite(suite);
  if (args[0] === '--list') {
    console.log(JSON.stringify(batches, null, 2));
    return;
  }
  const keepGoing = args[0] === '--keep-going';
  // Expand b021-base in keep-going mode so its nested fail-fast command cannot skip tests.
  const commands = suite === 'unit' || keepGoing
    ? batches.map(({ prefix, files }) => [...prefix, ...files])
    : rlsCommands(suite);
  if (suite === 'unit') {
    process.exitCode = await runUnit(commands, { keepGoing });
    return;
  }
  const result = runRls(commands, spawnSync, { keepGoing });
  if (result.signal) process.kill(process.pid, result.signal);
  else process.exitCode = result.status;
}

// Compare real paths: a symlinked invocation path (e.g. macOS /tmp -> /private/tmp) must still run, never exit 0 silently.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch(error => { console.error(`test-lists: ${error.message}`); process.exitCode = 2; });
}
