import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { commands, issue, perf } from './ci-nightly.mjs';

const workflow = name => parse(readFileSync('.github/workflows/' + name + '.yml', 'utf8'));

test('nightly is main-only with isolated write permission and complete six-shard coverage', () => {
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
  // Nightly has its own six-shard schedule, independent of the PR matrix.
  assert.deepEqual(all.filter(c => c.includes('--shard')).map(c => c[3]), [1, 2, 3, 4, 5, 6].map(i => i + '/6'));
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
