import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { commands, issue, ownDatabases, perf, reader, restarted } from './ci-nightly.mjs';

const workflow = name => parse(readFileSync('.github/workflows/' + name + '.yml', 'utf8'));

test('nightly is main-only with isolated write permission and complete Linux shard coverage', () => {
  const nightly = workflow('nightly');
  assert.deepEqual(Object.keys(nightly.on), ['schedule', 'workflow_dispatch']);
  const { tests, report } = nightly.jobs;
  assert.equal(tests.if, "github.ref == 'refs/heads/main'");
  assert.equal(tests.strategy['fail-fast'], false);
  assert.equal(report.permissions.issues, 'write');
  assert.deepEqual(nightly.permissions, { contents: 'read' });
  const all = tests.strategy.matrix.suite.flatMap(commands);
  for (const script of ['test:unit', 'test:e2e', 'test:fn-priv', 'cf:build', 'test:worker']) {
    assert.ok(all.some(cmd => cmd.includes(script)), script);
  }
  const shards = workflow('ci-shadow-linux').jobs.check.strategy.matrix.shard;
  assert.deepEqual(all.filter(c => c.includes('--shard')).map(c => c[3]), shards.map(i => i + '/6'));
  assert.equal(perf.length, 10);
  for (const file of perf) assert.ok(existsSync(file), file);
});

test('issue deduplicates paths and comments only on the matching open issue', () => {
  const date = '2026-12-20';
  const title = 'nightly red ' + date;
  const jobs = [{ name: 'nightly (rls-2)', conclusion: 'failure' }, { name: 'nightly (unit)', conclusion: 'success' }];
  const files = [perf[1], perf[1], 'unknown'];
  const created = issue(jobs, files, date, [{ title, state: 'closed' }, { title, state: 'open', pull_request: {} }]);
  assert.equal(created.path, 'issues');
  assert.equal(created.data.title, title);
  assert.equal(created.data.body, '- nightly (rls-2)\n\nFailing files (1)\n- `' + perf[1] + '`');
  const comment = issue(jobs, files, date, [{ title, state: 'open', number: 7 }]);
  assert.deepEqual(comment, { path: 'issues/7/comments', data: { body: created.data.body } });
});

test('a red test keeps the line of the failed check and its kind, nothing of its text', () => {
  const read = lines => { const found = []; lines.split('\n').forEach(reader(found)); return found; };
  const file = 'src/server/a.integration.test.ts', browser = 'e2e/a.spec.ts';
  assert.deepEqual(read(`# Subtest: prompt\n    not ok 1 - inner\n      ---\n      location: '/w/${file}:12:3'\n      failureType: 'testCodeFailure'\n      error: |-\n        took 1204ms\n      code: 'ERR_ASSERTION'\n      stack: |-
        check (file:///w/${file}:31:12)\n        again (file:///w/${file}:40:12)\n      ...\nnot ok 1 - prompt\n  ---\n  location: '/w/${file}:10:1'\n  failureType: 'subtestsFailed'\n  error: '1 subtest failed'\n  code: 'ERR_TEST_FAILURE'\n  ...`),
  [{ file, line: 31, kind: 'assertion' }]);
  assert.deepEqual(read(`ok 1 - fine\n  ---\n  duration_ms: 1\n  ...\nnot ok 2 - slow\n  ---\n  location: '/w/${file}:50:1'\n  failureType: 'testTimeoutFailure'\n  ...`), [{ file, line: 50, kind: 'timeout' }]);
  assert.deepEqual(read(`[1/2] [chromium] › ${browser}:3:1 › starts\n  1) [chromium] › ${browser}:9:1 › pays › twice ─────\n\n    Error: expect(locator).toHaveText(expected) failed\n\n      20 |   await open();\n    > 21 |   await expect(row).toHaveText('5');\n        at /w/${browser}:21:22\n  2) [chromium] › ${browser}:30:1 › leaves ─────\n\n    Test timeout of 180000ms exceeded.\n  3) [chromium] › ${browser}:40:1 › breaks ─────\n\n    Error: no such row\n\n    > 41 |   expect(row);\n        at /w/${browser}:41:9\n# test-file ${browser} exit=1`),
    [{ file: browser, line: 21, kind: 'assertion' }, { file: browser, line: 30, kind: 'timeout' }, { file: browser, line: 41, kind: 'other' }]);
  assert.deepEqual(read(`Error: Owned database required\n# test-file ${browser} exit=1`), [{ file: browser, line: 0, kind: 'stopped before the first test' }]);
  assert.deepEqual(read(`[1/2] [chromium] › ${browser}:3:1 › starts\n  1 passed`), []);
});

test('a browser test that hides its error text still names the line that failed', () => {
  const found = [], browser = 'e2e/a.spec.ts';
  `  1) [chromium] › ${browser}:9:1 › pays ───\n\n    Error: deposit journey (23505) at line 137 > 40; control restoration at line 52\n\n    > 205 |     throw new Error(all)\n        at /w/${browser}:205:35`.split('\n').forEach(reader(found));
  assert.deepEqual(found, [{ file: browser, line: 40, kind: 'other' }]);
});

test('of the test server the nightly prints only the file and the time of a restart', () => {
  assert.ok(restarted('# server-restart e2e/tryout.spec.ts 01:03:21'));
  for (const line of ['# server-restart e2e/tryout.spec.ts 01:03:21 secret', '# server-restart /w/e2e/tryout.spec.ts 01:03:21', '# server-restart e2e/../a.spec.ts 01:03:21',
    'x # server-restart e2e/tryout.spec.ts 01:03:21', '# server-restart secret', '[WebServer] secret']) assert.equal(restarted(line), false, line);
});

test('the public issue shows file, line and kind only', () => {
  const file = 'e2e/a.spec.ts';
  const body = issue([], [file, { file, line: 9, kind: 'assertion', name: 'secret', error: 'secret' }, { file, line: 0, kind: 'stopped before the first test' },
    { file, line: 3, kind: 'secret' }, { file: '../x', line: 1, kind: 'other' }], '2026-12-20', []).data.body;
  assert.equal(body, '\nFailing files (1)\n- `' + file + '`: line 9, assertion; stopped before the first test');
});

test('the journeys that want a database of their own get the name they ask for', () => {
  assert.equal(ownDatabases.length, 4);
  for (const [file, name, port, variable] of ownDatabases) {
    const source = readFileSync(`e2e/${file}.spec.ts`, 'utf8');
    const pattern = new RegExp(/\/(\^(?:\\\/)?condola_b0[^/]*\$)\//.exec(source)[1].replace('\\/', ''));
    assert.match(name, pattern); assert.ok(source.includes(variable));
    if (file.startsWith('b015')) assert.ok(source.includes(`'${port}'`) || source.includes(`"${port}"`));
  }
});

test('shadow and comparison have read-only permissions and no gate dependencies', () => {
  for (const name of ['ci-select-shadow', 'ci-select-compare']) {
    const w = workflow(name);
    assert.ok(Object.values(w.permissions).every(p => p === 'read'));
    assert.equal(Object.values(w.jobs)[0]['continue-on-error'], true);
    assert.ok(!workflow('merge-gate').on.workflow_run.workflows.includes(w.name));
    assert.ok(!w.on.pull_request_target);
  }
  const compare = workflow('ci-select-compare');
  assert.deepEqual(compare.on.workflow_run.types, ['completed']);
  assert.equal(compare.jobs.compare.steps[0].with.ref, 'refs/heads/main');
});

test('full CI failure uploads have a five-minute timeout and remain optional', () => {
  for (const name of ['ci', 'ci-shadow-linux']) {
    const step = workflow(name).jobs.check.steps.find(s => s.with?.name?.startsWith('failures-'));
    assert.equal(step['timeout-minutes'], 5, name);
    assert.equal(step['continue-on-error'], true, name);
  }
});

test('selection shadow uses the existing pinned actions and omits PR edits', () => {
  const shadow = workflow('ci-select-shadow');
  assert.deepEqual(shadow.on.pull_request.types, ['opened', 'synchronize', 'reopened', 'labeled', 'unlabeled']);
  const pins = ['ci-shadow', 'pg17-synthetic-rehearsal'].flatMap(name =>
    Object.values(workflow(name).jobs).flatMap(job => job.steps.map(step => step.uses)));
  const actions = shadow.jobs.selection.steps.map(step => step.uses).filter(Boolean);
  assert.equal(actions.length, 3);
  for (const action of actions) {
    assert.match(action, /^actions\/[a-z-]+@[a-f0-9]{40}$/);
    assert.ok(pins.includes(action), action);
  }
});
