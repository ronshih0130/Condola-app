import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { loadTestLists, rlsCommands, runRls, runUnit } from './run-test-lists.mjs';
import { assignShards, dependencyKey, listUnits } from './rls-shards.mjs';

const unit = 'tsx --test --test-force-exit';
const unitWithImport = 'node --import tsx --test --test-force-exit';
const unitSerial = 'node --import tsx --test --test-concurrency=1 --test-force-exit';
const rlsSerial = 'tsx --test --test-concurrency=1';
const workerCiFile = 'src/server/id-worker.integration.test.ts';
const excludedScript = 'scripts/standalone.test.sh';
const excludedTest = 'scripts/specialty.test.mjs';

function fixture(t, files = {}, scripts = {}, reverse = false) {
  const dir = mkdtempSync(join(tmpdir(), 'condola-test-lists-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entries = {
    [excludedScript]: '',
    [excludedTest]: '',
    'tests/lists/not-in-ci.txt': `${excludedScript} # Standalone Bash test.\n${excludedTest} # test:specialty\n`,
    'package.json': JSON.stringify({ scripts: {
      'test:specialty': `tsx --test ${excludedTest}`,
      'test:worker': `tsx --test --test-timeout=180000 ${workerCiFile}`,
      ...scripts,
    } }),
    [workerCiFile]: '',
  };
  for (const [i, prefix] of [unit, unit, unit, unitWithImport, unitSerial].entries()) {
    const chunk = `0${i + 1}`;
    const file = `src/explicit-${chunk}.test.ts`;
    entries[file] = '';
    entries[`tests/lists/unit/${chunk}/000.txt`] = `${prefix}\n${file}\n`;
  }
  for (const phase of ['before-base', 'b021-base', 'after-base']) {
    const file = `src/explicit-${phase}.integration.test.ts`;
    entries[file] = '';
    entries[`tests/lists/rls/${phase}/000.txt`] = `${rlsSerial}\n${file}\n`;
  }
  const all = Object.entries({ ...entries, ...files });
  for (const [file, content] of reverse ? all.reverse() : all) {
    const path = join(dir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  return pathToFileURL(`${dir}/`);
}

test('default RLS stops at the first failing segment and keeps its status', t => {
  const commands = rlsCommands('rls', loadTestLists(fixture(t)));
  const calls = [];
  const result = runRls(commands, (command, args) => {
    calls.push([command, ...args]);
    return { status: calls.length === 2 ? 17 : 0, signal: null };
  }, { log: line => assert.fail('unexpected default output ' + line) });
  assert.deepEqual(calls, commands.slice(0, 2));
  assert.deepEqual(result, { status: 17, signal: null });
});

test('unit keeps its default aggregate exit and returns the first failed chunk status with --keep-going', async t => {
  const commands = loadTestLists(fixture(t)).unit.map(({ prefix, files }) => [...prefix, ...files]);
  for (const keepGoing of [false, true]) {
    const calls = [];
    const lines = [];
    const status = await runUnit(commands, {
      keepGoing,
      log: line => lines.push(line),
      run(command) {
        const code = [0, 124, 0, 9, 0][calls.length];
        calls.push(command);
        return { code, files: [{ file: command.at(-1), code }] };
      },
    });
    assert.deepEqual(calls, commands);
    assert.equal(status, keepGoing ? 124 : 1);
    assert.equal(lines.filter(line => line.startsWith('# test-lists segment ')).length, keepGoing ? 5 : 0);
    if (keepGoing) {
      assert.deepEqual(lines.slice(-3), [
        '# test-lists summary: total=5 run=5 failed=2',
        `# segment 2/5 exit=124 command=${unit}\n# files: src/explicit-02.test.ts`,
        `# segment 4/5 exit=9 command=${unitWithImport}\n# files: src/explicit-04.test.ts`,
      ]);
    } else {
      assert.ok(!lines.some(line => line.includes('test-lists summary')));
    }
  }
});

function stubCli(t, green = false) {
  const root = fixture(t, {
    'src/second.integration.test.ts': '',
    'tests/lists/rls/b021-base/001.txt': 'tsx --test\nsrc/second.integration.test.ts\n',
    'src/a.integration.test.ts': '',
    'src/b.integration.test.ts': '',
  });
  for (const name of ['run-test-lists.mjs', 'test-chunks.mjs']) {
    copyFileSync(new URL(name, import.meta.url), new URL(`scripts/${name}`, root));
  }
  writeFileSync(new URL('tsx', root), `#!/bin/sh
echo "$*"
if [ "$GREEN" = yes ]; then exit 0; fi
case "$*" in
  *explicit-b021-base*) exit 17 ;;
  *a.integration*) exit 9 ;;
esac
`, { mode: 0o755 });
  return (...args) => spawnSync(process.execPath, ['scripts/run-test-lists.mjs', ...args], {
    cwd: root, encoding: 'utf8', env: { PATH: root.pathname, GREEN: green ? 'yes' : 'no' },
  });
}

test('--keep-going runs every RLS batch in order, including later base tests, and reports both failures', t => {
  const { status, stdout, stderr } = stubCli(t)('rls', '--keep-going');
  assert.equal(status, 17, stderr);
  assert.deepEqual(stdout.trim().split('\n'), [
    '--test --test-concurrency=1 src/explicit-before-base.integration.test.ts',
    '--test --test-concurrency=1 src/explicit-b021-base.integration.test.ts',
    '--test src/second.integration.test.ts',
    '--test --test-concurrency=1 src/explicit-after-base.integration.test.ts',
    '--test --test-concurrency=1 src/a.integration.test.ts src/b.integration.test.ts',
  ]);
  assert.deepEqual(stderr.trim().split('\n'), [
    ...[1, 2, 3, 4, 5].map(n => `# test-lists segment ${n}/5`),
    '# test-lists summary: total=5 run=5 failed=2',
    `# segment 2/5 exit=17 command=${rlsSerial}`,
    '# files: src/explicit-b021-base.integration.test.ts',
    `# segment 5/5 exit=9 command=${rlsSerial}`,
    '# files: src/a.integration.test.ts src/b.integration.test.ts',
  ]);
});

test('--keep-going exits zero and prints the summary when every segment passes', t => {
  const { status, stderr } = stubCli(t, true)('rls', '--keep-going');
  assert.equal(status, 0, stderr);
  assert.match(stderr.trim(), /summary: total=5 run=5 failed=0$/);
});

test('standalone base accepts --keep-going and runs past a failure', t => {
  const { status, stdout, stderr } = stubCli(t)('rls:b021-base', '--keep-going');
  assert.equal(status, 17, stderr);
  assert.match(stdout, /src\/second\.integration\.test\.ts/);
  assert.match(stderr, /summary: total=2 run=2 failed=1/);
});

test('rejects unknown, repeated and combined flags before running any tests', t => {
  const cli = stubCli(t);
  for (const args of [['--unknown'], ['--keep-going', 'extra'], ['--keep-going', '--keep-going'],
    ['--list', '--keep-going'], ['--keep-going', '--list']]) {
    const { status, stdout, stderr } = cli('rls', ...args);
    assert.equal(status, 2);
    assert.equal(stdout, '');
    assert.match(stderr, /Usage: .*\[--list\|--keep-going\]/);
  }
});

test('collects a sorted serial batch after explicit RLS batches and keeps it in one shard', t => {
  const files = ['src/a.integration.test.tsx', 'src/x.integration.test.ts'];
  const root = fixture(t, {
    [files[1]]: 'await cloneTestDatabase()',
    [files[0]]: '',
    'src/explicit-before-base.integration.test.ts': 'await cloneTestDatabase()',
  });
  const lists = loadTestLists(root);
  const batch = { prefix: rlsSerial.split(' '), files, dependencyKey: 'shared-condola' };
  assert.equal(lists.after.length, 2);
  assert.deepEqual(lists.after.at(-1), batch);
  assert.deepEqual(lists.rls.at(-1), batch);
  assert.deepEqual(rlsCommands('rls', lists).at(-1), [...batch.prefix, ...files]);
  assert.equal(rlsCommands('rls:b021-base', lists).length, 1);

  for (const name of ['run-test-lists.mjs', 'test-chunks.mjs', 'rls-shards.mjs', 'ci-shard-rls.mjs', 'ci-db-lanes.mjs']) {
    copyFileSync(new URL(name, import.meta.url), new URL(`scripts/${name}`, root));
  }
  const mac = execFileSync(process.execPath, ['scripts/rls-shards.mjs', '--list'], {
    cwd: root, encoding: 'utf8', env: { RLS_SHARDS: '2' },
  }).split(/^# rls-shard /m).slice(1);
  const linux = [1, 2].map(index => execFileSync(process.execPath,
    ['scripts/ci-shard-rls.mjs', '--shard', `${index}/2`, '--weights', '38,62', '--list'],
    { cwd: root, encoding: 'utf8' }));
  for (const shards of [mac, linux]) {
    const names = shards.flatMap(shard => shard.split(/\s+/));
    for (const file of files) assert.equal(names.filter(name => name === file).length, 1, file);
    assert.ok(shards.some(shard => files.every(file => shard.includes(file))));
  }
  assert.ok(mac.find(shard => shard.includes(files[0]))
    .includes('src/explicit-after-base.integration.test.ts'));
});

test('appends TS and MJS tests to unit 01 and TSX tests to unit 05', t => {
  const lists = loadTestLists(fixture(t, {
    'src/x.test.tsx': '', 'src/x.test.ts': '', 'scripts/x.test.mjs': '',
  }));
  assert.deepEqual(lists.unit[0], {
    prefix: unit.split(' '),
    files: ['src/explicit-01.test.ts', 'scripts/x.test.mjs', 'src/x.test.ts'],
  });
  assert.deepEqual(lists.unit[4], {
    prefix: unitSerial.split(' '), files: ['src/explicit-05.test.ts', 'src/x.test.tsx'],
  });
  assert.equal(lists.rls.length, 3);
});

test('rls-shards keeps auto-collected tests together even when both look like private clones', t => {
  const first = 'src/first.integration.test.ts';
  const second = 'src/second.integration.test.ts';
  const clone = 'await cloneTestDatabase()';
  const root = fixture(t, { [first]: clone, [second]: clone });
  const autoBatch = loadTestLists(root).after.at(-1);
  const key = ({ file }) => dependencyKey(file, readFileSync(new URL(file, root), 'utf8'));
  const plan = units => assignShards(units, 2, { key }).map(shard => shard.units.map(unit => unit.file));
  const { prefix, files } = autoBatch;
  assert.deepEqual(plan(listUnits([{ prefix, files }])), [[first], [second]]);
  assert.deepEqual(plan(listUnits([autoBatch])), [[first, second], []]);
});

test('explicit overrides take precedence over defaults', t => {
  const integration = 'src/x.integration.test.ts';
  const root = fixture(t, {
    [integration]: '',
    'tests/lists/rls/before-base/100-override.txt': `node --import tsx --test --test-concurrency=1\n${integration}\n`,
  });
  const lists = loadTestLists(root);
  assert.deepEqual(lists.before.at(-1), {
    prefix: ['node', '--import', 'tsx', '--test', '--test-concurrency=1'], files: [integration],
  });
  const collected = [...lists.unit, ...lists.rls].flatMap(batch => batch.files);
  assert.equal(collected.filter(file => file === integration).length, 1);
});

test('rejects unsupported test names with the offending path', t => {
  const files = ['src/x.test.js', 'src/x.test.jsx', 'src/x.test.mts', 'src/x.test.cts',
    'scripts/x.test.cjs', 'scripts/x.test.tsx', 'src/nested #1/x.test.ts'];
  for (const file of files) {
    assert.throws(() => loadTestLists(fixture(t, { [file]: '' })),
      { message: `${file} matches no test collector` });
  }
});

test('rejects integration test names outside the RLS pattern', t => {
  for (const file of ['src/x.integration.test.mjs', 'scripts/x.integration.test.ts', 'src/x.integration.test.cts']) {
    assert.throws(() => loadTestLists(fixture(t, { [file]: '' })),
      { message: `${file} matches no test collector` });
    assert.throws(() => loadTestLists(fixture(t, {
      [file]: '',
      'tests/lists/unit/01/100-invalid.txt': `${unit}\n${file}\n`,
    })), { message: `${file} matches no test collector` });
  }
});

test('rejects test-file and directory symlinks during collection', t => {
  for (const [file, target] of [['src/link.test.ts', 'explicit-01.test.ts'], ['scripts/linked-dir', '../src']]) {
    const root = fixture(t);
    symlinkSync(target, new URL(file, root));
    assert.throws(() => loadTestLists(root), { message: `Unexpected symlink in test scan: ${file}` });
  }
});

test('rejects a symlink at the root of the test scan', t => {
  const root = fixture(t);
  renameSync(new URL('scripts', root), new URL('real-scripts', root));
  symlinkSync('real-scripts', new URL('scripts', root), 'dir');
  assert.throws(() => loadTestLists(root), { message: 'Unexpected symlink in test scan: scripts' });
});

test('rejects duplicate explicit entries', t => {
  const explicit = 'src/explicit-01.test.ts';
  assert.throws(() => loadTestLists(fixture(t, {
    'tests/lists/unit/02/100-duplicate.txt': `${unit}\n${explicit}\n`,
  })), { message: `Duplicate test file: ${explicit}` });
});

test('a package script mention does not stop collection of a new test', t => {
  const file = 'src/x.integration.test.ts';
  const root = fixture(t, { [file]: '' }, { note: `echo see ${file}` });
  assert.deepEqual(loadTestLists(root).after.at(-1).files, [file]);
});

test('a test also run by a specialty command falls back when its manifest line is removed', t => {
  const copy = 'src/i18n/copy-guard.test.ts';
  const manifest = 'tests/lists/unit/02/000.txt';
  const defaultManifest = `${unit}\nsrc/explicit-02.test.ts\n`;
  const root = fixture(t, { [copy]: '', [manifest]: `${defaultManifest}${copy}\n` }, {
    'copy:check': `tsx --test ${copy}`,
  });
  assert.deepEqual(loadTestLists(root).unit[1].files, ['src/explicit-02.test.ts', copy]);
  writeFileSync(new URL(manifest, root), defaultManifest);
  assert.deepEqual(loadTestLists(root).unit[0].files, ['src/explicit-01.test.ts', copy]);
});

test('rejects an unknown path in notInCi', t => {
  const root = fixture(t);
  rmSync(new URL(excludedTest, root));
  assert.throws(() => loadTestLists(root), { message: `Missing test file: ${excludedTest} (in notInCi)` });
});

test('keeps the existing omissions by exact path', t => {
  const files = { 'src/server/esign/wrangler.test.jsonc': '' };
  const lists = loadTestLists(fixture(t, files));
  assert.equal(lists.unit.flatMap(batch => batch.files).length, 5);
  assert.equal(lists.rls.flatMap(batch => batch.files).length, 3);
  const newShell = 'scripts/another.test.sh';
  assert.throws(() => loadTestLists(fixture(t, { ...files, [newShell]: '' })),
    { message: `${newShell} matches no test collector` });
  assert.throws(() => loadTestLists(fixture(t, {
    'tests/lists/unit/01/100-conflicting.txt': `${unit}\n${excludedTest}\n`,
  })), { message: `Test file listed in CI and notInCi: ${excludedTest}` });
});

test('skips a listed test helper module by exact path; any other .test.fixture. file still fails closed', t => {
  const helper = 'src/server/b062-owner-payments.test.fixture.ts';
  const lists = loadTestLists(fixture(t, { [helper]: '' }));
  assert.ok(![...lists.unit, ...lists.rls].flatMap(batch => batch.files).includes(helper));
  const other = 'src/server/other.test.fixture.ts';
  assert.throws(() => loadTestLists(fixture(t, { [helper]: '', [other]: '' })),
    { message: `${other} matches no test collector` });
});

test('requires test:worker to run exactly its dedicated test file', t => {
  const other = 'src/server/other.integration.test.ts';
  const invalidCommands = [
    undefined, 'tsx --test', `tsx --test ${other}`, `tsx --test ${workerCiFile} ${other}`,
    `echo ${workerCiFile}`, `tsx --test ${workerCiFile} && echo done`, `tsx --test\n${workerCiFile}`,
  ];
  for (const command of invalidCommands) {
    const root = fixture(t, { [other]: '' }, { 'test:worker': command });
    assert.throws(() => loadTestLists(root), { message: `test:worker must run only ${workerCiFile}` });
  }
  const root = fixture(t);
  rmSync(new URL(workerCiFile, root));
  assert.throws(() => loadTestLists(root), { message: `Missing test file: ${workerCiFile} (in test:worker)` });
});

test('accepts test:worker with --test-force-exit after the optional timeout', t => {
  for (const command of [`tsx --test --test-force-exit ${workerCiFile}`, `tsx --test --test-timeout=180000 --test-force-exit ${workerCiFile}`]) {
    const root = fixture(t, {}, { 'test:worker': command });
    assert.doesNotThrow(() => loadTestLists(root), command);
  }
  for (const command of [`tsx --test --test-force-exit --test-timeout=1 ${workerCiFile}`, `tsx --test --test-force-exit --test-force-exit ${workerCiFile}`]) {
    const root = fixture(t, {}, { 'test:worker': command });
    assert.throws(() => loadTestLists(root), { message: `test:worker must run only ${workerCiFile}` }, command);
  }
});

test('rejects the dedicated worker test in a manifest', t => {
  for (const [directory, prefix] of [['unit/01', unit], ['rls/after-base', rlsSerial]]) {
    const root = fixture(t, {
      [`tests/lists/${directory}/100-conflicting.txt`]: `${prefix}\n${workerCiFile}\n`,
    });
    assert.throws(() => loadTestLists(root), { message: `Test file listed in a manifest and test:worker: ${workerCiFile}` });
  }
});

test('ordering is independent of file and directory creation order', t => {
  const files = {
    'src/z/x.test.ts': '', 'src/a/y.test.ts': '',
    'src/z/a.test.tsx': '', 'src/a/z.test.tsx': '',
    'src/z/a.integration.test.ts': '', 'src/a/z.integration.test.ts': '',
  };
  const first = loadTestLists(fixture(t, files));
  const reversed = loadTestLists(fixture(t, files, {}, true));
  assert.deepEqual(first, reversed);
  assert.deepEqual(first.unit[0].files.slice(1), ['src/a/y.test.ts', 'src/z/x.test.ts']);
  assert.deepEqual(first.unit[4].files.slice(1), ['src/a/z.test.tsx', 'src/z/a.test.tsx']);
  assert.deepEqual(first.after.at(-1).files, ['src/a/z.integration.test.ts', 'src/z/a.integration.test.ts']);
});
