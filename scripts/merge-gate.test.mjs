// Dec 13 Linux lane decision. All GitHub reads and status writes are in memory.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse, parseDocument } from 'yaml';
import { decide, MATRIX, reconcile, watch } from './merge-gate.mjs';
import { listSuite } from './run-test-lists.mjs';

const mac = '.github/workflows/ci-shadow.yml';
const linux = '.github/workflows/ci-shadow-linux.yml';
const other = '.github/workflows/other.yml';
const names = ['shadow (self-hosted macOS)', 'check (shard 1/2)', 'check (shard 2/2)'];
const repo = 'example/project';
const sha = 'a'.repeat(40);
const merge = 'b'.repeat(40);
const url = id => `https://github.com/${repo}/actions/runs/${id}`;
const job = (index, conclusion, run = index ? 20 : 10, attempt = 1) => ({
  path: index ? linux : mac, name: names[index], conclusion,
  run_id: run, run_attempt: attempt, html_url: url(run),
});
const green = [job(0, 'success'), job(1, 'success'), job(2, 'success')];
const [macGreen, one, two] = green;
const shards = Array.from({ length: 8 }, (_, i) => ({
  ...one, name: `check (shard ${i + 1}/8)`,
}));
const ciChanged = 'CI/gate files changed in PR, approval required';

test('every combination of absent, running, successful, failed and interrupted jobs', () => {
  const cases = [undefined, null, 'success', 'failure', 'cancelled', 'skipped', 'timed_out'];
  for (const m of cases) for (const a of cases) for (const b of cases) {
    const conclusions = [m, a, b];
    const jobs = conclusions.flatMap((c, i) => c === undefined ? [] : [job(i, c)]);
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

test('failure takes precedence and links to the failing run, including a single failed shard', () => {
  assert.equal(decide([one, two, job(0, 'failure')]).target_url, url(10));
  assert.equal(decide([macGreen, one, job(2, 'failure')]).target_url, url(20));
  assert.equal(decide([one, job(2, null)]).target_url, url(20));
});

test('latest attempt per job wins regardless of response order, including partial reruns', () => {
  assert.equal(decide([macGreen, job(0, 'failure', 10, 2)]).state, 'failure');
  assert.equal(decide([job(0, 'success', 10, 3), job(0, 'failure', 10, 2)]).state, 'success');
  assert.equal(decide([job(0, 'cancelled', 10, 2), macGreen]).state, 'failure');
  assert.equal(decide([one, job(2, 'failure'), job(1, 'success', 20, 2)]).state, 'failure');
  assert.equal(decide([one, job(2, 'failure'), job(2, 'success', 20, 2)]).state, 'success');
  assert.equal(decide([one, two, job(1, null, 20, 2)]).state, 'pending');
  assert.equal(decide([one, two, job(1, 'success', 20, 2), job(2, 'success', 20, 2)]).state, 'success');
});

test('a new run starts at attempt one and cannot borrow a green shard from a different run', () => {
  assert.equal(decide([macGreen, job(0, 'failure', 9, 4)]).state, 'success');
  assert.equal(decide([one, two, job(2, 'success', 21)]).state, 'pending');
  assert.equal(decide([job(1, 'success', 20, 2), job(2, 'success', 21, 2)]).state, 'pending');
  assert.equal(decide([{ ...one, run_id: undefined }, { ...two, run_id: undefined }]).state, 'pending');
  assert.equal(decide([job(1, 'failure', 21), one, two]).state, 'failure');
  assert.equal(decide([macGreen, job(0, 'cancelled', 11)]).state, 'failure');
  assert.equal(decide([one, two, job(1, 'cancelled', 21), job(2, 'cancelled', 21)]).state, 'failure');
});

test('only exact (path, job name) pairs count, and workflow edits veto even two green lanes', () => {
  assert.equal(decide([{ ...macGreen, path: other }, { ...macGreen, path: linux },
    { ...one, path: mac }, two, { ...macGreen, name: names[0] + ' extra' }]).state, 'pending');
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
  run_attempt: 1, status: 'completed', html_url: url(id),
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
    calls, posts, request,
    go: () => reconcile({
      eventName: event.pull_request ? 'pull_request_target' : 'workflow_run', event, repo, runId: '99', request,
    }),
  };
}

test('plain pull_request events cannot use the writer', async () => {
  await assert.rejects(reconcile({
    eventName: 'pull_request', event: { pull_request: pr }, repo, runId: '99',
    request: () => assert.fail('unexpected API call'),
  }), /Unexpected event/);
});

test('PR initialization reconciles late events, and never keys on the synthetic merge SHA', async () => {
  const event = { pull_request: pr };
  const empty = fixture({ event, runs: [], jobs: {} });
  await empty.go();
  assert.deepEqual(empty.posts, [{
    state: 'pending', context: 'condola/merge-gate', description: 'Mac absent, Linux absent', target_url: url(99),
  }]);
  const late = fixture({ event });
  await late.go();
  assert.equal(late.posts[0].state, 'success');
  assert.equal(late.posts[0].target_url, url(10));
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
    shardRow(1, 1, 'failure'), shardRow(2, 1, 'failure'),
  ], 'success'],
  ['partial rerun', [
    shardRow(2, 2, 'success'), shardRow(1, 1, 'success'), shardRow(2, 1, 'failure'),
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
    jobs: { 20: [row(one), row(two)], 21: [row(job(2, 'success', 21))] },
  });
  await f.go();
  assert.equal(f.posts[0].state, 'pending');
});

test('event PR, missing Mac and partially running Linux', async () => {
  const active = { ...linuxRun, status: 'in_progress' };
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
      jobs: { 10: [row(macGreen)], 20: [row(one), row(two)] },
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
    jobs: { 10: [row(macGreen), ...ignored, row(job(0, 'failure', 10, 2))], 20: [row(one), row(two)] },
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
      for (const event of [{ workflow_run: macRun }, { action: 'synchronize', pull_request: pr }]) {
        const f = fixture({ event, files });
        await f.go();
        assert.deepEqual(f.posts, [{
          state: 'failure', context: 'condola/merge-gate', description: ciChanged, target_url: url(99),
        }], JSON.stringify(file));
        assert.ok(f.calls.every(p => !p.startsWith('/actions/')));
      }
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
    jobs: { 20: [row(one), row(two), row(job(0, 'failure', 20))] },
  });
  await f.go();
  assert.equal(f.posts[0].state, 'success');
  assert.equal(f.posts[0].target_url, url(20));
});

test('fork events and unknown workflow paths are ignored before any API access', async () => {
  for (const event of [
    { pull_request: { ...pr, head: { sha, repo: { full_name: 'fork/project' } } } },
    { workflow_run: { ...macRun, head_repository: { full_name: 'fork/project' } } },
    { workflow_run: { ...macRun, path: other } },
  ]) {
    const f = fixture({ event });
    await f.go();
    assert.deepEqual(f.calls, []);
  }
});

test('reject malformed SHAs before any API access on both events', async () => {
  for (const bad of ['short', 'z'.repeat(40), sha + '/extra']) {
    for (const event of [
      { pull_request: { ...pr, head: { ...pr.head, sha: bad } } },
      { workflow_run: { ...macRun, head_sha: bad } },
    ]) {
      const f = fixture({ event });
      await assert.rejects(f.go, /Invalid head SHA/);
      assert.deepEqual(f.calls, []);
    }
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
    { runs: [linuxRun], jobs: { 20: [row(one), row(two)] } },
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
      GITHUB_EVENT_NAME: 'pull_request_target', GITHUB_EVENT_PATH: 'event.json',
      EVENT: JSON.stringify({ pull_request: pr }), GITHUB_REPOSITORY: repo, GITHUB_TOKEN: 'unused',
    },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.equal(result.stdout, 'GET\n');
  assert.equal(result.stderr, `ApiError: Merge gate API read failed for ${sha} HTTP 429\n`);
});

test('API errors and rate limits leave the gate untouched and reject the watch', async () => {
  for (const status of [403, 429, 503, undefined]) {
    const writes = [];
    let reads = 0;
    const request = async (path, body) => {
      if (body) return writes.push(body);
      reads++;
      throw Object.assign(new Error('read unavailable'), { status });
    };
    await assert.rejects(watch({
      eventName: 'workflow_run', event: { workflow_run: macRun }, repo, runId: '99', request,
    }, () => assert.fail('must stop on API error')), { name: 'ApiError' });
    assert.equal(reads, 1);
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
  for (const name of names.slice(1)) {
    assert.ok(read(linux).includes('name: ' + name.replace(/[12]\/2/, '${{ matrix.shard }}/2')));
  }
  assert.match(gate, /runs-on: ubuntu-latest/);
  assert.match(gate, /ref: refs\/heads\/main/);
  assert.match(gate, /persist-credentials: false/);
  assert.match(gate, /sparse-checkout: scripts\/merge-gate.mjs/);
  assert.ok(gate.includes('[[ "$HEAD_SHA" =~ ^[0-9a-fA-F]{40}$ ]] || exit 1'));
  assert.match(gate, /-f context=condola\/merge-gate -f state=pending/);
  assert.doesNotMatch(gate, /condola\/merge-check/);
});

test('eight hosted Linux shards match the gate inventory and cover every real RLS segment in order', () => {
  const { check } = parse(readFileSync(new URL('../' + linux, import.meta.url), 'utf8')).jobs;
  const matrix = check.strategy.matrix.shard;
  assert.deepEqual(matrix, [1, 2, 3, 4, 5, 6, 7, 8]);
  const shard = '${{ matrix.shard }}';
  const fraction = `${shard}/${matrix.length}`;
  assert.equal(check.name, `check (shard ${fraction})`);
  const step = check.steps.find(s => s.run?.includes('scripts/ci-shard-rls.mjs'));
  assert.equal(step.name, `Run test:rls (shard ${fraction})`);
  const other = /^node scripts\/ci-shard-rls\.mjs --shard "(.+)" --other-seconds ([\d,]+) --run$/m.exec(step.run);
  assert.equal(other?.[1], fraction);
  assert.deepEqual(MATRIX, matrix.map(i => check.name.replace(shard, String(i))));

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
  assert.ok(!Object.hasOwn(gate.on, 'pull_request'));
  assert.deepEqual(Object.keys(gate.on).sort(), ['pull_request_target', 'workflow_run']);
  assert.deepEqual(gate.on.pull_request_target, {
    branches: ['main'], types: ['opened', 'synchronize', 'reopened'],
  });
  assert.deepEqual(gate.on.workflow_run.types, ['completed', 'in_progress']);
  assert.match(gate.jobs.reconcile.if, /github\.event\.action == 'completed'/);
  assert.match(gate.jobs.reconcile.concurrency.group, /pull_request\.head\.sha .*workflow_run\.head_sha/);
  assert.equal(gate.jobs.reconcile.concurrency['cancel-in-progress'], false);
  assert.equal(gate.jobs.reconcile['timeout-minutes'], 35);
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
      assert.match(job.if, /github\.event_name == 'pull_request_target'/);
      assert.match(job.if, /github\.event_name == 'workflow_run'/);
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
  const init = steps.find(step => step.env?.HEAD_SHA);
  assert.equal(init.if, "github.event_name == 'pull_request_target'");
  assert.equal(init.env.HEAD_SHA, '${{ github.event.pull_request.head.sha }}');
  assert.equal(steps.at(-1).run, 'node scripts/merge-gate.mjs');
  assert.ok(!steps.at(-1)['continue-on-error'] && !gate.jobs.reconcile['continue-on-error']);
});

test('a red Linux shard beats green Mac while siblings run and compatibility jobs wait', async () => {
  for (const conclusion of ['failure', 'cancelled', 'timed_out']) {
    const partial = shards.map((j, i) => ({ ...j, conclusion: i === 3 ? conclusion : null }));
    const f = fixture({ runs: [macRun, { ...linuxRun, status: 'in_progress' }],
      jobs: { 10: [row(macGreen)], 20: partial.map(j => row(j)) } });
    await f.go();
    assert.equal(f.posts[0].state, 'failure', 'completed red shard must fail immediately');
    assert.equal(f.posts[0].target_url, url(20));
  }
});

test('either complete lane passes unless a required job has finished red', () => {
  const all = [...green, ...shards];
  assert.equal(decide(all).state, 'success');
  const skipped = [one, two, ...shards].map(j => ({ ...j, conclusion: 'skipped' }));
  assert.equal(decide([macGreen, ...skipped]).state, 'success');
  assert.equal(decide([macGreen, { ...shards[0], conclusion: null }]).state, 'success');
  assert.equal(decide([job(0, null), one, two]).state, 'success');
  assert.equal(decide([job(0, null), ...shards]).state, 'pending');
  assert.equal(decide([job(0, null), { ...shards[0], conclusion: null }]).state, 'pending');
  assert.equal(decide([macGreen, { ...shards[0], conclusion: 'failure' }]).state, 'failure');
  assert.equal(decide([job(0, 'failure'), one, two]).state, 'failure');
  for (const current of all) {
    assert.equal(decide(all.filter(j => j !== current)).state, 'success');
    assert.equal(decide([...all, { ...current, conclusion: null, run_attempt: 2 }]).state, 'success');
    for (const conclusion of ['failure', 'cancelled', 'timed_out']) {
      assert.equal(decide([...all, { ...current, conclusion, run_attempt: 2 }]).state, 'failure');
    }
  }
});

test('watch observes shard failure without waiting for workflow completion', async () => {
  const event = { workflow_run: { ...linuxRun, status: 'in_progress' } };
  const rows = [row({ ...shards[0], conclusion: null }, { status: 'in_progress' })];
  const f = fixture({ event, runs: [macRun, event.workflow_run], jobs: { 10: [row(macGreen)], 20: rows } });
  let polls = 0;
  await watch({ eventName: 'workflow_run', event, repo, runId: '99', request: f.request }, ms => {
    assert.equal(ms, 90_000);
    assert.ok(++polls <= 2);
    if (polls === 2) Object.assign(rows[0], { status: 'completed', conclusion: 'failure' });
  });
  assert.deepEqual(f.posts.map(p => p.state), ['success', 'failure']);
  assert.equal(f.calls.filter(p => p.startsWith('/pulls/42/files')).length, 1);
  assert.ok(!f.calls.some(p => p.startsWith('/pulls?')));
});

test('a mid-watch rate limit leaves the last successful status alone', async () => {
  const event = { workflow_run: { ...linuxRun, status: 'in_progress' } };
  const f = fixture({ event, runs: [macRun, event.workflow_run], jobs: {
    10: [row(macGreen)], 20: [row({ ...shards[0], conclusion: null }, { status: 'in_progress' })],
  } });
  let waits = 0;
  await assert.rejects(watch({ eventName: 'workflow_run', event, repo, runId: '99', request(path, body) {
    if (waits && !body) throw Object.assign(new Error('rate limit'), { status: 403 });
    return f.request(path, body);
  } }, () => assert.equal(++waits, 1)), { name: 'ApiError' });
  assert.equal(waits, 1);
  assert.deepEqual(f.posts.map(p => p.state), ['success']);
});

test('watch propagates scheduler errors separately from API errors', async () => {
  const event = { workflow_run: { ...linuxRun, status: 'in_progress' } };
  const f = fixture({ event, runs: [event.workflow_run],
    jobs: { 20: [row({ ...shards[0], conclusion: null }, { status: 'in_progress' })] } });
  await assert.rejects(watch({ eventName: 'workflow_run', event, repo, runId: '99', request: f.request },
    () => { throw new Error('scheduler error'); }), /scheduler error/);
  assert.deepEqual(f.posts.map(p => p.state), ['pending']);
});

test('a partial real shard retry can recover while retaining only current-run successes', async () => {
  const run = { ...linuxRun, run_attempt: 2, status: 'in_progress' };
  const jobs = [one, two, ...shards].map(j => row(j));
  jobs[4].conclusion = 'failure';
  const retry = { ...jobs[4], conclusion: null, run_attempt: 2 };
  const compat = { ...jobs[1], conclusion: null, run_attempt: 2 };
  jobs.push(retry, compat);
  const f = fixture({ event: { workflow_run: run }, runs: [run], jobs: { 20: jobs } });
  await f.go();
  retry.conclusion = 'success';
  compat.conclusion = 'success';
  await f.go();
  assert.deepEqual(f.posts.map(p => p.state), ['pending', 'success']);
  assert.equal(decide([one, two, ...shards, { ...retry, path: linux, run_id: 21 }]).state, 'pending');
});

test('watch ends when Linux shards stop even if Mac runs and compatibility jobs wait', async () => {
  const active = { ...linuxRun, status: 'in_progress' };
  const event = { workflow_run: active };
  for (const status of ['queued', 'in_progress', 'completed']) {
    const shard = row(shards[0], { status, conclusion: status === 'completed' ? 'success' : null });
    const f = fixture({ event, runs: [{ ...macRun, status: 'in_progress' }, active],
      jobs: { 10: [row(job(0, null), { status: 'in_progress' })], 20: [shard, row(job(1, null), { status: 'queued' })] } });
    let polls = 0;
    await watch({ eventName: 'workflow_run', event, repo, runId: '99', request: f.request }, () => {
      assert.equal(++polls, 1);
      Object.assign(shard, { status: 'completed', conclusion: 'success' });
    });
    assert.equal(polls, status === 'in_progress' ? 1 : 0);
    assert.equal(f.posts[0].state, 'pending');
  }
});

test('watch is bounded to 30 minutes of active Linux shards and suppresses duplicate statuses', async () => {
  const event = { workflow_run: { ...linuxRun, status: 'in_progress' } };
  const f = fixture({ event, runs: [event.workflow_run],
    jobs: { 20: [row({ ...shards[0], conclusion: null }, { status: 'in_progress' })] } });
  let elapsed = 0;
  await watch({ eventName: 'workflow_run', event, repo, runId: '99', request: f.request }, ms => {
    assert.equal(ms, 90_000);
    elapsed += ms;
    assert.ok(elapsed <= 30 * 60_000);
  }, () => elapsed);
  assert.equal(elapsed, 30 * 60_000);
  assert.equal(f.posts.length, 1);
  assert.equal(f.calls.filter(p => p.startsWith('/pulls/42/files')).length, 1);
});
