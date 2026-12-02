import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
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
const shardScript = fileURLToPath(new URL('./ci-rls-shards.sh', import.meta.url));
const harnessScript = fileURLToPath(new URL('./ci-rls-shards-local.sh', import.meta.url));
const CHILD_TIMEOUT_MS = 30000;
const EVENT_TIMEOUT_MS = 5000;

async function bounded(promise, description) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for ${description}`)), EVENT_TIMEOUT_MS);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

const workflow = readFileSync(new URL('../.github/workflows/ci-shadow.yml', import.meta.url), 'utf8');

const pgTools = ['pg_ctl', 'postgres', 'postmaster', 'initdb', 'psql'];
const candidateFunction = /^pg_ctl_candidates\(\) \{[\s\S]*?^\}/m;

function fixtureCandidates(candidates) {
  return `pg_ctl_candidates() { printf '%s\\n' ${candidates.map(path => `'${path.replaceAll("'", "'\\''")}'`).join(' ')}; }`;
}

// Absolute paths bypass PATH. Refuse new hard-coded installation paths
// outside the candidate function before executing any fixture shell.
function assertNoSystemPgPaths(block) {
  const body = block.replace(candidateFunction, '').split('\n')
    .filter(line => !line.trimStart().startsWith('#')).join('\n');
  assert.doesNotMatch(body, /\/(?:opt\/homebrew|usr\/local|Applications)\b|\/(?:pg_ctl|postgres|postmaster|initdb|psql)(?![\w.-])/,
    'system PostgreSQL path outside the replaceable candidate function');
}

function fixture(t, runnerInsideHome = false, short = false) {
  const root = realpathSync(mkdtempSync(short ? '/tmp/rls-' : join(tmpdir(), 'ci-mac-runner-disk-')));
  const guardLog = join(root, 'unexpected-pg.log');
  const stubLog = join(root, 'pg-stubs.log');
  t.after(() => {
    try {
      assert.equal(existsSync(guardLog), false, 'unexpected PostgreSQL invocation');
      if (existsSync(stubLog)) {
        for (const path of readFileSync(stubLog, 'utf8').trim().split('\n')) {
          assert.equal(realpathSync(path), path, 'PostgreSQL stub must not be a symlink');
          assert.equal(join(bin, path.split('/').at(-1)), path, 'only fixture stubs may execute');
        }
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  const home = runnerInsideHome ? join(root, 'Users', 'ron') : join(root, 'home');
  const work = runnerInsideHome
    ? join(home, 'actions-runner', '_work')
    : join(root, '_work');
  const runnerTemp = join(work, '_temp');
  const workspace = join(work, 'Condola-app', 'Condola-app');

  for (const path of [runnerTemp, workspace, home]) {
    mkdirSync(path, { recursive: true });
  }

  const bin = join(root, 'bin');
  mkdirSync(bin);
  for (const tool of pgTools.filter(tool => tool !== 'pg_ctl')) {
    writeFileSync(join(bin, tool), '#!/bin/bash\nprintf "%s\\n" "$0" >> "$PG_GUARD_LOG"\nexit 97\n', { mode: 0o755 });
  }
  // Real Node is needed only for the loopback probe; other DB tools are stubs.
  writeFileSync(join(bin, 'node'), '#!/bin/bash\nexec "$FIXTURE_NODE" "$@"\n', { mode: 0o755 });
  writeFileSync(join(bin, 'lsof'), '#!/bin/bash\nexit 1\n', { mode: 0o755 });
  const dfLog = join(root, 'df.log');
  writeFileSync(join(bin, 'df'), `#!/bin/bash
printf '%s\n' "$@" > "$DF_LOG"
[ "$#" -eq 2 ] && [ "$1" = -kP ] && [ -d "$2" ] || exit 1
printf '%s\n' "$DF_OUTPUT"
exit "$DF_STATUS"
`, { mode: 0o755 });
  const pgLog = join(root, 'pg.log');
  writeFileSync(join(bin, 'pg_ctl'), `#!/bin/bash
printf '%s\\n' "$*" >> "$PG_LOG"
if [ "\${!#}" = stop ]; then rm -f "$2/postmaster.pid"; fi
exit 0
`, { mode: 0o755 });
  // Supply realistic postmaster identities without starting any DB.
  const psDir = join(root, 'ps');
  mkdirSync(psDir);
  writeFileSync(join(bin, 'ps'), `#!/bin/bash
if [ -f "$PS_DIR/\${!#}" ]; then cat "$PS_DIR/\${!#}"; else exec /bin/ps "$@"; fi
`, { mode: 0o755 });
  let nextPid = 900000;
  function mockPostmaster(data, command = `/opt/postgresql/bin/postgres -D ${data} -p 25432`) {
    const pid = String(nextPid++);
    writeFileSync(join(data, 'postmaster.pid'), pid + '\n');
    writeFileSync(join(psDir, pid), command + '\n');
  }

  const env = {
    RUNNER_TEMP: runnerTemp,
    GITHUB_WORKSPACE: workspace,
    HOME: home,
    PATH: `${bin}:/usr/bin:/bin`,
    FIXTURE_NODE: process.execPath,
    PG_GUARD_LOG: guardLog,
    PG_STUB_LOG: stubLog,
    PG_BIN: bin,
    PG_LOG: pgLog,
    PS_DIR: psDir,
    DF_LOG: dfLog,
    DF_OUTPUT: dfOutput('10485760'),
    DF_STATUS: '0',
  };

  function bash(args, overrides = {}, candidates = [join(bin, 'pg_ctl')]) {
    const spawnEnv = { ...env, ...overrides };
    assert.equal(spawnEnv.PATH, env.PATH);
    assert.equal(spawnEnv.PG_BIN, bin);
    for (const path of [...pgTools.map(tool => join(bin, tool)), ...candidates]) {
      assert.equal(realpathSync(path), path, 'PostgreSQL executable must be a physical fixture stub');
      assert.equal(join(bin, path.split('/').at(-1)), path);
      const body = readFileSync(path, 'utf8');
      assert.ok(body.startsWith('#!/bin/bash\n'), 'expected a shell stub, not a PostgreSQL binary');
      let record = 'printf "%s\\n" "$0" >> "$PG_STUB_LOG"\n';
      if (path === join(bin, 'pg_ctl') || candidates.includes(path)) {
        record += 'case " $* " in *" -t 60 "*) ;; *) echo "$0 missing -t 60" >> "$PG_GUARD_LOG"; exit 97;; esac\n';
      }
      if (path === join(bin, 'psql')) {
        record += '[ "${PGCONNECT_TIMEOUT:-}" = 10 ] || { echo "$0 missing PGCONNECT_TIMEOUT=10" >> "$PG_GUARD_LOG"; exit 97; }\n';
      }
      if (!body.includes(record)) writeFileSync(path, body.replace('#!/bin/bash\n', '#!/bin/bash\n' + record));
    }
    for (const path of [script, shardScript, harnessScript]) {
      assertNoSystemPgPaths(readFileSync(path, 'utf8'));
    }

    // Source the real helpers and replace candidates in this shell only.
    if (args[0] === script || args[0] === shardScript) {
      const main = args[0] === script ? 'disk_main' : 'shard_main';
      args = ['-c', `source "$1"; shift; ${fixtureCandidates(candidates)}; ${main} "$@"`, 'bash', ...args];
    }
    const result = spawnSync('/bin/bash', args, {
      cwd: root,
      env: spawnEnv,
      encoding: 'utf8',
      timeout: CHILD_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
    assert.ifError(result.error);
    return result;
  }

  function run(args, overrides = {}, candidates) {
    return bash([script, ...args], overrides, candidates);
  }
  function expectDfVolume(volume) {
    assert.equal(readFileSync(dfLog, 'utf8'), `-kP\n${volume}\n`);
  }

  return { root, work, runnerTemp, workspace, home, bin, pgLog, run, bash, expectDfVolume, mockPostmaster };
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

function dfOutput(available) {
  return `Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/fake 20000000 1 ${available} 1% /fake`;
}

for (const [name, output, status, expected, diagnostic] of [
  ['below 10 GiB', dfOutput('10485759'), '0', 1, /need at least 10 GiB/],
  ['exactly 10 GiB', dfOutput('10485760'), '0', 0],
  ['zero space', dfOutput('0'), '0', 1, /invalid available disk space/],
  ['non-numeric space', dfOutput('10485760junk'), '0', 1, /cannot parse available disk space/],
  ['empty output', '', '0', 1, /cannot parse available disk space/],
  ['df error with valid-looking output', dfOutput('10485760'), '1', 1, /df failed/],
]) {
  test(`guard: ${name}`, (t) => {
    const { run, workspace, expectDfVolume } = fixture(t);
    const result = run(['guard'], { DF_OUTPUT: output, DF_STATUS: status });
    expectStatus(result, expected);
    if (diagnostic) assert.match(result.stderr, diagnostic);
    expectDfVolume(workspace);
  });
}

test('guard falls back to RUNNER_TEMP when GITHUB_WORKSPACE does not exist', (t) => {
  const { run, runnerTemp, workspace, expectDfVolume } = fixture(t);
  expectStatus(run(['guard'], { GITHUB_WORKSPACE: join(workspace, 'missing') }), 0);
  expectDfVolume(runnerTemp);
});

test('guard refuses when neither volume exists', (t) => {
  const { run, runnerTemp, workspace } = fixture(t);
  const result = run(['guard'], {
    GITHUB_WORKSPACE: join(workspace, 'missing'),
    RUNNER_TEMP: join(runnerTemp, 'missing'),
  });
  expectStatus(result, 1);
  assert.match(result.stderr, /must be an existing directory/);
});

test('prune refuses an old artifact symlink targeting a file elsewhere in workspace', (t) => {
  const { workspace, run } = fixture(t);
  const artifacts = join(workspace, 'e2e-artifacts');
  const target = join(workspace, 'src', 'important.ts');
  const link = join(artifacts, 'old-link');
  mkdirSync(artifacts);
  mkdirSync(join(workspace, 'src'));
  writeFileSync(target, 'preserve');
  symlinkSync(target, link);
  // Age the link itself, not the target (find -P inspects the link).
  const touch = spawnSync('/usr/bin/touch', ['-h', '-t', '200001010000', link], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, killSignal: 'SIGKILL' });
  assert.ifError(touch.error);
  expectStatus(touch, 0);

  const result = run(['prune']);
  expectStatus(result, 1);
  assert.match(result.stderr, /refusing prune path outside artifacts/);
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.equal(readFileSync(target, 'utf8'), 'preserve');
});

test('prune refuses a symlinked artifacts directory even inside workspace', (t) => {
  const { workspace, run } = fixture(t);
  const target = join(workspace, 'other-artifacts');
  const link = join(workspace, 'e2e-artifacts');
  mkdirSync(target);
  const old = join(target, 'old.log');
  writeFileSync(old, 'preserve');
  makeOld(old);
  symlinkSync(target, link);

  const result = run(['prune']);
  expectStatus(result, 1);
  assert.match(result.stderr, /refusing symlinked artifacts directory/);
  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.equal(readFileSync(old, 'utf8'), 'preserve');
});

// Exercise the actual guard functions with synthetic *resolved* paths,
// without accessing /Users or adding a production override of its protection.
function checkProtectedPath(bash, command) {
  return bash(['-c', `source "$1"
resolve_path() { printf '%s\n' "$1"; }
HOME_ROOT=/unrelated-home
TEMP_ROOT=/Users
WORK_ROOT=
${command}
`, 'bash', script]);
}

test('validate_root refuses a single-segment /Users home', (t) => {
  const { bash } = fixture(t);
  const result = checkProtectedPath(bash, 'validate_root /Users/fixture-user');
  expectStatus(result, 1);
  assert.match(result.stderr, /refusing user home directory as an allowed root/);
});

test('guard_path refuses a single-segment /Users home even under an allowed prefix', (t) => {
  const { bash } = fixture(t);
  const result = checkProtectedPath(bash, 'guard_path /Users/fixture-user');
  expectStatus(result, 1);
  assert.match(result.stderr, /refusing user home directory:/);
});

test('both path guards accept a nested /Users runner _work path', (t) => {
  const { bash } = fixture(t);
  const result = checkProtectedPath(bash, `
validate_root /Users/fixture-user/actions-runner/_work
guard_path /Users/fixture-user/actions-runner/_work
`);
  expectStatus(result, 0);
  assert.equal(result.stdout.trim(), '/Users/fixture-user/actions-runner/_work');
});

function inlineRun(step, candidates) {
  const lines = workflow.split('\n');
  const start = lines.findIndex((line) => line.startsWith(`      - name: ${step}`));
  assert.ok(start >= 0, `Missing workflow step: ${step}`);
  const end = lines.findIndex((line, index) => index > start && /^      - /.test(line));
  const stepLines = lines.slice(start + 1, end === -1 ? undefined : end);
  const run = stepLines.indexOf('        run: |');
  assert.ok(run >= 0, `Missing run block: ${step}`);
  const block = [];
  for (const line of stepLines.slice(run + 1)) {
    if (line.trim() && !line.startsWith('          ')) break;
    block.push(line.slice(10));
  }
  const body = block.join('\n');
  assert.match(body, candidateFunction, 'expected a replaceable candidate function');
  assertNoSystemPgPaths(body);
  return body.replace(candidateFunction, candidates
    ? fixtureCandidates(candidates)
    : 'pg_ctl_candidates() { printf "%s\\n" "$PG_BIN/pg_ctl"; }');
}

for (const mode of ['cleanup', 'shard stop', 'Pre-job cleanup', 'Post-job cleanup']) {
  test(`${mode}: failing injected pg_ctl candidates never fall back to system or PATH binaries`, (t) => {
    const { runnerTemp, bin, bash, run, pgLog, mockPostmaster } = fixture(t);
    const suffix = mode === 'shard stop' ? '-s1' : '';
    const data = join(runnerTemp, 'condola-pg16-data' + suffix);
    const sock = join(runnerTemp, 'condola-pg16-sock' + suffix);
    mkdirSync(data);
    mkdirSync(sock);
    mockPostmaster(data);
    const candidateLog = join(bin, 'candidate.log');
    const candidates = ['first-ctl', 'second-ctl'].map(name => join(bin, name));
    for (const candidate of candidates) {
      writeFileSync(candidate, `#!/bin/bash
printf '%s %s\\n' "$0" "\${!#}" >> "$CANDIDATE_LOG"
exit 4
`, { mode: 0o755 });
    }
    const env = { CANDIDATE_LOG: candidateLog };
    const result = mode === 'cleanup' ? run(['cleanup'], env, candidates)
      : mode === 'shard stop' ? bash([shardScript, 'stop'], env, candidates)
        : bash(['-c', inlineRun(mode, candidates)], env, candidates);
    expectStatus(result, 1);
    assert.equal(existsSync(data), true);
    assert.equal(existsSync(sock), true);
    assert.equal(existsSync(pgLog), false, 'PG_BIN/PATH fallback must not execute');
    assert.deepEqual(readFileSync(candidateLog, 'utf8').trim().split('\n'),
      candidates.flatMap(candidate => [`${candidate} stop`, `${candidate} status`]));
  });
}

for (const step of ['Pre-job cleanup', 'Post-job cleanup']) {
  test(`${step}: only cleans disposable paths and workspace entries`, (t) => {
    const { bash, runnerTemp, workspace, home, work } = fixture(t, true);
    const canary = join(home, 'important.txt');
    const sibling = join(work, 'keep.txt');
    const unrelated = join(runnerTemp, 'keep.txt');
    const link = join(workspace, 'home-link');
    for (const file of [canary, sibling, unrelated]) writeFileSync(file, 'preserve');
    symlinkSync(canary, link);
    mkdirSync(join(runnerTemp, 'condola-pg16-sock'));
    mkdirSync(join(workspace, 'node_modules'));
    writeFileSync(join(workspace, 'checkout-file'), 'remove');

    const result = bash(['-c', inlineRun(step)]);
    expectStatus(result, 0);
    for (const file of [canary, sibling, unrelated]) {
      assert.equal(readFileSync(file, 'utf8'), 'preserve');
    }
    assert.equal(existsSync(workspace), true);
    assert.equal(existsSync(link), false, 'cleanup unlinks workspace entries without following them');
    assert.equal(existsSync(join(workspace, 'checkout-file')), false);
    assert.equal(existsSync(join(workspace, 'node_modules')), false);
    assert.equal(existsSync(join(runnerTemp, 'condola-pg16-sock')), false);
  });

  test(`${step}: refuses workspace outside _work and preserves its symlink and HOME canary`, (t) => {
    const { bash, home } = fixture(t, true);
    const unsafeWorkspace = join(home, 'other-checkout');
    const canary = join(home, 'important.txt');
    const link = join(unsafeWorkspace, 'home-link');
    mkdirSync(unsafeWorkspace);
    writeFileSync(canary, 'preserve');
    symlinkSync(canary, link);

    const result = bash(['-c', inlineRun(step)], { GITHUB_WORKSPACE: unsafeWorkspace });
    expectStatus(result, 1);
    assert.match(result.stdout, /Refusing workspace cleanup outside runner _work/);
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.equal(readFileSync(canary, 'utf8'), 'preserve');
  });

  test(`${step}: refuses symlinked disposable path and preserves workspace symlink`, (t) => {
    const { bash, runnerTemp, workspace, home } = fixture(t, true);
    const canary = join(home, 'important.txt');
    const link = join(workspace, 'home-link');
    writeFileSync(canary, 'preserve');
    symlinkSync(canary, link);
    const socket = join(runnerTemp, 'condola-pg16-sock');
    symlinkSync(home, socket);

    const result = bash(['-c', inlineRun(step)]);
    expectStatus(result, 1);
    assert.match(result.stdout, /Refusing symlinked PostgreSQL path/);
    assert.equal(lstatSync(socket).isSymbolicLink(), true);
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.equal(readFileSync(canary, 'utf8'), 'preserve');
  });

  test(`${step}: missing workspace is safe`, (t) => {
    const { bash, workspace, runnerTemp, expectDfVolume } = fixture(t);
    const result = bash(['-c', inlineRun(step)], { GITHUB_WORKSPACE: join(workspace, 'missing') });
    expectStatus(result, 0);
    if (step === 'Pre-job cleanup') expectDfVolume(runnerTemp);
  });
}

test('Pre-job cleanup: fails when available space is below 10 GiB', (t) => {
  const { bash, workspace, expectDfVolume } = fixture(t);
  const result = bash(['-c', inlineRun('Pre-job cleanup')], { DF_OUTPUT: dfOutput('10485759') });
  expectStatus(result, 1);
  assert.match(result.stdout, /Insufficient disk space/);
  expectDfVolume(workspace);
});

test('cleanup stops all shard clusters by datadir and removes only their data/socket dirs', (t) => {
  const { runnerTemp, run, pgLog, mockPostmaster } = fixture(t);
  const dataDirs = [join(runnerTemp, 'condola-pg16-data'), join(runnerTemp, 'condola-pg16-data-s1'), join(runnerTemp, 'condola-pg16-data-s2')];
  const sockDirs = [join(runnerTemp, 'condola-pg16-sock'), join(runnerTemp, 'condola-pg16-sock-s1'), join(runnerTemp, 'condola-pg16-sock-s2')];
  for (const path of [...dataDirs, ...sockDirs]) mkdirSync(path);
  for (const path of dataDirs) mockPostmaster(path, `/opt/postgresql/bin/postgres -D ${path}/. -p 25432`);
  const unrelated = join(runnerTemp, 'unrelated');
  mkdirSync(unrelated);
  expectStatus(run(['cleanup']), 0);
  assert.deepEqual(readFileSync(pgLog, 'utf8').trim().split('\n').sort(), dataDirs.map(path => `-D ${path} -t 60 -m immediate stop`).sort());
  for (const path of [...dataDirs, ...sockDirs]) assert.equal(existsSync(path), false);
  assert.equal(existsSync(unrelated), true);
});

test('shard stop preserves shard zero for later CI steps', (t) => {
  const { runnerTemp, bash, pgLog, mockPostmaster } = fixture(t);
  const primary = join(runnerTemp, 'condola-pg16-data');
  const shard = join(runnerTemp, 'condola-pg16-data-s1');
  const socket = join(runnerTemp, 'condola-pg16-sock-s1');
  for (const path of [primary, shard, socket]) mkdirSync(path);
  mockPostmaster(primary);
  mockPostmaster(shard);
  expectStatus(bash([shardScript, 'stop']), 0);
  assert.equal(existsSync(primary), true);
  assert.equal(existsSync(shard), false);
  assert.equal(existsSync(socket), false);
  assert.equal(readFileSync(pgLog, 'utf8').trim(), `-D ${shard} -t 60 -m immediate stop`);
});

for (const command of ['cleanup', 'stop-shards']) {
  test(`${command} refuses a shard datadir symlink into HOME before touching any cluster`, (t) => {
    const { runnerTemp, home, run, pgLog } = fixture(t);
    const canary = join(home, 'important.txt');
    const data = join(runnerTemp, 'condola-pg16-data-s1');
    const link = join(runnerTemp, 'condola-pg16-data-s2');
    mkdirSync(data);
    writeFileSync(canary, 'preserve');
    symlinkSync(home, link);
    const result = run([command]);
    expectStatus(result, 1);
    assert.match(result.stderr, /refusing.*HOME/i);
    assert.equal(readFileSync(canary, 'utf8'), 'preserve');
    assert.equal(existsSync(data), true);
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.equal(existsSync(pgLog), false);
  });
}

for (const step of ['Pre-job cleanup', 'Post-job cleanup']) {
  test(`${step}: stops and removes shard leftovers by datadir`, (t) => {
    const { bash, runnerTemp, pgLog, mockPostmaster } = fixture(t);
    const shards = ['-s1', '-s2'];
    for (const suffix of shards) {
      mkdirSync(join(runnerTemp, 'condola-pg16-data' + suffix));
      mockPostmaster(join(runnerTemp, 'condola-pg16-data' + suffix));
      mkdirSync(join(runnerTemp, 'condola-pg16-sock' + suffix));
    }
    expectStatus(bash(['-c', inlineRun(step)]), 0);
    for (const suffix of shards) {
      assert.equal(existsSync(join(runnerTemp, 'condola-pg16-data' + suffix)), false);
      assert.equal(existsSync(join(runnerTemp, 'condola-pg16-sock' + suffix)), false);
    }
    assert.deepEqual(readFileSync(pgLog, 'utf8').trim().split('\n'), shards.map(suffix => `-D ${join(runnerTemp, 'condola-pg16-data' + suffix)} -t 60 -m immediate stop`));
  });

  test(`${step}: refuses symlinked shard datadir, preserves HOME canary and prior shard`, (t) => {
    const { bash, runnerTemp, home, pgLog } = fixture(t);
    const canary = join(home, 'important.txt');
    const data = join(runnerTemp, 'condola-pg16-data-s1');
    const link = join(runnerTemp, 'condola-pg16-data-s2');
    mkdirSync(data);
    writeFileSync(canary, 'preserve');
    symlinkSync(home, link);
    const result = bash(['-c', inlineRun(step)]);
    expectStatus(result, 1);
    assert.match(result.stdout, /Refusing symlinked PostgreSQL path/);
    assert.equal(readFileSync(canary, 'utf8'), 'preserve');
    assert.equal(existsSync(data), true);
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.equal(existsSync(pgLog), false);
  });
}

// Exercise orchestration with fake tools only; no actual database or TCP bind.
function cloneFixture(t) {
  const f = fixture(t, false, true);
  const data = join(f.runnerTemp, 'condola-pg16-data');
  const sock = join(f.runnerTemp, 'condola-pg16-sock');
  mkdirSync(data, { mode: 0o700 });
  mkdirSync(sock);
  writeFileSync(join(data, 'seeded'), 'schema and seed');
  f.mockPostmaster(data);
  writeFileSync(join(data, 'postmaster.opts'), 'primary options');
  writeFileSync(join(data, 'ci-postgres.log'), 'primary log');
  // pg_ctl is already a recorder. Fake psql returns the actual expected
  // datadir, and fake node returns the result of the IPv4 listener probe.
  writeFileSync(join(f.bin, 'psql'), `#!/bin/bash
[ "$PGCONNECT_TIMEOUT" = 10 ] && [ "$1" = -X ] || exit 1
for name in PGHOST PGHOSTADDR PGPORT PGSERVICE PGSERVICEFILE PGOPTIONS PGDATABASE PGUSER PGPASSWORD; do
  [ -z "\${!name+x}" ] || exit 1
done
while [ "$#" -gt 0 ]; do
  if [ "$1" = -p ]; then port="$2"; shift; fi
  shift
done
if [ "$port" = 25432 ]; then echo "$RUNNER_TEMP/condola-pg16-data";
else echo "$RUNNER_TEMP/condola-pg16-data-s$((port-25432))"; fi
`, { mode: 0o755 });
  writeFileSync(join(f.bin, 'node'), '#!/bin/bash\n[ "$2" != "${OCCUPIED_PORT:-}" ]\n', { mode: 0o755 });
  writeFileSync(join(f.bin, 'cp'), '#!/bin/bash\nif [ "$1" = -c ]; then exit 1; fi\nexec /bin/cp "$@"\n', { mode: 0o755 });
  writeFileSync(join(f.bin, 'lsof'), '#!/bin/bash\nexit 1\n', { mode: 0o755 });
  const envFile = join(f.runnerTemp, 'env');
  const env = {
    DATABASE_URL: 'postgres://condola:condola@127.0.0.1:25432/condola',
    GITHUB_ENV: envFile,
  };
  return { ...f, data, sock, envFile, env };
}

test('clone stops primary before copy, falls back to ordinary copy, restarts on distinct ports and exports URLs without logging them', (t) => {
  const { bash, data, sock, envFile, env, pgLog } = cloneFixture(t);
  const overrides = Object.fromEntries(['PGHOST', 'PGHOSTADDR', 'PGPORT', 'PGSERVICE', 'PGSERVICEFILE',
    'PGOPTIONS', 'PGDATABASE', 'PGUSER', 'PGPASSWORD'].map(name => [name, 'override']));
  const result = bash([shardScript, 'clone', '3'], { ...env, ...overrides, PGCONNECT_TIMEOUT: '99' });
  expectStatus(result, 0);
  for (let k = 1; k < 3; k++) {
    assert.equal(readFileSync(join(data + '-s' + k, 'seeded'), 'utf8'), 'schema and seed');
    assert.equal(existsSync(sock + '-s' + k), true);
    assert.equal(lstatSync(data + '-s' + k).mode & 0o777, 0o700);
    for (const name of ['postmaster.opts', 'ci-postgres.log']) {
      assert.equal(existsSync(join(data + '-s' + k, name)), false);
      assert.equal(existsSync(join(data, name)), true);
    }
  }
  const calls = readFileSync(pgLog, 'utf8').trim().split('\n');
  assert.match(calls[0], / status$/);
  assert.match(calls[1], / -m fast stop$/);
  for (let k = 0; k < 3; k++) {
    assert.ok(calls[k + 2].includes(`-p ${25432 + k} -k '${sock + (k ? '-s' + k : '')}'`), calls[k + 2]);
    assert.match(calls[k + 2], /autovacuum_vacuum_insert_threshold=-1/);
  }
  assert.equal(readFileSync(envFile, 'utf8').trim().split('\n').length, 4);
  assert.match(readFileSync(envFile, 'utf8'), /RLS_SHARDS=3/);
  assert.match(readFileSync(envFile, 'utf8'), /DATABASE_URL_SHARD_2=.*:25434\/condola/);
  assert.doesNotMatch(result.stdout + result.stderr, /postgres:\/\//);
});

test('clone refuses to stop a primary with an unconfirmed postmaster identity', (t) => {
  const { bash, data, env, pgLog } = cloneFixture(t);
  writeFileSync(join(data, 'postmaster.pid'), '-1\n');
  const result = bash([shardScript, 'clone', '2'], env);
  expectStatus(result, 1);
  assert.match(result.stderr, /primary postmaster identity could not be confirmed/);
  assert.doesNotMatch(readFileSync(pgLog, 'utf8'), / stop/);
  assert.equal(existsSync(data + '-s1'), false);
});

test('occupied shard port fails before primary stop or copying', (t) => {
  const { bash, data, env, envFile, pgLog } = cloneFixture(t);
  const result = bash([shardScript, 'clone', '3'], { ...env, OCCUPIED_PORT: '25434' });
  expectStatus(result, 1);
  assert.match(result.stderr, /port 25434 is occupied/);
  assert.doesNotMatch(readFileSync(pgLog, 'utf8'), / stop/);
  assert.equal(existsSync(data + '-s1'), false);
  assert.equal(existsSync(envFile), false);
});

test('stop refuses a symlinked shard socket even inside RUNNER_TEMP', (t) => {
  const { runnerTemp, bash, pgLog } = fixture(t);
  const target = join(runnerTemp, 'unrelated');
  const socket = join(runnerTemp, 'condola-pg16-sock-s1');
  const data = join(runnerTemp, 'condola-pg16-data-s1');
  mkdirSync(target);
  mkdirSync(data);
  writeFileSync(join(target, 'keep'), 'preserve');
  symlinkSync(target, socket);
  const result = bash([shardScript, 'stop']);
  expectStatus(result, 1);
  assert.match(result.stderr, /refusing symlinked PostgreSQL path/);
  assert.equal(readFileSync(join(target, 'keep'), 'utf8'), 'preserve');
  assert.equal(existsSync(data), true);
  assert.equal(existsSync(pgLog), false);
});

test('local harness rejects a nonempty RUNNER_TEMP before starting any cluster', (t) => {
  const { runnerTemp, bash, pgLog } = fixture(t);
  const canary = join(runnerTemp, 'keep');
  writeFileSync(canary, 'preserve');
  const harness = fileURLToPath(new URL('./ci-rls-shards-local.sh', import.meta.url));
  const result = bash([harness]);
  expectStatus(result, 1);
  assert.match(result.stderr, /RUNNER_TEMP/);
  assert.equal(readFileSync(canary, 'utf8'), 'preserve');
  assert.equal(existsSync(pgLog), false);
});

// Simulate real stop/status semantics without calling a PostgreSQL binary.
for (const mode of ['cleanup', 'shard stop', 'Pre-job cleanup', 'Post-job cleanup']) {
  for (const state of ['stale', 'live']) {
    test(`${mode}: ${state} pid on shard 1 does not wedge remaining cleanup`, (t) => {
      const { runnerTemp, workspace, bin, bash, run, pgLog, mockPostmaster } = fixture(t);
      const suffixes = ['', '-s1', '-s2'];
      for (const suffix of suffixes) {
        const data = join(runnerTemp, 'condola-pg16-data' + suffix);
        mkdirSync(data);
        mkdirSync(join(runnerTemp, 'condola-pg16-sock' + suffix));
        mockPostmaster(data);
      }
      writeFileSync(join(workspace, 'debris'), 'remove');
      writeFileSync(join(bin, 'pg_ctl'), `#!/bin/bash
printf '%s\\n' "$*" >> "$PG_LOG"
if [ "\${!#}" = status ]; then
  [ "\${2##*/}" = condola-pg16-data-s1 ] || exit 4
  [ "$PID_STATE" = stale ] && exit 3
  exit 0
fi
[ "\${2##*/}" != condola-pg16-data-s1 ] || exit 1
rm -f "$2/postmaster.pid"
`, { mode: 0o755 });
      const env = { PID_STATE: state };
      const result = mode === 'cleanup' ? run(['cleanup'], env)
        : mode === 'shard stop' ? bash([shardScript, 'stop'], env)
          : bash(['-c', inlineRun(mode)], env);
      expectStatus(result, state === 'live' ? 1 : 0);
      const calls = readFileSync(pgLog, 'utf8');
      for (const suffix of suffixes) {
        const keep = (suffix === '' && mode === 'shard stop') || (suffix === '-s1' && state === 'live');
        const data = join(runnerTemp, 'condola-pg16-data' + suffix);
        assert.equal(existsSync(data), keep);
        assert.equal(existsSync(join(runnerTemp, 'condola-pg16-sock' + suffix)), keep);
        if (suffix || mode !== 'shard stop') assert.ok(calls.includes(`-D ${data} -t 60 -m immediate stop`));
      }
      assert.ok(calls.includes('-s1 -t 60 status'));
      if (mode.endsWith('job cleanup')) assert.equal(existsSync(join(workspace, 'debris')), false);
    });
  }
}

for (const mode of ['cleanup', 'shard stop', 'Pre-job cleanup', 'Post-job cleanup']) {
  test(`${mode}: cleans a recycled PID, wrong datadir, and malformed PID without signaling`, async (t) => {
    const { runnerTemp, bash, run, pgLog, mockPostmaster } = fixture(t);
    const sleeper = spawn('/bin/sleep', ['60'], { stdio: 'ignore', timeout: CHILD_TIMEOUT_MS, killSignal: 'SIGKILL' });
    t.after(async () => {
      if (sleeper.exitCode === null && sleeper.signalCode === null) {
        const closed = bounded(once(sleeper, 'close'), 'sleeper close');
        sleeper.kill('SIGKILL');
        await closed;
      }
    });
    await bounded(once(sleeper, 'spawn'), 'sleeper spawn');
    const dirs = [1, 2, 3, 4].map(k => join(runnerTemp, 'condola-pg16-data-s' + k));
    for (const data of dirs) mkdirSync(data);
    writeFileSync(join(dirs[0], 'postmaster.pid'), sleeper.pid + '\n');
    // A postgres command for a different directory, even with a shared prefix.
    const other = dirs[1] + '-other';
    mkdirSync(other);
    mockPostmaster(dirs[1], `/opt/postgresql/bin/postgres -D ${other} -p 5432`);
    writeFileSync(join(dirs[2], 'postmaster.pid'), '-1\n');
    const result = mode === 'cleanup' ? run(['cleanup'])
      : mode === 'shard stop' ? bash([shardScript, 'stop'])
        : bash(['-c', inlineRun(mode)]);
    expectStatus(result, 0);
    for (const data of dirs) assert.equal(existsSync(data), false);
    assert.equal(existsSync(other), true);
    assert.equal(existsSync(pgLog), false, 'stale PID must never reach pg_ctl');
    assert.doesNotThrow(() => process.kill(sleeper.pid, 0));
  });

  test(`${mode}: ignores non-numeric shard lookalikes`, (t) => {
    const { runnerTemp, bash, run, pgLog, mockPostmaster } = fixture(t);
    const decoys = ['condola-pg16-data-summary.log', 'condola-pg16-sock-s2-extra'];
    for (const name of decoys) writeFileSync(join(runnerTemp, name), 'keep');
    const data = join(runnerTemp, 'condola-pg16-data-s1');
    const sock = join(runnerTemp, 'condola-pg16-sock-s1');
    mkdirSync(data);
    mkdirSync(sock);
    mockPostmaster(data);
    const result = mode === 'cleanup' ? run(['cleanup'])
      : mode === 'shard stop' ? bash([shardScript, 'stop'])
        : bash(['-c', inlineRun(mode)]);
    expectStatus(result, 0);
    assert.equal(existsSync(data), false);
    assert.equal(existsSync(sock), false);
    for (const name of decoys) assert.equal(readFileSync(join(runnerTemp, name), 'utf8'), 'keep');
    assert.equal(readFileSync(pgLog, 'utf8').trim(), `-D ${data} -t 60 -m immediate stop`);
  });
}

test('clone rejects reserved ports at base or inside range, and range overflow', (t) => {
  const { bash, env, pgLog } = cloneFixture(t);
  for (const [base, n] of [[5432, 1], [55432, 1], [5430, 3], [55430, 3], [60000, 5537]]) {
    const result = bash([shardScript, 'clone', String(n)], { ...env, RLS_PORT_BASE: String(base) });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /port range|RLS_PORT_BASE|reserved/i);
  }
  assert.equal(existsSync(pgLog), false);
});

test('clone checks shard sockets even when the primary fits; start rejects an overlong socket', (t) => {
  const { bash, env, pgLog, root } = cloneFixture(t);
  const suffix = '/condola-pg16-sock/.s.PGSQL.25432';
  const longRoot = join(root, 'x'.repeat(103 - Buffer.byteLength(root + '/' + suffix)));
  mkdirSync(longRoot);
  const data = join(longRoot, 'condola-pg16-data');
  const sock = join(longRoot, 'condola-pg16-sock');
  mkdirSync(data);
  mkdirSync(sock);
  assert.equal(Buffer.byteLength(sock + '/.s.PGSQL.25432'), 103);
  const result = bash([shardScript, 'clone', '3'], { ...env, RUNNER_TEMP: longRoot });
  expectStatus(result, 1);
  assert.match(result.stderr, /socket path.*103 bytes.*sock-s1/i);
  const start = bash(['-c', 'source "$1"; start_cluster "$2" "$3" 25433', 'bash', shardScript, data + '-s1', sock + '-s1']);
  expectStatus(start, 1);
  assert.match(start.stderr, /socket path.*103 bytes/i);
  assert.equal(existsSync(pgLog), false);
  expectStatus(bash(['-c', 'source "$1"; check_socket_path "$2" 25432', 'bash', shardScript, sock]), 0);
});

test('local harness checks all socket paths before initdb', (t) => {
  const { bash, bin, root, pgLog } = fixture(t, false, true);
  const suffix = '/condola-pg16-sock/.s.PGSQL.45432';
  const longRoot = join(root, 'x'.repeat(103 - Buffer.byteLength(root + '/' + suffix)));
  mkdirSync(longRoot);
  const harness = fileURLToPath(new URL('./ci-rls-shards-local.sh', import.meta.url));
  writeFileSync(join(bin, 'initdb'), '#!/bin/bash\nprintf "initdb\\n" >> "$PG_LOG"\nexit 1\n', { mode: 0o755 });
  const result = bash([harness], { RUNNER_TEMP: longRoot, RLS_SHARDS: '3' });
  expectStatus(result, 1);
  assert.match(result.stderr, /socket path.*103 bytes.*sock-s1/i);
  assert.equal(existsSync(pgLog), false);
});

test('port probe checks lsof even after a refused IPv4 connection', (t) => {
  const { bash, bin } = cloneFixture(t);
  writeFileSync(join(bin, 'lsof'), '#!/bin/bash\n[ "$*" = "-nP -iTCP:25433 -sTCP:LISTEN" ] || exit 2\nexit 0\n', { mode: 0o755 });
  expectStatus(bash(['-c', 'source "$1"; port_free 25433', 'bash', shardScript]), 1);
});

test('port probe times out a stuck lsof and fails closed', async (t) => {
  const { bash, bin, root } = cloneFixture(t);
  const pidFile = join(root, 'lsof.pid');
  // Leave a child in the same process group; killing only the wrapper is
  // insufficient. Both processes have a finite lifetime if the bound regresses.
  writeFileSync(join(bin, 'lsof'), '#!/bin/bash\n/bin/sleep 12 &\nprintf "%s\\n" "$$" "$!" > "$LSOF_PID_FILE"\nwait\n', { mode: 0o755 });
  const start = Date.now();
  expectStatus(bash(['-c', 'source "$1"; port_free 25433', 'bash', shardScript], { LSOF_PID_FILE: pidFile }), 1);
  assert.ok(Date.now() - start < 10000, 'lsof must time out before the test spawn deadline');
  const [pid, child] = readFileSync(pidFile, 'utf8').trim().split('\n').map(Number);
  assert.ok(Number.isInteger(pid) && pid > 0 && Number.isInteger(child) && child > 0);
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'timed-out lsof must be reaped');
  // launchd may need a moment to reap the killed descendant.
  const until = Date.now() + 1000;
  while (true) {
    try {
      process.kill(child, 0);
    } catch (error) {
      assert.equal(error.code, 'ESRCH');
      break;
    }
    assert.ok(Date.now() < until, 'lsof child must not remain running');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
});

test('port probe gives up if the killed lsof still appears alive', (t) => {
  const { bash, bin } = cloneFixture(t);
  writeFileSync(join(bin, 'lsof'), '#!/bin/bash\nexec /bin/sleep 12\n', { mode: 0o755 });
  const start = Date.now();
  const result = bash(['-c', `source "$1"
kill() {
  # Model a child stuck in uninterruptible I/O after SIGKILL.
  if [ "$1" = -0 ]; then return 0; fi
  builtin kill "$@"
}
wait() { echo "unexpected unbounded wait" >> "$PG_GUARD_LOG"; return 0; }
port_free 25433
`, 'bash', shardScript]);
  expectStatus(result, 1);
  assert.ok(Date.now() - start < 10000, 'post-kill wait must also be bounded');
});

test('port probe refuses an actual IPv4 loopback listener', async (t) => {
  const { bash } = fixture(t);
  const server = createServer(socket => socket.destroy());
  try {
    await bounded(new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    }), 'loopback listen');
  } catch (error) {
    if (process.env.GITHUB_ACTIONS === 'true' || (error.code !== 'EPERM' && error.code !== 'EACCES')) throw error;
    t.skip(`Sandbox denied IPv4 loopback listen: ${error.code}`);
    return;
  }
  t.after(() => { if (server.listening) server.close(); });
  const port = String(server.address().port);
  const result = bash(['-c', 'source "$1"; port_free "$2"', 'bash', shardScript, port]);
  expectStatus(result, 1);
  await bounded(new Promise(resolve => server.close(resolve)), 'loopback close');
  expectStatus(bash(['-c', 'source "$1"; port_free "$2"', 'bash', shardScript, port]), 0);
});
