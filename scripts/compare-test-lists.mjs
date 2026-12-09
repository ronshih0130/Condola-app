// Migration receipt: compare exact argv/order, not just sets or file counts.
// Usage: node scripts/compare-test-lists.mjs [legacy-ref] [--json]
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { listUnits, assignShards, dependencyKey } from './rls-shards.mjs';

const ref = process.argv.slice(2).find(arg => arg !== '--json') ?? 'e7229763';
const json = process.argv.includes('--json');
const show = path => execFileSync('git', ['show', `${ref}:${path}`], { encoding: 'utf8' });
const oldPackage = show('package.json');
const { scripts } = JSON.parse(oldPackage);
const prefixAndFiles = command => {
  const words = command.trim().split(/\s+/);
  const first = words.findIndex(word => /\.test\.(?:tsx?|mjs)$/.test(word));
  if (first < 1) throw new Error(`Not a legacy invocation: ${command}`);
  return { prefix: words.slice(0, first), files: words.slice(first) };
};
function oldSuite(name) {
  const command = scripts[`test:${name}`];
  if (name === 'unit') {
    return command.replace(/^node scripts\/test-chunks\.mjs /, '').split(" '&&' ").map(prefixAndFiles);
  }
  return command.split(' && ').flatMap(part => part === 'npm run test:rls:b021-base'
    ? oldSuite('rls:b021-base') : [prefixAndFiles(part)]);
}
let differences = 0;
const evidence = {};
function compare(label, before, after, counts) {
  const equal = JSON.stringify(before) === JSON.stringify(after);
  differences += Number(!equal);
  evidence[label] = { before, after, equal };
  if (!json) {
    console.log(`${label}: ${counts(before)} -> ${counts(after)}; ${equal ? 'zero diff' : 'DIFF'}`);
    if (!equal) {
      const mismatches = Array.from({ length: Math.max(before.length, after.length) }, (_, i) => i)
        .filter(i => JSON.stringify(before[i]) !== JSON.stringify(after[i]));
      for (const i of mismatches) console.log(JSON.stringify({ index: i, before: before[i], after: after[i] }));
    }
  }
}
const countBatches = batches => `${batches.length} batches, ${batches.reduce((sum, batch) => sum + batch.files.length, 0)} files; per batch [${batches.map(batch => batch.files.length)}]`;
for (const name of ['unit', 'rls', 'rls:b021-base']) compare(name, oldSuite(name), JSON.parse(execFileSync(process.execPath, ['scripts/run-test-lists.mjs', name, '--list'], { encoding: 'utf8' })), countBatches);

const temp = mkdtempSync(join(tmpdir(), 'condola-list-compare-'));
try {
  // Use the actual old planner, not a second implementation of its algorithm.
  const oldModule = join(temp, 'rls-shards.mjs');
  writeFileSync(oldModule, show('scripts/rls-shards.mjs'));
  const old = await import(pathToFileURL(oldModule).href);
  const oldUnits = old.parseScripts(scripts);
  const units = listUnits();
  compare('RLS shard units', oldUnits, units, values => `${values.length} units`);
  let oldDurations, durations;
  const durationPath = 'scripts/rls-durations.json';
  if (execFileSync('git', ['ls-tree', ref, '--', durationPath], { encoding: 'utf8' }).trim()) oldDurations = JSON.parse(show(durationPath));
  try { durations = JSON.parse(readFileSync('scripts/rls-durations.json', 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  // RLS source files are untouched by this tooling migration.
  const sources = new Map(units.map(unit => [unit.file, readFileSync(unit.file, 'utf8')]));
  for (const n of [1, 2, 3]) {
    const before = old.assignShards(oldUnits, n, { durations: oldDurations, key: unit => old.dependencyKey(unit.file, sources.get(unit.file)) });
    const after = assignShards(units, n, { durations, key: unit => dependencyKey(unit.file, sources.get(unit.file)) });
    compare(`Mac RLS shards N=${n}`, before, after, shards => `files [${shards.map(shard => shard.units.length)}]`);
  }
  // The Linux workflow uses a different weighted contiguous segment planner.
  const legacyCi = join(temp, 'ci-shard-rls.mjs');
  writeFileSync(legacyCi, show('scripts/ci-shard-rls.mjs'));
  writeFileSync(join(temp, 'package.json'), oldPackage);
  for (const i of [1, 2]) {
    const args = ['--shard', `${i}/2`, '--weights', '38,62', '--list'];
    const before = execFileSync(process.execPath, [legacyCi, ...args], { cwd: temp, encoding: 'utf8' }).trimEnd().split('\n');
    const after = execFileSync(process.execPath, ['scripts/ci-shard-rls.mjs', ...args], { encoding: 'utf8' }).trimEnd().split('\n');
    compare(`Linux CI shard ${i}/2`, before, after, lines => lines.at(-1));
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}
if (json) console.log(JSON.stringify({ ref, differences, evidence }, null, 2));
else console.log(`Comparison: ${differences} differing plans`);
process.exitCode = differences ? 1 : 0;
