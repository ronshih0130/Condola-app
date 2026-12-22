import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { listSuite } from './run-test-lists.mjs';

const run = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('ci-shard-rls.mjs', import.meta.url)), ...args], { encoding: 'utf8' });
const total = listSuite('rls').length;
const plan = other => other.map((_, i) => {
  const { status, stdout, stderr } = run('--shard', `${i + 1}/${other.length}`, '--other-seconds', other.join(','), '--list');
  assert.equal(status, 0, stderr);
  return stdout.trimEnd().split('\n').slice(0, -1).map(line => parseInt(line));
});

test('time balancing runs every segment once, in one unbroken stretch per machine', () => {
  for (const other of [[0], [600, 400, 100, 100, 100, 100], [5000, 0, 0], [0, 1, 2, 3], Array(8).fill(100)]) {
    const slices = plan(other);
    assert.deepEqual(slices.flat().sort((a, b) => a - b), Array.from({ length: total }, (_, i) => i + 1));
    for (const slice of slices) assert.deepEqual(slice, slice.map((_, i) => slice[0] + i));
  }
  assert.equal(plan([5000, 0, 0])[0].length, 0, 'a machine that is already the slowest gets no database tests');
});

test('time balancing refuses ambiguous input', () => {
  for (const args of [['--other-seconds', '1'], ['--other-seconds', '1,x'], ['--other-seconds', '1,-2'], ['--other-seconds'],
    ['--other-seconds', '1,2', '--weights', '1,2']]) {
    assert.equal(run('--shard', '1/2', ...args).status, 2, args.join(' '));
  }
});
