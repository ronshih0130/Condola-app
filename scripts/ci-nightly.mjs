import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { ansi, failureLine, safePath } from './ci-select-compare.mjs';

export const perf = [
  'j32-full-bill-a1', 'j32-full-bill-a1-performance', 'mgt175-lists', 'b120-med2-discovery',
  'mgt170-postlease-electricity', 'b010-lock-order', 'b010-inversion', 'b028-parent-lock-measurement',
  's3-lock-bounds', 'tenant-payment-history',
].map(name => `src/server/${name}.integration.test.ts`);

export function commands(suite) {
  if (suite === 'unit' || suite === 'e2e') return [['npm', 'run', 'test:' + suite]];
  if (/^rls-[1-6]$/.test(suite)) return [
    ...(suite === 'rls-1' ? [['npm', 'run', 'test:fn-priv']] : []),
    ['node', 'scripts/ci-shard-rls.mjs', '--shard', suite.at(-1) + '/6', '--run'],
  ];
  if (suite !== 'perf-lock') throw Error('Invalid suite');
  return [
    ['node', '--import', 'tsx', '--test', '--test-concurrency=1', ...perf],
    ['npm', 'run', 'cf:build'],
    ['npm', 'run', 'test:worker'],
  ];
}

// The issue is public: it gets the file, the line and one of these kinds, never a test's name or an error's text.
export const kinds = ['assertion', 'timeout', 'stopped before the first test', 'other'];

// Reads the output of `node --test` (TAP) and of Playwright. The line is that of the failed check, else the test's own.
export function reader(found) {
  let test, placed;
  return raw => {
    const text = raw.replace(ansi, '');
    const browser = /^\s*\d+\) \[[^\]]*\] › (\S+?):(\d+):\d+ › /.exec(text);
    const footer = /^# test-file (\S+) exit=(?!0\b)/.exec(text);
    const start = (file, line, kind = 'other') => { test = { file, line: Number(line), kind }; placed = false; found.push(test); };
    if (browser) start(browser[1], browser[2]);
    else if (footer) {
      if (!found.some(f => f.file === footer[1])) start(footer[1], 0, kinds[2]);
      test = undefined;
    } else if (/^\s*(?:not )?ok \d+ - /.test(text)) test = undefined;
    else if (/^\s*location: '/.test(text)) start(failureLine(text), /:(\d+):\d+'/.exec(text)?.[1]);
    // The subtest has its own entry.
    else if (test && /^\s*failureType: 'subtestsFailed'/.test(text)) { found.splice(found.indexOf(test), 1); test = undefined; }
    // Not the lines of code that Playwright shows around the place.
    else if (test && !/^\s*>?\s*\d+ \|/.test(text)) {
      if (test.kind === 'other' && /\bexpect\(|ERR_ASSERTION|AssertionError/.test(text)) test.kind = 'assertion';
      else if (test.kind === 'other' && /testTimeoutFailure|Test timeout|TimeoutError|timed out/i.test(text)) test.kind = 'timeout';
      // A test that hides its error text names the lines in the text, the innermost last.
      const at = !placed && (/^\s*Error: .*? at line (?:\d+ > )*(\d+)/.exec(text)?.[1] ?? text.split(test.file + ':')[1]?.match(/^\d+/)?.[0]);
      if (at) { test.line = Number(at); placed = true; }
    }
  };
}

// scripts/run-e2e.ts writes this line when the test server restarted itself. Only this form goes into the public log.
export const restarted = line => /^# server-restart e2e\/[\w-]+(?:\/[\w-]+)*\.spec\.ts \d{2}:\d{2}:\d{2}$/.test(line);

const quiet = { stdio: 'ignore' };
export const ownDatabases = [
  ['bank-matching', 'condola_b009_nightly', 55432, 'B009_OWNED_DATABASE'],
  ['payment-center-events', 'condola_b010_center_nightly', 55432, 'B010_OWNED_DATABASE'],
  ['b015-archive-guard', 'condola_b015_archive_browser_0000000nightly', 55435, 'B015_OWNED_DATABASE'],
  ['b015-archive-workflow', 'condola_b015_workflow_browser_0000000nightly', 55435, 'B015_WORKFLOW_OWNED_DATABASE', { TENANT_SIGNED_PDF_ENABLED: 'true' }],
];
function prepareDatabase(env, suite) {
  // Hosted, single-use runner. Bind only loopback and keep fixture material
  // inside child environments. Match Linux's auto-analyze-only settings.
  const password = randomBytes(32).toString('hex');
  execFileSync('docker', ['run', '-d', '--rm', '--name', 'nightly-pg',
    '-p', '127.0.0.1:55432:5432', '-p', '127.0.0.1:55435:5432', '-e', 'POSTGRES_USER=condola', '-e', 'POSTGRES_PASSWORD',
    'postgres:17', '-c', 'autovacuum_vacuum_threshold=2147483647',
    '-c', 'autovacuum_vacuum_scale_factor=100', '-c', 'autovacuum_vacuum_insert_threshold=-1'],
  { ...quiet, env: { ...env, POSTGRES_PASSWORD: password } });
  const client = { ...quiet, env: { ...env, PGHOST: '127.0.0.1', PGPORT: '55432',
    PGUSER: 'condola', PGDATABASE: 'condola', PGPASSWORD: password } };
  execFileSync('bash', ['-c', 'for i in {1..60}; do pg_isready -q && exit 0; sleep 1; done; exit 1'], client);
  const migrations = readdirSync('supabase/migrations').filter(file => file.endsWith('.sql')).sort();
  for (const file of ['supabase/stub/supabase_stub.sql', ...migrations.map(m => 'supabase/migrations/' + m)]) {
    execFileSync('psql', ['-X', '-v', 'ON_ERROR_STOP=1', '-f', file], client);
  }
  env.DATABASE_URL = `postgres://condola:${password}@127.0.0.1:55432/condola`;
  execFileSync('npm', ['run', 'db:reset'], { ...quiet, env });
  if (suite !== 'e2e') return;
  // Five journeys refuse the database that all others share. Four get a copy of the seeded one under the name they ask for.
  const owned = { 'e2e/b002-retention-http.spec.ts': { CRON_SECRET: randomBytes(32).toString('hex') } };
  for (const [file, name, port, variable, more] of ownDatabases) {
    execFileSync('psql', ['-X', '-v', 'ON_ERROR_STOP=1', '-d', 'postgres', '-c', `CREATE DATABASE ${name} TEMPLATE condola`], client);
    owned[`e2e/${file}.spec.ts`] = { DATABASE_URL: `postgres://condola:${password}@127.0.0.1:${port}/${name}`, [variable]: name, ...more };
  }
  env.E2E_OWNED = JSON.stringify(owned);
}

async function run(suite) {
  const env = { ...process.env, DEMO_MODE: 'true', CONDOLA_RLS_DISPOSABLE: 'YES',
    WRANGLER_SEND_METRICS: 'false', NEXT_TELEMETRY_DISABLED: '1', FORCE_COLOR: '0' };
  for (const name of ['ID_DOC_ENCRYPTION_KEY', 'ID_DOC_HMAC_KEY', 'ID_DOC_SIGNING_SECRET']) {
    env[name] = randomBytes(32).toString('hex');
  }
  const failures = new Set(), found = [];
  const save = () => writeFileSync(`nightly-${suite}.json`, JSON.stringify([...failures, ...found]));
  save();
  if (suite !== 'unit') prepareDatabase(env, suite);
  for (const [cmd, ...args] of commands(suite)) {
    const child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const read = reader(found);
    for (const input of [child.stdout, child.stderr]) {
      createInterface({ input }).on('line', line => {
        const file = failureLine(line);
        read(line);
        if (restarted(line)) console.log(line);
        if (file) {
          failures.add(file);
          save();
        }
      });
    }
    const status = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    save();
    if (status !== 0) {
      process.exitCode = 1;
      if (args.includes('test:worker')) failures.add('src/server/id-worker.integration.test.ts');
      if (args.includes('test:fn-priv')) failures.add('scripts/check-function-privileges.sh');
      save();
      // A failed build has no runnable worker.
      if (args.includes('cf:build')) break;
    }
  }
  console.log('Failures', failures.size);
}

export function issue(jobs, files, date, issues) {
  const title = 'nightly red ' + date;
  const existing = issues.find(i => !i.pull_request && i.state === 'open' && i.title === title);
  const failed = jobs.filter(job => /^nightly \((unit|rls-[1-6]|perf-lock|e2e)\)$/.test(job.name)
    && ['failure', 'timed_out', 'cancelled'].includes(job.conclusion)).map(job => job.name);
  const paths = [...new Set(files.filter(safePath))].sort();
  const body = [...failed.map(job => '- ' + job), '', 'Failing files (' + paths.length + ')',
    ...paths.map(file => ['- `' + file + '`', files.filter(f => f?.file === file && kinds.includes(f.kind)).slice(0, 5)
      .map(f => (Number(f.line) ? 'line ' + Number(f.line) + ', ' : '') + f.kind).join('; ')].filter(Boolean).join(': '))].join('\n');
  return existing ? { path: 'issues/' + existing.number + '/comments', data: { body } }
    : { path: 'issues', data: { title, body } };
}

function notify() {
  const api = (path, args, input) => execFileSync('gh', ['api', 'repos/' + process.env.GITHUB_REPOSITORY + '/' + path, ...args],
    { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: 16 * 1024 * 1024 });
  const jobs = JSON.parse(api('actions/runs/' + process.env.GITHUB_RUN_ID + '/jobs?per_page=100', [])).jobs;
  const issues = JSON.parse(api('issues?state=open&per_page=100', ['--paginate', '--slurp'])).flat();
  const files = readdirSync('.nightly').filter(f => /^nightly-[\w-]+\.json$/.test(f))
    .flatMap(f => JSON.parse(readFileSync('.nightly/' + f)));
  const request = issue(jobs, files, new Date().toISOString().slice(0, 10), issues);
  api(request.path, ['--method', 'POST', '--input', '-'], JSON.stringify(request.data));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv[2] === 'notify') notify();
    else await run(process.argv[2]);
  } catch {
    process.exitCode = 1;
  }
}
