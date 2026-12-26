import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { freshCopy, laneOf, laneSetting, runLanes, runSegment } from './ci-db-lanes.mjs';
import { listSuite } from './run-test-lists.mjs';

let lanes = '1';
const run = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('ci-shard-rls.mjs', import.meta.url)), ...args],
  { encoding: 'utf8', env: { ...process.env, CI_DB_LANES: lanes, CI_LANE2_DATABASE_URL: '' } });
const total = listSuite('rls').length;
const plan = other => other.map((_, i) => {
  const { status, stdout, stderr } = run('--shard', `${i + 1}/${other.length}`, '--other-seconds', other.join(','), '--list');
  assert.equal(status, 0, stderr);
  return stdout.trimEnd().split('\n').slice(0, -1).map(line => parseInt(line));
});

test('time balancing runs every segment once, in one unbroken stretch per machine', t => {
 for (const setting of ['1', '2', '2-reverse']) {
  lanes = setting;
  t.after(() => { lanes = '1'; });
  for (const other of [[0], [600, 400, 100, 100, 100, 100], [5000, 0, 0], [0, 1, 2, 3], Array(8).fill(100)]) {
    const slices = plan(other);
    assert.deepEqual(slices.flat().sort((a, b) => a - b), Array.from({ length: total }, (_, i) => i + 1));
    for (const slice of slices) assert.deepEqual(slice, slice.map((_, i) => slice[0] + i));
  }
  assert.equal(plan([5000, 0, 0])[0].length, 0, 'a machine that is already the slowest gets no database tests');
 }
});

test('time balancing refuses ambiguous input', () => {
  for (const args of [['--other-seconds', '1'], ['--other-seconds', '1,x'], ['--other-seconds', '1,-2'], ['--other-seconds'],
    ['--other-seconds', '1,2', '--weights', '1,2']]) {
    assert.equal(run('--shard', '1/2', ...args).status, 2, args.join(' '));
  }
});

test('the lane setting is off unless it is exactly 2 or 2-reverse', () => {
  for (const off of [undefined, '', '1']) assert.deepEqual(laneSetting(off), { two: false, reverse: false });
  assert.deepEqual(laneSetting('2'), { two: true, reverse: false });
  assert.deepEqual(laneSetting('2-reverse'), { two: true, reverse: true });
  for (const wrong of ['0', '3', ' 2', 'yes']) assert.throws(() => laneSetting(wrong), /CI_DB_LANES/);
  lanes = '3';
  assert.equal(run('--shard', '1/6').status, 2);
  lanes = '2';
  const refused = run('--shard', '1/6', '--run');
  lanes = '1';
  assert.equal(refused.status, 2, 'no second server, no second lane');
  assert.match(refused.stderr, /CI_LANE2_DATABASE_URL/);
});

test('lane 2 holds only lists in which every file makes its own copy', () => {
  const lists = listSuite('rls').map(({ files }) => laneOf(files));
  assert.ok(lists.filter(l => l === 1).length > 50 && lists.filter(l => l === 2).length > 100);
  assert.equal(laneOf(['src/server/portal-invite.integration.test.ts']), 1);
  assert.equal(laneOf(['src/server/partner-consent.integration.test.ts']), 2);
  assert.equal(laneOf(['src/server/partner-consent.integration.test.ts', 'src/server/portal-invite.integration.test.ts']), 1);
  // It writes into src for a moment, and two lane 1 tests read all of src.
  const writer = 'src/server/b017-custom-role-governance.integration.test.ts';
  assert.match(readFileSync(new URL(`../${writer}`, import.meta.url), 'utf8'), /cwd\(\)\}\/src\/server\/\.b017-baseline-/);
  assert.equal(laneOf([writer]), 1);
});

const segment = (index, lane) => ({ index, lane, command: `list ${index}` });

test('the lanes run side by side, keep their order and give every lane 2 list its own copy', async () => {
  const list = [segment(1, 1), segment(2, 2), segment(3, 1), segment(4, 2), segment(5, 2)];
  for (const reverse of [false, true]) {
    const ran = { 1: [], 2: [] }, urls = [], log = [];
    let now = 0, most = 0, open = 0;
    const code = await runLanes(list, {
      reverse, log: line => log.push(line),
      async run(s, url) {
        assert.equal(Boolean(url), s.lane === 2);
        ran[s.lane].push(s.index);
        most = Math.max(most, ++now);
        await wait(20);
        now--;
        return { status: 0, output: `output ${s.index}` };
      },
      async copy(work) {
        assert.equal(open++, 0, 'the last copy is gone before the next one');
        urls.push(`copy ${urls.length}`);
        try { return await work(urls.at(-1)); } finally { open--; }
      },
    });
    assert.equal(code, 0);
    assert.deepEqual(ran, { 1: [1, 3], 2: reverse ? [5, 4, 2] : [2, 4, 5] });
    assert.equal(most, 2);
    assert.equal(new Set(urls).size, 3);
    for (const { index } of list) assert.equal(log.filter(l => l.includes(`output ${index}\n::endgroup::`)).length, 1);
  }
});

test('a failure in either lane is the result, and no new list starts', async () => {
  for (const failing of [1, 2]) {
    const ran = [];
    const code = await runLanes([segment(1, 1), segment(2, 2), segment(3, 1), segment(4, 2)], {
      log() {}, copy: work => work('url'),
      async run(s) { ran.push(s.index); await wait(s.index === failing ? 5 : 30); return { status: s.index === failing ? 7 : 0, output: '' }; },
    });
    assert.equal(code, 7);
    assert.deepEqual(ran, [1, 2]);
  }
  const log = [];
  assert.equal(await runLanes([segment(1, 2)], { log: l => log.push(l), run: async () => ({ status: 0, output: '' }), copy: async () => { throw new Error('no copy'); } }), 1);
  assert.match(log.join('\n'), /no copy/);
  // A copy that cannot be dropped makes the run red, but does not hide why the list itself failed.
  for (const [status, expected] of [[7, 7], [0, 1]]) {
    log.length = 0;
    assert.equal(await runLanes([segment(1, 2)], { log: l => log.push(l), run: async () => ({ status, output: 'the reason' }),
      copy: async work => { await work('url'); throw new Error('no drop'); } }), expected);
    assert.match(log.join('\n'), /the reason[\s\S]*no drop/);
  }
});

test('a hanging list shows its output so far', async () => {
  const log = [];
  await runSegment({ index: 9, tokens: [process.execPath, '-e', 'console.log("last test"); setTimeout(() => {}, 1500)'] }, process.env,
    { patience: 1000, log: line => log.push(line) });
  assert.deepEqual(log, ['segment 9 is still running. Output so far:\nlast test\n']);
});

// Node skips a test run inside a test unless this is gone.
const outside = { ...process.env };
delete outside.NODE_TEST_CONTEXT;

// The real script with one list. Its time limit is shortened in the copy.
function oneList(t, limit, prefix, file, source, before = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ci-limit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'node_modules/pg'), { recursive: true });
  writeFileSync(join(root, 'node_modules/pg/index.js'), 'exports.Client = class { on() {} async connect() {} async query() {} async end() {} };');
  copyFileSync(new URL('ci-shard-rls.mjs', import.meta.url), join(root, 'scripts/ci-shard-rls.mjs'));
  const text = readFileSync(new URL('ci-db-lanes.mjs', import.meta.url), 'utf8');
  assert.match(text, /export const LIMIT = 900_000;/);
  writeFileSync(join(root, 'scripts/ci-db-lanes.mjs'), text.replace('LIMIT = 900_000', `LIMIT = ${limit}`));
  const files = { ...before, [file]: source };
  for (const name in files) writeFileSync(join(root, name), files[name]);
  writeFileSync(join(root, 'scripts/run-test-lists.mjs'), `export const listSuite = () => ${JSON.stringify([{ prefix, files: Object.keys(files) }])};`);
  return two => {
    const child = spawn(process.execPath, ['scripts/ci-shard-rls.mjs', '--shard', '1/1', '--run'], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'],
      env: { ...outside, CI_DB_LANES: two, CI_LANE2_DATABASE_URL: 'postgres://x@127.0.0.1:1/x' } });
    let output = '';
    child.stdout.on('data', data => { output += data; });
    return { child, ended: once(child, 'close').then(([status]) => ({ status, output })) };
  };
}
async function until(done) {
  for (let i = 0; i < 200 && !done(); i++) await wait(50);
  assert.ok(done(), 'still not there after 10 seconds');
}
// The lists run with tsx, as in CI.
const tsx = fileURLToPath(new URL('../node_modules/.bin/tsx', import.meta.url));
const gone = pid => { try { process.kill(pid, 0); return false; } catch { return true; } };

test('a hanging list fails at the limit with the name of its last test, and nothing of it keeps running', async t => {
  // Node must have started the last test by then, also on a busy machine.
  const limit = 15_000;
  const start = oneList(t, limit, [tsx, '--test', '--test-concurrency=1'], 'a.test.ts', `
    // cloneTestDatabase: a list for the second lane.
    import test from 'node:test';
    console.log('pid ' + process.pid);
    test('ends', () => {});
    test('waits', async t => { await t.test('inner ends', () => {}); await t.test('for a lock: 100%', () => new Promise(done => setTimeout(done, 60_000))); });
    test('never starts', () => {});`, { '0.test.ts': "// cloneTestDatabase\nimport test from 'node:test'; test('the first file ends', () => {});" });
  const ends = async two => {
    const { status, output } = await start(two).ended;
    assert.equal(status, 1, output);
    assert.match(output, /^::error title=A database test hangs::Segment 1 took longer than 0\.25 minutes and was stopped\. Last test started: "for a lock: 100%25" in a\.test\.ts\.\n# test-file a\.test\.ts TIMEOUT$/m);
    assert.match(output, /^ok 1 - the first file ends$/m);
    assert.equal(output.includes('segment 1 starts in lane 2'), two === '2');
    assert.match(output, /^# Subtest: ends$/m);
    assert.match(output, /::endgroup::\n(ci-shard-rls: segment 1 failed\n)?$/);
    await until(() => gone(Number(/pid (\d+)/.exec(output)[1])));
  };
  // A busy loop cannot report its name, but its file is known.
  const spins = async () => {
    const { status, output } = await oneList(t, limit, ['node', '--test'], 'b.test.mjs', "import test from 'node:test'; test('spins', () => { for (;;); });")('').ended;
    assert.equal(status, 1, output);
    assert.match(output, /It hung in b\.test\.mjs, outside a test with a name\.\n# test-file b\.test\.mjs TIMEOUT/);
  };
  await Promise.all([ends(''), ends('2'), spins()]);
});

test('a hanging list without tests ends too', async t => {
  const { status, output } = await oneList(t, 1000, ['node'], 'c.mjs', 'setTimeout(() => {}, 60_000);')('').ended;
  assert.equal(status, 1);
  assert.match(output, /was stopped\. No test was running\.\n/);
});

test('a list that ends in time prints what it printed before, and its exit code is its own', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ci-same-')), file = join(dir, 'd.test.ts');
  try {
    const good = "import test from 'node:test'; test('good', async t => { await t.test('inner', () => {}); }); test('later', { skip: true });";
    const same = text => text.replace(/duration_ms:? [\d.]+/g, 'duration');
    for (const [source, code] of [[good, 0], [`${good} test('bad', () => { throw Error('why'); });`, 1]]) {
      writeFileSync(file, source);
      const tokens = [tsx, '--test', '--test-concurrency=1', file];
      const plain = spawnSync(tokens[0], tokens.slice(1), { encoding: 'utf8', env: outside }), here = await runSegment({ index: 1, tokens }, outside);
      assert.equal(same(here.output), same(plain.stdout));
      assert.deepEqual([here.status, plain.status], [code, code]);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stopping the script stops the lists of both lanes', async t => {
  const { child, ended } = oneList(t, 60_000, ['node', '--test'], 'e.test.mjs', `
    import test from 'node:test';
    console.log('pid ' + process.pid);
    test('ready', () => {});
    test('long', () => new Promise(done => setTimeout(done, 60_000)));`)('');
  let output = '';
  child.stdout.on('data', data => { output += data; });
  await until(() => /pid \d+/.test(output));
  child.kill('SIGTERM');
  assert.equal((await ended).status, 1);
  await until(() => gone(Number(/pid (\d+)/.exec(output)[1])));
  // Two at once: the first one's exit must leave time to stop the second.
  const both = spawn(process.execPath, ['--input-type=module', '-e', `
    import { runSegment } from ${JSON.stringify(new URL('ci-db-lanes.mjs', import.meta.url).href)};
    for (const index of [1, 2]) runSegment({ index, tokens: [process.execPath, '-e', 'console.log(process.pid); setTimeout(() => {}, 60_000)'] }, process.env, { live: true });`],
  { stdio: ['ignore', 'pipe', 'inherit'] });
  let pids = '';
  both.stdout.on('data', data => { pids += data; });
  await until(() => pids.trim().split('\n').length === 2);
  both.kill('SIGTERM');
  await once(both, 'exit');
  await until(() => pids.trim().split('\n').every(pid => gone(Number(pid))));
});

test('a cancelled run shows what the lists of both lanes printed, to the end, and leaves nothing running', async () => {
  // As in the workflow: a shell that hands over to node, and a second signal after the first. The lists ignore SIGINT.
  const file = join(mkdtempSync(join(tmpdir(), 'ci-cancel-')), 'lists.mjs');
  const cancelled = async sizes => {
    const child = spawn('bash', ['-ec', 'exec "$0" "$@"', process.execPath, file, ...sizes.map(String)], { stdio: ['ignore', 'pipe', 'inherit'] });
    let output = '';
    child.stdout.on('data', data => { output += data; });
    await until(() => sizes.every((_, i) => new RegExp(`still running[^]*last line of ${i + 1}, pid \\d+\\n`).test(output)));
    output = '';
    // The log is read slowly, so the pipe fills.
    child.stdout.pause();
    child.kill('SIGINT');
    await wait(300);
    child.kill('SIGTERM');
    await wait(300);
    child.stdout.resume();
    assert.equal((await once(child, 'close'))[0], 1);
    for (const [i, size] of sizes.entries()) {
      const shown = output.match(new RegExp(`^segment ${i + 1} was cancelled\\. Output so far:\\n(x+)\\nlast line of ${i + 1}, pid (\\d+)$`, 'gm'));
      assert.equal(shown?.length, 1, `list ${i + 1} is shown once`);
      const [, printed, pid] = /\n(x+)\n.*pid (\d+)$/.exec(shown[0]);
      assert.equal(printed.length, size);
      await until(() => gone(Number(pid)));
    }
    assert.doesNotMatch(output, /starts/);
  };
  try {
    writeFileSync(file, `import { runSegment } from ${JSON.stringify(new URL('ci-db-lanes.mjs', import.meta.url).href)};
      const list = (index, size) => runSegment({ index, tokens: [process.execPath, '-e',
        "process.on('SIGINT', () => {}); console.log('x'.repeat(" + size + ") + '\\\\nlast line of " + index + ", pid ' + process.pid); setTimeout(() => {}, 60_000)"] }, process.env, { patience: 3_000 });
      process.argv.slice(2).forEach((size, i) => list(i + 1, size).then(() => console.log('the next list starts')));
      // The other lane may be about to start its next list just then.
      process.once('SIGINT', () => runSegment({ index: 3, tokens: [process.execPath, '-e', 'console.log("a late list starts")'] }, process.env, { live: true }));`);
    for (const sizes of [[200_000, 200_000], [100, 400_000], [400_000, 100]]) await cancelled(sizes);
  } finally { rmSync(join(file, '..'), { recursive: true, force: true }); }
});

test('a slow log reader still gets the end of a long output', async t => {
  // The real script, with one failing list that prints 400 KB and its reason last.
  const root = mkdtempSync(join(tmpdir(), 'ci-lanes-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'node_modules/pg'), { recursive: true });
  writeFileSync(join(root, 'node_modules/pg/index.js'), 'exports.Client = class { on() {} async connect() {} async query() {} async end() {} };');
  for (const name of ['ci-shard-rls.mjs', 'ci-db-lanes.mjs']) copyFileSync(new URL(name, import.meta.url), join(root, 'scripts', name));
  writeFileSync(join(root, 'list.mjs'), 'console.log("x".repeat(400_000)); console.log("the reason"); process.exitCode = 5;');
  writeFileSync(join(root, 'scripts/run-test-lists.mjs'), "export const listSuite = () => [{ prefix: ['node'], files: ['list.mjs'] }];");
  const child = spawn(process.execPath, ['scripts/ci-shard-rls.mjs', '--shard', '1/1', '--run'], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, CI_DB_LANES: '2', CI_LANE2_DATABASE_URL: 'postgres://x@127.0.0.1:1/x' } });
  const closed = once(child, 'close');
  let output = '';
  await wait(500);
  for await (const chunk of child.stdout) { output += chunk; await wait(5); }
  assert.deepEqual(await closed, [5, null]);
  assert.match(output, /the reason\n::endgroup::\nci-shard-rls: segment 1 failed\n$/);
});

test('a list reports its exit code and output, also when it cannot start or is killed', async () => {
  const node = code => runSegment({ tokens: [process.execPath, '-e', code] }, { ...process.env, LANE: 'x' });
  assert.deepEqual(await node('console.log(process.env.LANE); console.error("err"); process.exitCode = 3'), { status: 3, output: 'x\nerr\n' });
  assert.equal((await node('process.kill(process.pid, "SIGKILL")')).status, 1);
  const missing = await runSegment({ tokens: ['condola-no-such-command'] }, process.env);
  assert.equal(missing.status, 1);
  assert.match(missing.output, /cannot start condola-no-such-command: ENOENT/);
});

test('a fresh copy is made from the seeded database and always dropped', async () => {
  const sql = [];
  class Client {
    constructor({ connectionString }) { this.at = new URL(connectionString).pathname; }
    on(event) { assert.equal(event, 'error'); }
    async connect() {}
    async query(text) { sql.push(`${this.at} ${text}`); }
    async end() {}
  }
  const copy = freshCopy(Client, 'postgres://condola:x@127.0.0.1:5000/condola');
  assert.equal(await copy(async url => url), 'postgres://condola:x@127.0.0.1:5000/condola_list_1');
  await assert.rejects(copy(async () => { throw new Error('list'); }), /list/);
  assert.deepEqual(sql, [1, 2].flatMap(n => [
    `/postgres CREATE DATABASE condola_list_${n} TEMPLATE "condola"`,
    `/postgres ALTER DATABASE condola_list_${n} SET search_path FROM CURRENT`,
    `/postgres DROP DATABASE condola_list_${n} WITH (FORCE)`,
  ]));
});
