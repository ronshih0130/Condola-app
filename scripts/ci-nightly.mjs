import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { failureLine, safePath } from './ci-select-compare.mjs';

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

const quiet = { stdio: 'ignore' };
function prepareDatabase(env) {
  // Hosted, single-use runner. Bind only loopback and keep fixture material
  // inside child environments. Match Linux's auto-analyze-only settings.
  const password = randomBytes(32).toString('hex');
  execFileSync('docker', ['run', '-d', '--rm', '--name', 'nightly-pg',
    '-p', '127.0.0.1:55432:5432', '-e', 'POSTGRES_USER=condola', '-e', 'POSTGRES_PASSWORD',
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
}

async function run(suite) {
  const env = { ...process.env, DEMO_MODE: 'true', CONDOLA_RLS_DISPOSABLE: 'YES',
    WRANGLER_SEND_METRICS: 'false', NEXT_TELEMETRY_DISABLED: '1', FORCE_COLOR: '0' };
  for (const name of ['ID_DOC_ENCRYPTION_KEY', 'ID_DOC_HMAC_KEY', 'ID_DOC_SIGNING_SECRET']) {
    env[name] = randomBytes(32).toString('hex');
  }
  const failures = new Set();
  const save = () => writeFileSync(`nightly-${suite}.json`, JSON.stringify([...failures]));
  save();
  if (suite !== 'unit') prepareDatabase(env);
  for (const [cmd, ...args] of commands(suite)) {
    const child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const input of [child.stdout, child.stderr]) {
      createInterface({ input }).on('line', line => {
        const file = failureLine(line);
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
    ...paths.map(file => '- `' + file + '`')].join('\n');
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
