import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { assignShards, batches, countShards, dependencyKey, parseScripts, runShards } from './rls-shards.mjs';

const root = new URL('../', import.meta.url);
const { scripts } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
const expanded = scripts['test:rls'].replace('npm run test:rls:b021-base', scripts['test:rls:b021-base']);
const expected = expanded.match(/src\/[^\s]+\.test\.tsx?/g);
const units = parseScripts(scripts);
const keys = new Map(units.map(({ file }) => [file, dependencyKey(file, readFileSync(new URL(file, root), 'utf8'))]));
const key = unit => keys.get(unit.file);

test('parse expands b021-base inline, preserving all file occurrences and prefixes', () => {
  assert.deepEqual(units.map(unit => unit.file), expected);
  assert.deepEqual(batches(units).map(({ prefix, files }) => [...prefix, ...files].join(' ')), expanded.split(' && '));
  // Spec-Change: #417 removed the repeated test:rls file arguments (each file runs once), so the expansion keeps exactly one.
  assert.equal(units.filter(unit => unit.file.endsWith('b008-monthly-rent.integration.test.ts')).length, 1);
  assert.throws(() => parseScripts({ 'test:rls': 'tsx --test src/a.test.ts || true' }), /Unsupported/);
  assert.throws(() => parseScripts({ 'test:rls': 'npm run test:rls:b021-base', 'test:rls:b021-base': 'npm run test:rls:b021-base' }), /Invalid/);
});

test('N=1 reproduces exact original invocations and order', () => {
  for (const durations of [undefined, { [units[0].file]: 100 }]) {
    const [shard] = assignShards(units, 1, { key, durations });
    assert.deepEqual(shard.units, units);
    assert.deepEqual(batches(shard.units), batches(units));
  }
});

for (let n = 2; n <= 6; n++) {
  test(`N=${n} covers exact multiset, keeps original order, and co-locates repeated/shared tests`, () => {
    for (const durations of [undefined, { [units[0].file]: 100, [units[1].file]: 1 }]) {
      const shards = assignShards(units, n, { key, durations });
      assert.equal(shards.length, n);
      assert.deepEqual(shards.flatMap(shard => shard.units).sort((a, b) => a.index - b.index), units);
      const locations = new Map();
      for (const [k, shard] of shards.entries()) {
        assert.ok(shard.units.length > 0);
        assert.deepEqual(shard.units, [...shard.units].sort((a, b) => a.index - b.index));
        for (const unit of shard.units) {
          const group = key(unit);
          if (locations.has(group)) assert.equal(locations.get(group), k, group);
          else locations.set(group, k);
        }
        assert.deepEqual(batches(shard.units).flatMap(batch => batch.files), shard.units.map(unit => unit.file));
      }
    }
  });
}

test('legacy direct users share one cluster; private clone is independently schedulable', () => {
  for (const file of ['rls.test.ts', 'auth.integration.test.ts', 'signup.integration.test.ts', 'property-owner.integration.test.ts',
    'b077-today-snooze.integration.test.ts', 'b056-trial-schema.integration.test.ts', 'statement-preview.integration.test.ts']) {
    assert.equal(keys.get('src/server/' + file), 'shared-condola');
  }
  assert.equal(keys.get('src/server/b027-denial-inventory.integration.test.ts'), 'src/server/b027-denial-inventory.integration.test.ts');
  assert.equal(dependencyKey('new.test.ts', 'import { cloneTestDatabase } from "./helper";'), 'shared-condola');
});

const sample = Array.from({ length: 6 }, (_, index) => ({ file: `src/f${index}.test.ts`, index, prefix: ['tsx', '--test'], batch: index }));
test('no timing data uses contiguous balanced groups', () => {
  assert.deepEqual(assignShards(sample, 3).map(shard => shard.units.map(unit => unit.index)), [[0, 1], [2, 3], [4, 5]]);
});
test('known timings use longest first, unknown files use the median', () => {
  const durations = Object.fromEntries([[0, 10], [1, 9], [2, 8], [3, 7]].map(([i, seconds]) => [sample[i].file, seconds]));
  const shards = assignShards(sample, 3, { durations });
  assert.deepEqual(shards.map(shard => shard.seconds), [17, 17, 17]);
  assert.deepEqual(shards.map(shard => shard.units.map(unit => unit.index)), [[0, 3], [1, 2], [4, 5]]);
});
test('count validation rejects zero, negatives, invalid or out-of-range values', () => {
  assert.equal(countShards(), 1);
  assert.equal(countShards('3'), 3);
  for (const value of ['0', '-1', '3.5', '2abc', '40105', '01', '']) assert.throws(() => countShards(value));
});

function mockRun(shards) {
  const signals = new EventEmitter();
  const logs = [], calls = [], kills = [];
  const env = { DATABASE_URL: 'postgres://u:p@127.0.0.1:25432/condola', CONDOLA_RLS_DISPOSABLE: 'YES' };
  for (let k = 0; k < shards.length; k++) env[`DATABASE_URL_SHARD_${k}`] = `postgres://u:p@127.0.0.1:${25432 + k}/condola`;
  const options = {
    env, signals, log: block => logs.push(block),
    killGroup: (pid, signal) => kills.push({ pid, signal }),
    spawnImpl(command, args, opts) {
      const child = new EventEmitter();
      child.pid = calls.length + 100;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      calls.push({ command, args, opts, child });
      return child;
    },
  };
  const finish = (i, code = 0, signal = null, message = '') => {
    calls[i].child.stdout.write(message);
    calls[i].child.emit('close', code, signal);
  };
  return { signals, logs, calls, kills, options, finish };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

test('parallel shards run batches sequentially, use isolated URLs, log once and fail on failure', async () => {
  const shards = assignShards(sample, 2);
  const { logs, calls, options, finish } = mockRun(shards);
  const running = runShards(shards, options);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].opts.detached, true);
  assert.equal(calls[0].opts.env.DATABASE_URL, options.env.DATABASE_URL_SHARD_0);
  assert.equal(calls[1].opts.env.DATABASE_URL, options.env.DATABASE_URL_SHARD_1);
  finish(1, 1, null, 'not ok 1 - src/f3.test.ts\n');
  finish(0, 0, null, 'first\n');
  await tick();
  assert.equal(calls.length, 3);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /# rls-shard 1\/2 .*exit=1/);
  finish(2, 0, null, 'second\n');
  await tick();
  finish(3, 0, null, 'third\n');
  const result = await running;
  assert.equal(result.code, 1);
  assert.match(logs[1], /first\nsecond\nthird/);
  assert.match(logs.at(-1), /FAIL: shard 1 exit=1 \(failed: src\/f3.test.ts\)/);
});

test('successful run with default single-shard DATABASE_URL', async () => {
  const shards = assignShards(sample.slice(0, 1), 1);
  const { calls, options, finish, logs } = mockRun(shards);
  delete options.env.DATABASE_URL_SHARD_0;
  const running = runShards(shards, options);
  assert.equal(calls[0].opts.env.DATABASE_URL, options.env.DATABASE_URL);
  finish(0, 0, null, options.env.DATABASE_URL);
  assert.equal((await running).code, 0);
  assert.ok(logs.every(log => !log.includes(options.env.DATABASE_URL)));
  assert.match(logs.at(-1), /PASS/);
});

test('missing or same-cluster URL fails before spawning', async () => {
  const shards = assignShards(sample, 2);
  const { calls, options } = mockRun(shards);
  delete options.env.DATABASE_URL_SHARD_1;
  await assert.rejects(runShards(shards, options), /Missing/);
  options.env.DATABASE_URL_SHARD_1 = options.env.DATABASE_URL_SHARD_0;
  await assert.rejects(runShards(shards, options), /own disposable cluster/);
  assert.equal(calls.length, 0);
});

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  test(`${signal} forwards to every active group, stops spawning and exits ${code}`, async () => {
    const shards = assignShards(sample, 2);
    const { signals, logs, calls, kills, options, finish } = mockRun(shards);
    const running = runShards(shards, options);
    signals.emit(signal);
    signals.emit('SIGTERM');
    assert.deepEqual(kills, [{ pid: 100, signal }, { pid: 101, signal }]);
    finish(0, null, signal);
    finish(1, null, signal);
    assert.equal((await running).code, code);
    assert.deepEqual(kills.slice(2), [{ pid: 100, signal: 'SIGKILL' }, { pid: 101, signal: 'SIGKILL' }]);
    assert.equal(calls.length, 2);
    assert.equal(signals.listenerCount('SIGINT'), 0);
    assert.equal(signals.listenerCount('SIGTERM'), 0);
    assert.match(logs.at(-1), /interrupted/);
  });
}

test('spawn error counts as failure and other shards still run', async () => {
  const shards = assignShards(sample.slice(0, 2), 2);
  const { calls, options, finish } = mockRun(shards);
  const running = runShards(shards, options);
  calls[0].child.emit('error', new Error('ENOENT'));
  finish(0, null);
  finish(1);
  assert.equal((await running).code, 1);
});

test('single-shard URL and disposable checks fail closed before spawn', async () => {
  for (const url of ['postgres://u:p@localhost:25432/condola',
    'postgres://u:p@127.0.0.1:25433/condola', 'postgres://u:p@127.0.0.1:25432/other',
    'postgres://u:p@127.0.0.1:25432/condola?host=other', 'not-a-url']) {
    const shards = assignShards(sample.slice(0, 1), 1);
    const { options, calls } = mockRun(shards);
    options.spawnImpl = () => { calls.push('unexpected spawn'); throw new Error('unexpected spawn'); };
    delete options.env.DATABASE_URL_SHARD_0;
    options.env.DATABASE_URL = url;
    await assert.rejects(runShards(shards, options), /Invalid shard|own disposable cluster/);
    assert.equal(calls.length, 0);
  }
  const shards = assignShards(sample.slice(0, 1), 1);
  const { options, calls } = mockRun(shards);
  options.spawnImpl = () => { calls.push('unexpected spawn'); throw new Error('unexpected spawn'); };
  delete options.env.CONDOLA_RLS_DISPOSABLE;
  await assert.rejects(runShards(shards, options), /Disposable RLS environment required/);
  assert.equal(calls.length, 0);
});

test('reserved ports anywhere in the range and overflowing ranges fail before spawn', async () => {
  for (const [base, n] of [[5432, 1], [55432, 1], [5430, 3], [55430, 3], [60000, 5537]]) {
    const shards = assignShards(sample.slice(0, 1), n);
    const { options, calls } = mockRun(shards);
    options.spawnImpl = () => { calls.push('unexpected spawn'); throw new Error('unexpected spawn'); };
    options.env.RLS_PORT_BASE = String(base);
    for (let k = 0; k < n; k++) options.env[`DATABASE_URL_SHARD_${k}`] = `postgres://u:p@127.0.0.1:${base + k}/condola`;
    await assert.rejects(runShards(shards, options), /port range|RLS_PORT_BASE|reserved/i);
    assert.equal(calls.length, 0);
  }
});

test('child environment strips libpq overrides and all shard URL variables', async () => {
  const shards = assignShards(sample.slice(0, 2), 2);
  const { options, calls, finish } = mockRun(shards);
  const names = ['PGHOST', 'PGHOSTADDR', 'PGPORT', 'PGSERVICE', 'PGSERVICEFILE',
    'PGOPTIONS', 'PGDATABASE', 'PGUSER', 'PGPASSWORD', 'DATABASE_URL_SHARD_99'];
  for (const name of names) options.env[name] = 'fixture';
  const running = runShards(shards, options);
  const leaked = calls.flatMap(({ opts }) => [...names, 'DATABASE_URL_SHARD_0', 'DATABASE_URL_SHARD_1'].filter(name => name in opts.env));
  finish(0);
  finish(1);
  await running;
  assert.deepEqual(leaked, []);
});

// DR-1 round 4: private cleanup must not be compensated for by running before the shared seed suites.
test('dual-role suite is registered once at the tail and independently schedulable', () => {
  const file = 'src/server/dual-role-tenant-persona.integration.test.ts';
  assert.equal(units.filter(unit => unit.file === file).length, 1);
  assert.equal(units.at(-1).file, file);
  assert.equal(keys.get(file), file);
});
