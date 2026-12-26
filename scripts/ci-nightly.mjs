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

// What a red test may say in the public issue: one line, no address, no long code (keys, passwords, ids), no Markdown.
export function plain(text) {
  return String(text).replace(ansi, '').replace(/\b[a-z][a-z+]*:\/\/\S+/gi, '(address)').replace(/\S+@\S+/g, '(address)')
    .replace(/(?=[\w+/=-]*\d)[\w+/=-]{20,}/g, '(code)').replace(/[`\p{C}]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
}

// Reads the output of `node --test` (TAP) and of Playwright: for each red test its file, line, name and the first line of its error.
export function reader(found) {
  let test, block, loose;
  const error = text => {
    const { file, line, name } = test;
    // "1 subtest failed" says nothing that the subtest's own entry doesn't.
    if (safePath(file) && !/^'?\d+ subtests? failed/.test(text)) found.push({ file, line, name: plain(name), error: plain(text) });
    test = undefined;
  };
  return raw => {
    const text = raw.replace(ansi, '');
    if (block && test) { block = false; error(text); return; }
    const tap = /^\s*not ok \d+ - (.*)$/.exec(text);
    const browser = /^\s*\d+\) \[[^\]]*\] › (\S+?):(\d+):\d+ › (.*?)[\s─]*$/.exec(text);
    const footer = /^# test-file (\S+) exit=(?!0\b)/.exec(text);
    if (tap) test = { name: tap[1] };
    else if (browser) test = { file: browser[1], line: Number(browser[2]), name: browser[3] };
    else if (footer) {
      // Stopped before its first test: a server that didn't start, a setting that is missing.
      if (loose && !found.some(f => f.file === footer[1])) { test = { file: footer[1], line: 0, name: 'before the first test' }; error(loose); }
      test = loose = undefined;
    } else if (test && !test.file) {
      const place = /^\s*location: '.*?:(\d+):\d+'/.exec(text);
      if (place) Object.assign(test, { file: failureLine(text), line: Number(place[1]) });
    } else {
      const said = /^\s*(?:error: (.*)|((?:\w*Error|Test timeout|Timed out)\b.*))$/.exec(text);
      if (!said) return;
      if (!test) loose ??= said[1] ?? said[2];
      else if (/^[|>]-?$/.test(said[1] ?? '')) block = true;
      else error(said[1] ?? said[2]);
    }
  };
}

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
        const file = failureLine(line), before = found.length;
        read(line);
        if (file || found.length > before) {
          if (file) failures.add(file);
          save();
        }
      });
    }
    const status = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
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
    ...paths.flatMap(file => ['- `' + file + '`', ...files.filter(f => f?.file === file).slice(0, 3)
      .map(f => '  - `' + plain(`${Number(f.line) || 0} ${f.name}`) + '`: `' + plain(f.error) + '`')])].join('\n').slice(0, 60000);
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
