// Dec 13 Linux lane decision. All GitHub reads and status writes are in memory.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse, parseDocument } from 'yaml';
import { decide, MATRIX, reconcile } from './merge-gate.mjs';
import { listSuite } from './run-test-lists.mjs';

const mac = '.github/workflows/ci-shadow.yml';
const linux = '.github/workflows/ci-shadow-linux.yml';
const other = '.github/workflows/other.yml';
const names = ['shadow (self-hosted macOS)', ...[1, 2, 3, 4, 5, 6].map(i => `check (shard ${i}/6)`)];
const repo = 'example/project';
const sha = 'a'.repeat(40);
const merge = 'b'.repeat(40);
const url = id => `https://github.com/${repo}/actions/runs/${id}`;
const job = (index, conclusion, run = index ? 20 : 10, attempt = 1) => ({
  path: index ? linux : mac, name: names[index], conclusion,
  run_id: run, run_attempt: attempt, html_url: url(run),
});
const green = names.map((_, i) => job(i, 'success'));
const [macGreen, ...six] = green;
const [one, two, ...rest] = six;
const ciChanged = 'CI/gate files changed in PR, approval required';

test('every combination of absent, running, successful, failed and interrupted jobs', () => {
  const cases = [undefined, null, 'success', 'failure', 'cancelled', 'skipped', 'timed_out'];
  for (const m of cases) for (const a of cases) for (const b of cases) {
    const conclusions = [m, a, b];
    const jobs = [...conclusions.flatMap((c, i) => c === undefined ? [] : [job(i, c)]), ...rest];
    const result = decide(jobs);
    const failed = conclusions.findIndex(c => ['failure', 'cancelled', 'timed_out'].includes(c));
    const expected = failed >= 0 ? 'failure'
      : m === 'success' || (a === 'success' && b === 'success') ? 'success' : 'pending';
    assert.equal(result.state, expected, String(conclusions));
    assert.ok(result.description.length > 0 && result.description.length <= 140);
    if (expected === 'pending') {
      assert.match(result.description, m === null ? /Mac running/ : /Mac absent/);
      assert.match(result.description, a === null || b === null ? /Linux running/ : /Linux absent/);
    } else {
      const deciding = failed >= 0 ? jobs.find(j => j.name === names[failed])
        : jobs.find(j => j.conclusion === expected);
      assert.equal(result.target_url, deciding.html_url);
    }
  }
});

test('Linux is green only when all six machines of one run succeeded', () => {
  assert.equal(decide(six).state, 'success');
  assert.equal(decide([]).state, 'pending');
  const old = ['check (shard 1/2)', 'check (shard 2/2)'].map(name => ({ ...one, name }));
  assert.equal(decide(old).state, 'pending', 'the former summary jobs prove nothing');
  for (const current of six) {
    const others = six.filter(j => j !== current);
    assert.equal(decide([...others, ...old]).state, 'pending', 'missing ' + current.name);
    assert.equal(decide([...others, { ...current, run_id: 19 }]).state, 'pending', 'only in an older run');
    for (const conclusion of ['failure', 'cancelled', 'timed_out']) {
      for (const lane of [[], [macGreen]]) assert.equal(decide([...lane, ...others, { ...current, conclusion }]).state, 'failure');
    }
    for (const conclusion of [null, 'skipped', 'neutral', 'stale', 'action_required', 'startup_failure']) {
      assert.equal(decide([...others, { ...current, conclusion }]).state, 'pending', String(conclusion));
    }
  }
});

test('failure takes precedence and links to the failing run, including a single failed shard', () => {
  assert.equal(decide([...six, job(0, 'failure')]).target_url, url(10));
  assert.equal(decide([macGreen, one, job(2, 'failure')]).target_url, url(20));
  assert.equal(decide([one, job(2, null)]).target_url, url(20));
});

test('latest attempt per job wins regardless of response order, including partial reruns', () => {
  assert.equal(decide([macGreen, job(0, 'failure', 10, 2)]).state, 'failure');
  assert.equal(decide([job(0, 'success', 10, 3), job(0, 'failure', 10, 2)]).state, 'success');
  assert.equal(decide([job(0, 'cancelled', 10, 2), macGreen]).state, 'failure');
  assert.equal(decide([one, job(2, 'failure'), job(1, 'success', 20, 2), ...rest]).state, 'failure');
  assert.equal(decide([one, job(2, 'failure'), job(2, 'success', 20, 2), ...rest]).state, 'success');
  assert.equal(decide([...six, job(1, null, 20, 2)]).state, 'pending');
  assert.equal(decide([...six, job(1, 'success', 20, 2), job(2, 'success', 20, 2)]).state, 'success');
});

test('a new run starts at attempt one and cannot borrow a green shard from a different run', () => {
  assert.equal(decide([macGreen, job(0, 'failure', 9, 4)]).state, 'success');
  assert.equal(decide([...six, job(2, 'success', 21)]).state, 'pending');
  assert.equal(decide([job(1, 'success', 20, 2), job(2, 'success', 21, 2), ...rest]).state, 'pending');
  assert.equal(decide(six.map(j => ({ ...j, run_id: undefined }))).state, 'pending');
  assert.equal(decide([job(1, 'failure', 21), ...six]).state, 'failure');
  assert.equal(decide([macGreen, job(0, 'cancelled', 11)]).state, 'failure');
  assert.equal(decide([...six, job(1, 'cancelled', 21), job(2, 'cancelled', 21)]).state, 'failure');
});

test('only exact (path, job name) pairs count, and workflow edits veto even two green lanes', () => {
  assert.equal(decide([{ ...macGreen, path: other }, { ...macGreen, path: linux },
    { ...one, path: mac }, two, ...rest, { ...macGreen, name: names[0] + ' extra' }]).state, 'pending');
  assert.equal(decide([...green, { ...job(0, 'failure', 30), path: other }]).state, 'success');
  const veto = decide(green, { workflowChanged: true });
  assert.equal(veto.state, 'failure');
  assert.equal(veto.description, ciChanged);
});

const pr = {
  number: 42, state: 'open', head: { sha, repo: { full_name: repo } },
  base: { ref: 'main', sha: 'c'.repeat(40) }, merge_commit_sha: merge,
};
const run = (id, path, extra = {}) => ({
  id, path, head_sha: sha, head_repository: { full_name: repo }, event: 'pull_request',
  run_attempt: 1, status: 'completed', conclusion: 'success', html_url: url(id),
  pull_requests: [{ number: pr.number, head: { sha }, base: pr.base }], ...extra,
});
const macRun = run(10, mac);
const linuxRun = run(20, linux);

// The jobs endpoint returns a job URL, not the desired link to the parent run.
const row = (j, extra = {}) => ({
  run_id: j.run_id, run_attempt: j.run_attempt, name: j.name, head_sha: sha,
  conclusion: j.conclusion, html_url: url(j.run_id) + '/job/123', ...extra,
});

function fixture({
  event = { workflow_run: macRun }, runs = [macRun], jobs = { 10: [row(macGreen)] },
  files = [], fresh = { ...pr, changed_files: files.length },
} = {}) {
  const calls = [];
  const posts = [];
  const waits = [];
  async function request(path, body) {
    calls.push(path);
    if (body) {
      assert.equal(path, '/statuses/' + sha);
      assert.equal(body.context, 'condola/merge-gate');
      assert.ok(body.description.length <= 140);
      posts.push(body);
      return;
    }
    const { pathname, searchParams } = new URL(path, 'https://api.github.com');
    if (pathname === '/pulls/42') return fresh;
    assert.equal(searchParams.get('per_page'), '100');
    const start = (Number(searchParams.get('page')) - 1) * 100;
    const page = items => items.slice(start, start + 100);
    if (pathname === '/pulls/42/files') return page(files);
    if (pathname === '/actions/runs') {
      assert.equal(searchParams.get('head_sha'), sha);
      return { total_count: runs.length, workflow_runs: page(runs) };
    }
    const match = pathname.match(/^\/actions\/runs\/(\d+)\/jobs$/);
    assert.ok(match, path);
    assert.equal(searchParams.get('filter'), 'all');
    const items = jobs[match[1]];
    assert.ok(items, 'unexpected job lookup ' + path);
    return { total_count: items.length, jobs: page(items) };
  }
  return {
    calls, posts, waits, request,
    go: () => reconcile({
      eventName: 'workflow_run', event, repo, runId: '99', request, wait: async ms => { waits.push(ms); },
    }),
  };
}

test('only completed-run events can use the writer', async () => {
  for (const eventName of ['pull_request', 'pull_request_target', 'push']) await assert.rejects(reconcile({
    eventName, event: { pull_request: pr, workflow_run: macRun }, repo, runId: '99',
    request: () => assert.fail('unexpected API call'),
  }), /Unexpected event/);
});

// GET /actions/runs/{run_id}/jobs?filter=all returns individual job records.
// A carried success has its original attempt, job ID and URL.
const shardRow = (shard, attempt, conclusion) => {
  const id = 51000000000 + attempt * 10 + shard;
  return row(job(shard, conclusion, linuxRun.id, attempt), {
    id, status: 'completed', html_url: url(linuxRun.id) + '/job/' + id,
  });
};

for (const [scenario, rows, expected] of [
  ['full rerun', [
    shardRow(1, 2, 'success'), shardRow(2, 2, 'success'),
    shardRow(1, 1, 'failure'), shardRow(2, 1, 'failure'), ...[3, 4, 5, 6].map(i => shardRow(i, 2, 'success')),
  ], 'success'],
  ['partial rerun', [
    shardRow(2, 2, 'success'), shardRow(1, 1, 'success'), shardRow(2, 1, 'failure'),
    ...[3, 4, 5, 6].map(i => shardRow(i, 1, 'success')),
  ], 'success'],
  ['partial rerun still failing despite green Mac', [
    shardRow(1, 1, 'failure'), shardRow(2, 1, 'success'), shardRow(1, 2, 'failure'),
  ], 'failure'],
]) {
  test('Linux job history, ' + scenario, async () => {
    const latest = { ...linuxRun, run_attempt: 2, conclusion: expected };
    const f = fixture({
      event: { action: 'completed', workflow_run: latest },
      runs: expected === 'failure' ? [latest, { ...macRun, conclusion: 'success' }] : [latest],
      jobs: { 20: rows, 10: [row(macGreen)] },
    });
    await f.go();
    assert.equal(f.posts.length, 1);
    assert.equal(f.posts[0].state, expected);
    assert.equal(f.posts[0].target_url, url(20));
  });
}

test('different Linux run IDs cannot supply a missing shard', async () => {
  const newer = run(21, linux, { conclusion: 'success' });
  const f = fixture({
    event: { workflow_run: newer }, runs: [newer, linuxRun],
    jobs: { 20: six.map(j => row(j)), 21: [row(job(2, 'success', 21))] },
  });
  await f.go();
  assert.equal(f.posts[0].state, 'pending');
});

test('event PR, missing Mac and partially running Linux', async () => {
  const active = { ...linuxRun, status: 'in_progress', conclusion: null };
  const f = fixture({
    event: { action: 'in_progress', workflow_run: active }, runs: [active],
    jobs: { 20: [row(one), row(job(2, null))] },
  });
  await f.go();
  assert.equal(f.posts[0].state, 'pending');
  assert.equal(f.posts[0].description, 'Mac absent, Linux running');
  assert.ok(!f.calls.some(path => path.startsWith('/pulls?')));
  assert.equal(f.posts[0].target_url, url(20));
});

test('number-only event PRs resolve by number and a skipped Linux matrix permits Mac success', async () => {
  const run = { ...linuxRun, pull_requests: [{ number: pr.number }] };
  const f = fixture({ event: { workflow_run: run }, runs: [macRun, run],
    jobs: { 10: [row(macGreen)], 20: [] } });
  await f.go();
  assert.equal(f.calls[0], '/pulls/42');
  assert.equal(f.posts[0].state, 'success');
  assert.equal(f.posts[0].target_url, url(10));
});

test('a jobless latest attempt cannot reuse an old green while queued or after cancellation', async () => {
  for (const [status, conclusion, label] of [
    ['queued', null, 'running'], ['completed', 'cancelled', 'absent'],
  ]) {
    const latest = { ...macRun, run_attempt: 2, status, conclusion };
    const f = fixture({ event: { workflow_run: latest }, runs: [latest], jobs: { 10: [row(macGreen)] } });
    await f.go();
    assert.equal(f.posts[0].state, 'pending');
    assert.equal(f.posts[0].description, 'Mac ' + label + ', Linux absent');
    assert.equal(f.posts[0].target_url, url(10));
  }
});

test('the webhook workflow path can identify a run when only the REST run has path', async () => {
  const f = fixture({ event: { workflow: { path: mac }, workflow_run: { ...macRun, path: undefined } } });
  await f.go();
  assert.equal(f.posts[0].state, 'success');
});

test('a completed failure cannot be masked by stale job or run pages and a green other lane', async () => {
  const failed = { ...macRun, run_attempt: 2, conclusion: 'failure' };
  for (const stale of [failed, { ...failed, status: 'in_progress', conclusion: null }]) {
    const f = fixture({
      event: { workflow_run: failed }, runs: [stale, linuxRun],
      jobs: { 10: [row(macGreen)], 20: six.map(j => row(j)) },
    });
    await assert.rejects(f.go, /Incomplete|missing/);
    assert.equal(f.posts[0].state, 'failure');
  }
});

test('all pages count, including a late failure and a rerun newer than the triggering event', async () => {
  const unrelated = Array.from({ length: 100 }, (_, i) => run(100 + i, other));
  const ignored = Array.from({ length: 99 }, () => row(macGreen, { name: 'other' }));
  const f = fixture({
    runs: [...unrelated, run(10, mac, { run_attempt: 2 }), linuxRun],
    jobs: { 10: [row(macGreen), ...ignored, row(job(0, 'failure', 10, 2))], 20: six.map(j => row(j)) },
  });
  await f.go();
  assert.equal(f.posts.length, 1);
  assert.equal(f.posts[0].state, 'failure');
  assert.equal(f.posts[0].target_url, url(10));
});

test('workflow diff veto covers both paths, late pages, deletions and renames in either direction', async () => {
  for (const file of [
    { filename: mac, status: 'added' }, { filename: mac, status: 'modified' }, { filename: linux, status: 'removed' },
    { filename: 'docs/old.yml', previous_filename: mac, status: 'renamed' },
    { filename: linux, previous_filename: 'docs/new.yml', status: 'renamed' },
  ]) {
    const f = fixture({ files: [...Array(100).fill({ filename: 'src/ordinary.ts' }), file] });
    await f.go();
    assert.equal(f.posts[0].state, 'failure');
    assert.equal(f.posts[0].description, ciChanged);
    assert.equal(f.posts[0].target_url, url(99));
    assert.ok(f.calls.every(p => !p.startsWith('/actions/')));
  }
});

test('CI and gate changes veto a green result, including either side of a rename', async () => {
  const ordinary = 'src/ordinary.ts';
  for (const filename of [
    '.github/workflows/merge-gate.yml', other, '.github/workflows/subdir/file',
    '.github/actions/check/action.yml', '.github/actions/check/lib/index.js',
    'scripts/merge-gate.mjs', 'scripts/merge-gate.test.mjs', 'scripts/merge-gate-helper',
    'ci/core-manifest.json', 'ci/subdir/test.json', 'scripts/check-pr-rules.mjs', 'scripts/run-test-lists.mjs',
    'scripts/ci-select-tests.mjs', 'scripts/ci-select-compare.mjs', 'scripts/ci-nightly.mjs',
    'scripts/ci-pr-context.mjs', 'scripts/ci-check.test.mjs', 'scripts/ci-check.js',
    'scripts/ci-check.sh', 'scripts/ci-check', 'scripts/check-function-privileges.sh', 'scripts/run-e2e.ts',
  ]) {
    for (const file of [
      { status: 'added', filename }, { status: 'modified', filename }, { status: 'removed', filename },
      { status: 'renamed', filename, previous_filename: ordinary },
      { status: 'renamed', filename: ordinary, previous_filename: filename },
    ]) {
      const files = [...Array(100).fill({ filename: ordinary }), file];
      const f = fixture({ files });
      await f.go();
      assert.deepEqual(f.posts, [{
        state: 'failure', context: 'condola/merge-gate', description: ciChanged, target_url: url(99),
      }], JSON.stringify(file));
      assert.ok(f.calls.every(p => !p.startsWith('/actions/')));
    }
  }
});

test('every script path referenced by either lane workflow vetoes a green result', async () => {
  for (const path of [mac, linux]) {
    // Preserve YAML comments too. Mac names scripts/run-e2e.ts beside its npm command.
    const workflow = parseDocument(readFileSync(new URL('../' + path, import.meta.url), 'utf8'));
    const scripts = new Set(workflow.toString({ lineWidth: 0 }).match(/\bscripts\/[\w./-]+/g));
    assert.ok(scripts.size, 'No script references found in ' + path);
    for (const filename of scripts) {
      const f = fixture({ files: [{ filename }] });
      await f.go();
      assert.equal(f.posts[0].state, 'failure', path + ' references ' + filename);
      assert.equal(f.posts[0].description, ciChanged, filename);
    }
  }
});

test('wrong SHA, fork and unknown workflow results cannot affect a valid Linux run', async () => {
  const f = fixture({
    event: { workflow_run: linuxRun },
    files: ['.github/workflows.md', '.github/actions-old/index.js', 'scripts/run-e2e.ts.bak',
      'scripts/check-function-privileges.sh.bak', 'ci.md', 'scripts/run-test-lists.mjs.bak',
      'scripts/sub/merge-gate.mjs', 'docs/scripts/ci-test.mjs'].map(filename => ({ filename })),
    runs: [run(11, mac, { head_sha: merge }), run(12, mac, { head_repository: { full_name: 'fork/project' } }),
      run(13, other, { name: 'CI shadow (self-hosted)' }), linuxRun],
    jobs: { 20: [...six.map(j => row(j)), row(job(0, 'failure', 20))] },
  });
  await f.go();
  assert.equal(f.posts[0].state, 'success');
  assert.equal(f.posts[0].target_url, url(20));
});

test('fork events and unknown workflow paths are ignored before any API access', async () => {
  for (const event of [
    { workflow_run: { ...macRun, head_repository: { full_name: 'fork/project' } } },
    { workflow_run: { ...macRun, path: other } },
  ]) {
    const f = fixture({ event });
    await f.go();
    assert.deepEqual(f.calls, []);
  }
});

test('reject malformed SHAs before any API access', async () => {
  for (const bad of ['short', 'z'.repeat(40), sha + '/extra']) {
    const f = fixture({ event: { workflow_run: { ...macRun, head_sha: bad } } });
    await assert.rejects(f.go, /Invalid head SHA/);
    assert.deepEqual(f.calls, []);
  }
});

test('closed, advanced or unrelated PRs get no status on either SHA', async () => {
  const moved = { ...pr, head: { ...pr.head, sha: merge } };
  for (const pull_requests of [[], [moved], [{ ...pr, base: { ref: 'other' } }]]) {
    const f = fixture({ event: { workflow_run: { ...macRun, pull_requests } } });
    await f.go();
    assert.deepEqual(f.calls, []);
  }
  for (const input of [{ fresh: moved }, { fresh: { ...pr, state: 'closed' } }]) {
    const f = fixture(input);
    await f.go();
    assert.deepEqual(f.posts, []);
  }
});

test('incomplete PR diff, missing triggering run or inconsistent job data fails closed', async () => {
  for (const input of [
    { fresh: { ...pr, changed_files: 3001 } },
    { files: [{ status: 'renamed', filename: 'src/ordinary.ts' }] },
    { files: [{ status: 'removed' }] },
    { runs: [linuxRun], jobs: { 20: six.map(j => row(j)) } },
    { jobs: { 10: [row(macGreen, { run_id: 99 })] } },
    { jobs: { 10: [row(macGreen, { head_sha: merge })] } },
  ]) {
    const f = fixture(input);
    await assert.rejects(f.go, /truncated|missing|Inconsistent/);
    assert.equal(f.posts.length, 1);
    assert.equal(f.posts[0].state, 'failure');
    assert.equal(f.posts[0].target_url, url(99));
  }
});

test('CLI exits red on an API error with one safe line for the PR head and no status write', () => {
  // Supply the event and API in memory before the CLI imports its dependencies.
  const setup = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const read = fs.readFileSync;
    fs.readFileSync = (path, ...args) => path === 'event.json' ? process.env.EVENT : read(path, ...args);
    syncBuiltinESMExports();
    globalThis.fetch = async (url, options) => {
      console.log(options.method);
      throw Object.assign(new Error(url + '\\n' + options.headers.Authorization), { status: 429 });
    };
  `;
  const script = fileURLToPath(new URL('./merge-gate.mjs', import.meta.url));
  const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(setup), script], {
    encoding: 'utf8',
    env: {
      GITHUB_EVENT_NAME: 'workflow_run', GITHUB_EVENT_PATH: 'event.json',
      EVENT: JSON.stringify({ workflow_run: { ...macRun, head_repository: { full_name: repo } } }), GITHUB_REPOSITORY: repo, GITHUB_TOKEN: 'unused',
    },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, 'GET\n');
  assert.equal(result.stderr, `ApiError: Merge gate API read failed for ${sha} HTTP 429\n`);
});

test('API errors and rate limits leave the gate untouched and fail the run', async () => {
  for (const status of [403, 429, 503, undefined]) {
    const writes = [];
    let reads = 0;
    const request = async (path, body) => {
      if (body) return writes.push(body);
      reads++;
      throw Object.assign(new Error('read unavailable'), { status });
    };
    await assert.rejects(reconcile({
      eventName: 'workflow_run', event: { workflow_run: macRun }, repo, runId: '99', request, wait: async () => {},
    }), { name: 'ApiError' });
    // A server error or a dropped connection is read again; a refusal is not.
    assert.equal(reads, status < 500 ? 1 : 4);
    assert.deepEqual(writes, []);
  }
});

test('a failed status write never triggers a replacement failure', async () => {
  const f = fixture();
  const writes = [];
  await assert.rejects(reconcile({ eventName: 'workflow_run', event: { workflow_run: macRun }, repo, runId: '99',
    request(path, body) {
      if (!body) return f.request(path);
      writes.push(body.state);
      throw new Error('write unavailable');
    },
  }), { name: 'ApiError' });
  assert.deepEqual(writes, ['success']);
});

test('gate follows the real lane names and checks out only the main script', () => {
  const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  const gate = read('.github/workflows/merge-gate.yml');
  for (const path of [mac, linux]) {
    const name = read(path).match(/^name: (.+)$/m)[1];
    assert.ok(gate.includes('"' + name + '"'));
    assert.ok(gate.includes(path));
  }
  assert.ok(read(mac).includes('name: ' + names[0]));
  assert.match(gate, /runs-on: ubuntu-latest/);
  assert.match(gate, /ref: refs\/heads\/main/);
  assert.match(gate, /persist-credentials: false/);
  assert.match(gate, /sparse-checkout: scripts\/merge-gate.mjs/);
  assert.doesNotMatch(gate, /condola\/merge-check/);
});

test('six hosted Linux shards match the gate inventory and cover every real RLS segment in order', () => {
  const { check } = parse(readFileSync(new URL('../' + linux, import.meta.url), 'utf8')).jobs;
  const matrix = check.strategy.matrix.shard;
  assert.deepEqual(matrix, [1, 2, 3, 4, 5, 6]);
  const shard = '${{ matrix.shard }}';
  const fraction = `${shard}/${matrix.length}`;
  assert.equal(check.name, `check (shard ${fraction})`);
  const step = check.steps.find(s => s.run?.includes('scripts/ci-shard-rls.mjs'));
  assert.equal(step.name, `Run test:rls (shard ${fraction})`);
  const other = /^exec node scripts\/ci-shard-rls\.mjs --shard "(.+)" --other-seconds ([\d,]+) --run$/m.exec(step.run);
  assert.equal(other?.[1], fraction);
  assert.deepEqual(MATRIX, matrix.map(i => check.name.replace(shard, String(i))));
  assert.deepEqual(MATRIX, names.slice(1));

  const expected = listSuite('rls').map(({ prefix, files }, i) => `${i + 1}: ${[...prefix, ...files].join(' ')}`);
  const actual = matrix.flatMap(i => {
    const slice = `${i}/${matrix.length}`;
    const { status, stdout, stderr } = spawnSync(process.execPath,
      [fileURLToPath(new URL('ci-shard-rls.mjs', import.meta.url)), '--shard', slice, '--other-seconds', other[2], '--list'],
      { encoding: 'utf8' });
    assert.equal(status, 0, stderr);
    const segments = stdout.trimEnd().split('\n');
    assert.ok(segments.pop().startsWith(`shard ${slice}: `));
    // One unbroken stretch per machine: many files share a database and depend on the order.
    const first = segments.length && parseInt(segments[0]);
    assert.deepEqual(segments.map(s => parseInt(s)), segments.map((_, j) => first + j));
    // Only machine 1, which runs the unit tests, may have no database tests.
    assert.ok(segments.length > 0 || i === 1, `empty shard ${slice}`);
    return segments;
  });
  assert.deepEqual(actual.sort((a, b) => parseInt(a) - parseInt(b)), expected);
});

test('the hosted Linux machines together run every check of the local PR gate, each on one machine', () => {
  const { steps } = parse(readFileSync(new URL('../' + linux, import.meta.url), 'utf8')).jobs.check;
  const gate = readFileSync(new URL('gate-pr.sh', import.meta.url), 'utf8');
  const local = [...gate.matchAll(/^step (\S+) (.*)$/gm)].map(([, name, command]) => [name, command]);
  assert.deepEqual(local, [['typecheck', 'npm run -s typecheck'], ['lint', 'npm run -s lint'],
    ['check-pr-rules', '"${rules[@]}"'], ['test:unit', 'npm run -s test:unit']]);
  assert.match(gate, /^rules=\(node scripts\/check-pr-rules\.mjs --base "\$base" --head HEAD --no-r3\)$/m);
  const where = command => steps.filter(s => s.run?.split('\n').some(line => line.trim().startsWith(command)))
    .map(s => [s.if, s['continue-on-error']]);
  for (const [command, machine] of [['npm run -s typecheck', 2], ['npm run -s lint', 2],
    ['node scripts/check-pr-rules.mjs --base "$(cat "$ctx/base")" --head HEAD --no-r3 --pr-body-file "$ctx/body.md" --pr-title "$(cat "$ctx/title")"', 2],
    ['npm run -s test:unit', 1], ['npm run copy:check', 1], ['bash scripts/check-function-privileges.sh', 2],
    ['PR_TITLE="$(cat "$ctx/title")" PR_BODY_FILE="$ctx/body.md" npm run gate:proofs', 2],
    ['npm run cf:build', 2], ['npm run test:worker', 2]]) {
    assert.deepEqual(where(command), [[`matrix.shard == ${machine}`, undefined]], command);
  }
});

// Browser tests skip themselves without a browser, so a machine without one must have none to run.
test('machines without a browser have no test that uses one', () => {
  const { steps } = parse(readFileSync(new URL('../' + linux, import.meta.url), 'utf8')).jobs.check;
  assert.equal(steps.find(s => s.run?.includes('playwright install')).if, "runner.environment == 'github-hosted' && matrix.shard <= 2");
  const root = new URL('../', import.meta.url), browser = /playwright|chromium|mounted-browser|browser-fixture/i;
  const files = new Set(listSuite('rls').flatMap(({ files }) => files));
  assert.ok(files.size > 300);
  assert.deepEqual([...files].filter(file => browser.test(readFileSync(new URL(file, root), 'utf8'))), []);
  assert.match(readFileSync(new URL('src/server/brand-v3-kit.test.tsx', root), 'utf8'), browser);
});

test('status writers run only trusted workflow definitions and never execute PR content', () => {
  const gate = parse(readFileSync(new URL('../.github/workflows/merge-gate.yml', import.meta.url), 'utf8'));
  // GitHub blocks pull_request_target in public repositories, and pull_request would run the PR's definition.
  assert.deepEqual(Object.keys(gate.on), ['workflow_run']);
  assert.deepEqual(gate.on.workflow_run.types, ['completed']);
  assert.equal(gate.jobs.reconcile.concurrency.group, 'condola-merge-gate-${{ github.event.workflow_run.head_sha }}');
  assert.equal(gate.jobs.reconcile.concurrency['cancel-in-progress'], false);
  assert.equal(gate.jobs.reconcile['timeout-minutes'], 5);
  assert.deepEqual(gate.on.workflow_run.workflows, [mac, linux].map(path =>
    parse(readFileSync(new URL('../' + path, import.meta.url), 'utf8')).name));
  const writers = [];
  for (const [id, job] of Object.entries(gate.jobs)) {
    const permissions = job.permissions ?? gate.permissions;
    if (permissions === 'write-all' || permissions.statuses === 'write') {
      writers.push(id);
      assert.deepEqual(permissions, {
        statuses: 'write', actions: 'read', contents: 'read', 'pull-requests': 'read',
      });
      assert.equal(job['runs-on'], 'ubuntu-latest');
      assert.match(job.if, /workflow_run\.event != 'push' &&/);
      assert.match(job.if, /workflow_run\.head_repository\.full_name == github\.repository &&/);
    }
    assert.ok(!job.uses, 'no reusable workflows');
    for (const step of job.steps) {
      if (step.uses) {
        assert.match(step.uses, /^actions\/checkout@[0-9a-f]{40}$/);
        assert.deepEqual(step.with, {
          ref: 'refs/heads/main', 'persist-credentials': false,
          'sparse-checkout': 'scripts/merge-gate.mjs', 'sparse-checkout-cone-mode': false,
        });
      }
      if (step.run) assert.ok(!step.run.includes('${{'), 'pass event data only through env');
    }
  }
  assert.deepEqual(writers, ['reconcile']);
  const { steps } = gate.jobs.reconcile;
  assert.equal(steps.filter(step => step.uses).length, 1);
  assert.equal(steps.at(-1).run, 'node scripts/merge-gate.mjs');
  assert.ok(!steps.at(-1)['continue-on-error'] && !gate.jobs.reconcile['continue-on-error']);
});

test('a red Linux shard beats green Mac while siblings run', async () => {
  for (const conclusion of ['failure', 'cancelled', 'timed_out']) {
    const partial = six.map((j, i) => ({ ...j, conclusion: i === 3 ? conclusion : null }));
    const f = fixture({ runs: [macRun, { ...linuxRun, status: 'in_progress' }],
      jobs: { 10: [row(macGreen)], 20: partial.map(j => row(j)) } });
    await f.go();
    assert.equal(f.posts[0].state, 'failure', 'completed red shard must fail immediately');
    assert.equal(f.posts[0].target_url, url(20));
  }
});

test('either complete lane passes unless a required job has finished red', () => {
  assert.equal(decide(green).state, 'success');
  assert.equal(decide([macGreen, ...six.map(j => ({ ...j, conclusion: 'skipped' }))]).state, 'success');
  assert.equal(decide([macGreen, { ...one, conclusion: null }]).state, 'success');
  assert.equal(decide([job(0, null), ...six]).state, 'success');
  assert.equal(decide([job(0, null), { ...one, conclusion: null }]).state, 'pending');
  assert.equal(decide([macGreen, { ...one, conclusion: 'failure' }]).state, 'failure');
  assert.equal(decide([job(0, 'failure'), ...six]).state, 'failure');
  for (const current of green) {
    assert.equal(decide(green.filter(j => j !== current)).state, 'success');
    assert.equal(decide([...green, { ...current, conclusion: null, run_attempt: 2 }]).state, 'success');
    for (const conclusion of ['failure', 'cancelled', 'timed_out']) {
      assert.equal(decide([...green, { ...current, conclusion, run_attempt: 2 }]).state, 'failure');
    }
  }
});

test('a completed Linux run with a missing, cancelled or failed machine blocks the PR', async () => {
  const judge = async (rows, conclusion) => {
    const done = { ...linuxRun, conclusion };
    const f = fixture({ event: { action: 'completed', workflow_run: done }, runs: [done], jobs: { 20: rows } });
    await f.go();
    assert.equal(f.posts.length, 1);
    return f.posts[0].state;
  };
  assert.equal(await judge(six.map(j => row(j)), 'success'), 'success');
  assert.equal(await judge([], 'cancelled'), 'pending');
  for (const current of six) {
    const others = six.filter(j => j !== current).map(j => row(j));
    assert.equal(await judge(others, 'success'), 'pending', 'missing ' + current.name);
    for (const conclusion of ['failure', 'cancelled', 'timed_out']) {
      assert.equal(await judge([...others, row({ ...current, conclusion })], conclusion === 'cancelled' ? 'cancelled' : 'failure'), 'failure');
    }
  }
});

test('a retry of one machine recovers with the successes of the same run only', async () => {
  const run = { ...linuxRun, run_attempt: 2, status: 'in_progress', conclusion: null };
  const jobs = six.map(j => row(j));
  jobs[2].conclusion = 'failure';
  const retry = { ...jobs[2], conclusion: null, run_attempt: 2 };
  jobs.push(retry);
  const f = fixture({ event: { workflow_run: run }, runs: [run], jobs: { 20: jobs } });
  await f.go();
  retry.conclusion = 'success';
  Object.assign(run, { status: 'completed', conclusion: 'success' });
  await f.go();
  assert.deepEqual(f.posts.map(p => p.state), ['pending', 'success']);
  assert.equal(decide([...six, { ...retry, path: linux, run_id: 21 }]).state, 'pending');
});

test('a short GitHub delay is read again, and evidence that stays incomplete is red', async () => {
  const event = { action: 'completed', workflow_run: linuxRun };
  const late = () => six.map((j, i) => row({ ...j, conclusion: i === 3 ? null : 'success' }));
  const rows = late();
  const g = fixture({ event, runs: [linuxRun], jobs: { 20: rows } });
  g.waits.push = ms => { assert.equal(ms, 10_000); rows[3].conclusion = 'success'; };
  await g.go();
  assert.deepEqual(g.posts.map(p => p.state), ['success']);
  const f = fixture({ event, runs: [linuxRun], jobs: { 20: late() } });
  await assert.rejects(f.go, /unfinished jobs/);
  assert.deepEqual(f.waits, [10_000, 10_000, 10_000]);
  assert.deepEqual(f.posts.map(p => p.state), ['failure']);
});

test('a cancelled re-run with an incomplete job list never inherits a green', async () => {
  const again = { ...linuxRun, run_attempt: 2, conclusion: 'cancelled' };
  const f = fixture({ event: { workflow_run: again }, runs: [again],
    jobs: { 20: [...six.map(j => row(j)), row(job(1, 'success', 20, 2))] } });
  await assert.rejects(f.go, /did not succeed/);
  assert.deepEqual(f.posts.map(p => p.state), ['failure']);
});

test('main has one Linux run at a time, only the newest waits, and a started one is never cancelled', () => {
  const { concurrency, jobs } = parse(readFileSync(new URL('../' + linux, import.meta.url), 'utf8'));
  assert.equal(concurrency.group, "ci-shadow-linux-${{ github.event_name == 'pull_request' && github.ref || github.event_name == 'push' && 'main-push' || github.run_id }}");
  assert.equal(concurrency['cancel-in-progress'], "${{ github.event_name == 'pull_request' }}");
  assert.deepEqual(Object.keys(jobs), ['check'], 'no job that waits for a second machine');
  assert.ok(!Object.hasOwn(jobs.check, 'continue-on-error'), 'a failed machine must stay failed');
});
