import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const script = fileURLToPath(new URL('./ci-mac-runner-disk.sh', import.meta.url));
const source = readFileSync(script, 'utf8');

function fixture(t, runnerInsideHome = false) {
  const root = mkdtempSync(join(tmpdir(), 'ci-mac-runner-disk-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = runnerInsideHome ? join(root, 'Users', 'ron') : join(root, 'home');
  const work = runnerInsideHome
    ? join(home, 'actions-runner', '_work')
    : join(root, '_work');
  const runnerTemp = join(work, '_temp');
  const workspace = join(work, 'Condola-app', 'Condola-app');

  for (const path of [runnerTemp, workspace, home]) {
    mkdirSync(path, { recursive: true });
  }

  const env = {
    ...process.env,
    RUNNER_TEMP: runnerTemp,
    GITHUB_WORKSPACE: workspace,
    HOME: home,
    PATH: process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin',
  };

  // Do not inherit a CI-specific PostgreSQL installation.
  delete env.PG_BIN;

  function run(args, overrides = {}) {
    const result = spawnSync('/bin/bash', [script, ...args], {
      env: { ...env, ...overrides },
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.ifError(result.error);
    return result;
  }

  return { root, work, runnerTemp, workspace, home, run };
}

function expectStatus(result, expected) {
  assert.equal(
    result.status,
    expected,
    `Expected exit ${expected}, got ${result.status}\n${result.stdout}${result.stderr}`,
  );
}

function makeOld(path) {
  const timestamp = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000);
  utimesSync(path, timestamp, timestamp);
}

test('shell script avoids Bash 4+ constructs', () => {
  const forbidden = [
    ['associative arrays', /\b(?:declare|typeset)\s+-[a-zA-Z]*A\b/],
    ['mapfile/readarray', /\b(?:mapfile|readarray)\b/],
    ['case-conversion expansion', /\$\{[^}\n]*[,\^][^}\n]*\}/],
    ['combined append redirection', /&>>/],
    ['coprocesses', /\bcoproc\b/],
    ['globstar', /\bglobstar\b|\*\*/],
    ['combined pipe operator', /\|&/],
  ];

  for (const [name, pattern] of forbidden) {
    assert.doesNotMatch(source, pattern, `Forbidden Bash 4+ syntax: ${name}`);
  }

  assert.doesNotMatch(source, /\bsudo\b/);
  assert.doesNotMatch(source, /\brmdir\s+--/);
});

test('bad arguments print usage and exit 2', (t) => {
  const { run } = fixture(t);
  for (const args of [[], ['invalid'], ['cleanup', 'extra']]) {
    const result = run(args);
    expectStatus(result, 2);
    assert.match(result.stderr, /usage:/i);
  }
});

test('cleanup removes PGDATA and PGSOCK without requiring PostgreSQL', (t) => {
  const { runnerTemp, run } = fixture(t);
  const data = join(runnerTemp, 'condola-pg16-data');
  const socket = join(runnerTemp, 'condola-pg16-sock');
  const unrelated = join(runnerTemp, 'keep-me');

  mkdirSync(data);
  mkdirSync(socket);
  writeFileSync(join(data, 'fake-database'), 'fixture');
  writeFileSync(join(socket, 'fake-socket'), 'fixture');
  writeFileSync(unrelated, 'keep');

  expectStatus(run(['cleanup']), 0);

  assert.equal(existsSync(data), false);
  assert.equal(existsSync(socket), false);
  assert.equal(existsSync(unrelated), true);
});

test('cleanup succeeds when runner _work is under HOME', (t) => {
  const { runnerTemp, workspace, home, run } = fixture(t, true);
  const data = join(runnerTemp, 'condola-pg16-data');
  const socket = join(runnerTemp, 'condola-pg16-sock');
  const artifacts = join(workspace, 'e2e-artifacts');
  const oldDir = join(artifacts, 'old-directory');
  const protectedFile = join(home, 'important.txt');

  mkdirSync(data);
  mkdirSync(socket);
  mkdirSync(oldDir, { recursive: true });
  writeFileSync(join(data, 'fake-database'), 'fixture');
  writeFileSync(join(oldDir, 'old.log'), 'fixture');
  writeFileSync(protectedFile, 'preserve');
  makeOld(join(oldDir, 'old.log'));
  makeOld(oldDir);
  makeOld(protectedFile);

  expectStatus(run(['cleanup']), 0);

  assert.equal(existsSync(data), false);
  assert.equal(existsSync(socket), false);
  assert.equal(existsSync(oldDir), false);
  assert.equal(readFileSync(protectedFile, 'utf8'), 'preserve');
});

test('cleanup requires RUNNER_TEMP', (t) => {
  const { run } = fixture(t);
  const result = run(['cleanup'], { RUNNER_TEMP: '' });
  expectStatus(result, 1);
  assert.match(result.stderr, /RUNNER_TEMP/);
});

test('cleanup refuses RUNNER_TEMP inside HOME', (t) => {
  const { home, run } = fixture(t);
  const data = join(home, 'condola-pg16-data');
  mkdirSync(data);
  const protectedFile = join(data, 'important.txt');
  writeFileSync(protectedFile, 'preserve');

  const result = run(['cleanup'], { RUNNER_TEMP: home });

  expectStatus(result, 1);
  assert.match(result.stderr, /refusing.*HOME/i);
  assert.equal(readFileSync(protectedFile, 'utf8'), 'preserve');
});

test('cleanup refuses a symlink escaping into HOME', (t) => {
  const { runnerTemp, home, run } = fixture(t);
  const protectedFile = join(home, 'important.txt');
  const data = join(runnerTemp, 'condola-pg16-data');

  writeFileSync(protectedFile, 'preserve');
  symlinkSync(protectedFile, data);

  const result = run(['cleanup']);

  expectStatus(result, 1);
  assert.match(result.stderr, /refusing.*HOME/i);
  assert.equal(readFileSync(protectedFile, 'utf8'), 'preserve');
  assert.equal(existsSync(data), true);
});

test('cleanup refuses a symlink escaping _work into HOME', (t) => {
  const { runnerTemp, home, run } = fixture(t, true);
  const protectedFile = join(home, 'important.txt');
  const data = join(runnerTemp, 'condola-pg16-data');

  writeFileSync(protectedFile, 'preserve');
  symlinkSync(protectedFile, data);

  const result = run(['cleanup']);

  expectStatus(result, 1);
  assert.match(result.stderr, /refusing.*HOME/i);
  assert.equal(readFileSync(protectedFile, 'utf8'), 'preserve');
  assert.equal(existsSync(data), true);
});

test('RUNNER_TEMP ending in x_temp cannot promote its parent to WORK_ROOT', (t) => {
  const { root, run } = fixture(t);
  const unrelated = join(root, 'unrelated', '_work');
  const fakeTemp = join(unrelated, 'x_temp');
  const protectedFile = join(unrelated, 'important.txt');
  const data = join(fakeTemp, 'condola-pg16-data');

  mkdirSync(fakeTemp, { recursive: true });
  writeFileSync(protectedFile, 'preserve');
  symlinkSync(protectedFile, data);

  // Although the parent ends in /_work, x_temp is not /_temp.
  // WORK_ROOT must instead come from the real GITHUB_WORKSPACE.
  const result = run(['cleanup'], { RUNNER_TEMP: fakeTemp });

  expectStatus(result, 1);
  assert.match(result.stderr, /refusing path outside allowed roots/i);
  assert.equal(readFileSync(protectedFile, 'utf8'), 'preserve');
  assert.equal(existsSync(data), true);
});

test('cleanup refuses WORK_ROOT without a /_work suffix', (t) => {
  const { root, run } = fixture(t);
  const invalidWork = join(root, 'not-work');
  const runnerTemp = join(invalidWork, '_temp');
  const data = join(runnerTemp, 'condola-pg16-data');

  mkdirSync(data, { recursive: true });
  const protectedFile = join(data, 'important.txt');
  writeFileSync(protectedFile, 'preserve');

  const result = run(['cleanup'], { RUNNER_TEMP: runnerTemp });

  expectStatus(result, 1);
  assert.match(result.stderr, /refusing WORK_ROOT.*_work/i);
  assert.equal(readFileSync(protectedFile, 'utf8'), 'preserve');
});

test('prune refuses an invalid WORK_ROOT derived from GITHUB_WORKSPACE', (t) => {
  const { root, run } = fixture(t);
  const invalidWork = join(root, 'not-work');
  const workspace = join(invalidWork, 'Condola-app', 'Condola-app');
  const artifacts = join(workspace, 'e2e-artifacts');
  const protectedFile = join(artifacts, 'old.log');

  mkdirSync(artifacts, { recursive: true });
  writeFileSync(protectedFile, 'preserve');
  makeOld(protectedFile);

  const result = run(['prune'], {
    RUNNER_TEMP: '',
    GITHUB_WORKSPACE: workspace,
  });

  expectStatus(result, 1);
  assert.match(result.stderr, /refusing WORK_ROOT.*_work/i);
  assert.equal(readFileSync(protectedFile, 'utf8'), 'preserve');
});

test('WORK_ROOT must physically resolve to a /_work directory', (t) => {
  const { root, run } = fixture(t);
  const physicalWork = join(root, 'not-work');
  const aliasWork = join(root, 'alias', '_work');
  const physicalTemp = join(physicalWork, '_temp');
  const data = join(physicalTemp, 'condola-pg16-data');

  mkdirSync(data, { recursive: true });
  mkdirSync(join(root, 'alias'));
  symlinkSync(physicalWork, aliasWork);

  const protectedFile = join(data, 'important.txt');
  writeFileSync(protectedFile, 'preserve');

  const result = run(['cleanup'], {
    RUNNER_TEMP: join(aliasWork, '_temp'),
  });

  expectStatus(result, 1);
  assert.match(result.stderr, /refusing WORK_ROOT.*_work/i);
  assert.equal(readFileSync(protectedFile, 'utf8'), 'preserve');
});

test('cleanup refuses HOME itself as WORK_ROOT even with a /_work suffix', (t) => {
  const { work, runnerTemp, run } = fixture(t);
  const data = join(runnerTemp, 'condola-pg16-data');
  const protectedFile = join(data, 'important.txt');

  mkdirSync(data);
  writeFileSync(protectedFile, 'preserve');

  const result = run(['cleanup'], { HOME: work });

  expectStatus(result, 1);
  assert.match(result.stderr, /refusing HOME as an allowed root/i);
  assert.equal(readFileSync(protectedFile, 'utf8'), 'preserve');
});

test('cleanup refuses PGDATA resolving to TEMP_ROOT itself', (t) => {
  const { runnerTemp, run } = fixture(t);
  const data = join(runnerTemp, 'condola-pg16-data');
  const socket = join(runnerTemp, 'condola-pg16-sock');
  const protectedFile = join(runnerTemp, 'important.txt');

  mkdirSync(socket);
  writeFileSync(protectedFile, 'preserve');
  symlinkSync(runnerTemp, data);

  const result = run(['cleanup']);

  expectStatus(result, 1);
  assert.match(result.stderr, /refusing allowed root itself/i);
  assert.equal(existsSync(runnerTemp), true);
  assert.equal(existsSync(data), true);
  assert.equal(existsSync(socket), true);
  assert.equal(readFileSync(protectedFile, 'utf8'), 'preserve');
});

test('cleanup refuses PGSOCK resolving to TEMP_ROOT before deleting PGDATA', (t) => {
  const { runnerTemp, run } = fixture(t);
  const data = join(runnerTemp, 'condola-pg16-data');
  const socket = join(runnerTemp, 'condola-pg16-sock');
  const protectedFile = join(data, 'important.txt');

  mkdirSync(data);
  writeFileSync(protectedFile, 'preserve');
  symlinkSync(runnerTemp, socket);

  const result = run(['cleanup']);

  expectStatus(result, 1);
  assert.match(result.stderr, /refusing allowed root itself/i);
  assert.equal(existsSync(runnerTemp), true);
  assert.equal(existsSync(socket), true);
  assert.equal(readFileSync(protectedFile, 'utf8'), 'preserve');
});

test('cleanup refuses PGDATA resolving to WORK_ROOT itself', (t) => {
  const { work, runnerTemp, run } = fixture(t);
  const data = join(runnerTemp, 'condola-pg16-data');
  const protectedFile = join(work, 'important.txt');

  writeFileSync(protectedFile, 'preserve');
  symlinkSync(work, data);

  const result = run(['cleanup']);

  expectStatus(result, 1);
  assert.match(result.stderr, /refusing allowed root itself/i);
  assert.equal(existsSync(work), true);
  assert.equal(existsSync(data), true);
  assert.equal(readFileSync(protectedFile, 'utf8'), 'preserve');
});

test('prune removes only old artifacts and preserves sibling artifacts', (t) => {
  const { work, workspace, run } = fixture(t);
  const artifacts = join(workspace, 'e2e-artifacts');
  const sibling = join(work, 'e2e-artifacts');
  const oldDir = join(artifacts, 'old-directory');
  const mixedDir = join(artifacts, 'mixed-directory');

  for (const path of [artifacts, sibling, oldDir, mixedDir]) {
    mkdirSync(path, { recursive: true });
  }

  const oldFiles = [
    join(artifacts, 'old.log'),
    join(artifacts, '.old hidden.log'),
    join(oldDir, 'old.log'),
    join(mixedDir, 'old.log'),
  ];
  const newFiles = [
    join(artifacts, 'recent.log'),
    join(mixedDir, 'recent.log'),
  ];
  const outside = join(sibling, 'old.log');

  for (const path of [...oldFiles, ...newFiles, outside]) {
    writeFileSync(path, 'fixture');
  }
  for (const path of [...oldFiles, oldDir, mixedDir, artifacts, outside]) {
    makeOld(path);
  }

  expectStatus(run(['prune']), 0);
  for (const path of [...oldFiles, oldDir]) {
    assert.equal(existsSync(path), false, `Not pruned: ${path}`);
  }
  for (const path of [...newFiles, mixedDir, artifacts, outside]) {
    assert.equal(existsSync(path), true, `Unexpectedly deleted: ${path}`);
  }
});

test('prune succeeds when artifacts are absent', (t) => {
  const { run } = fixture(t);
  expectStatus(run(['prune']), 0);
});

test('guard enforces the 10 GiB threshold and passes on a spacious volume', (t) => {
  const { run } = fixture(t);
  assert.match(source, /\b10485760\b/);
  assert.ok(source.includes('need at least 10 GiB'));
  expectStatus(run(['guard']), 0);
});
