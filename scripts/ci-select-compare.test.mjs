import assert from 'node:assert/strict';
import test from 'node:test';
import { compare, failureLine, report, safePath } from './ci-select-compare.mjs';

const unit = 'src/server/a.test.ts';
const rls = 'src/server/b.integration.test.ts';
const selection = { escalate: false, unit: [unit], rls: [] };

test('retain failure locations only, including file crashes, timeouts and browser cases', () => {
  for (const line of [`  location: '/home/work/${unit}:14:1'`, `not ok 1 - ${unit}`,
    `# test-file ${unit} TIMEOUT after 10s`, `# test-file ${unit} exit=1 seconds=4`,
    `✖ ${unit}:14:1`]) assert.equal(failureLine(line), unit);
  assert.equal(failureLine('  1) [chromium] › e2e/a.spec.ts:1:2 › anything'), 'e2e/a.spec.ts');
  assert.equal(failureLine(`# test-file ${unit} exit=0 seconds=2`), undefined);
  // The `line` reporter: a test that starts, and one that failed.
  for (const start of ['[1/8] [chromium] › e2e/a.spec.ts:1:2 › anything', '[chromium] › e2e/a.spec.ts:1:2 › anything']) assert.equal(failureLine(start), undefined);
  assert.equal(failureLine('# test-file e2e/a.spec.ts exit=1'), 'e2e/a.spec.ts');
  assert.equal(failureLine(`ok 1 - ${rls}`), undefined);
  for (const file of ['src/../a.test.ts', 'src/a.test.ts\n# x', '`x`', {}, null]) assert.equal(safePath(file), false);
});

test('misses are unique, path-only and suppressed on escalation', () => {
  const failures = [rls, unit, rls, 'untrusted'];
  assert.deepEqual(compare(selection, failures), { escalated: false, unit: 1, rls: 0, misses: [rls] });
  assert.deepEqual(compare({ ...selection, escalate: true }, failures).misses, []);
});

test('join the exact attempt, head, base, PR and full label, waiting for a slow selector', async () => {
  const base = 'a'.repeat(40);
  const run = { id: 33, run_attempt: 2, head_sha: 'b'.repeat(40), conclusion: 'failure' };
  const name = `selection-14-${base}-${run.head_sha}-false`;
  let tries = 0;
  const list = path => {
    if (path.startsWith('runs/33/')) return [{ name: 'failures-1-hosted' }, { name: 'failures-2-hosted' }];
    assert.equal(path, 'artifacts?name=' + name);
    return ++tries === 1 ? [] : [{ name, workflow_run: { head_sha: base } }, { name, workflow_run: run }];
  };
  const read = a => {
    if (a.name === name) {
      assert.equal(a.workflow_run, run);
      return JSON.stringify(selection);
    }
    assert.equal(a.name, 'failures-2-hosted');
    return JSON.stringify({ pr: 14, base, full: false, files: [rls] });
  };
  const result = await report(run, list, read, async () => {});
  assert.equal(tries, 2);
  assert.equal(result.incomplete, false);
  assert.deepEqual(result.misses, [rls]);
  const missing = await report(run, path => path.startsWith('runs/') ? list(path) : [], read, async () => {});
  assert.deepEqual(missing, { pr: 14, incomplete: true });
});

test('Linux joins all six current receipts and explicitly identifies partial coverage', async () => {
  const base = 'a'.repeat(40);
  const run = { id: 99, run_attempt: 1, head_sha: 'b'.repeat(40), conclusion: 'failure',
    path: '.github/workflows/ci-shadow-linux.yml', pull_requests: [{ number: 17 }] };
  const receipts = Array.from({ length: 6 }, (_, i) => ({ name: 'failures-1-' + (i + 1) }));
  const list = path => path.startsWith('runs/') ? receipts
    : [{ name: `selection-17-${base}-${run.head_sha}-true`, workflow_run: run }];
  const read = a => a.workflow_run ? JSON.stringify({ ...selection, escalate: true })
    : JSON.stringify({ pr: 17, base, full: true, files: a.name.endsWith('-4') ? [rls] : [] });
  assert.deepEqual(await report(run, list, read), {
    pr: 17, escalated: true, unit: 1, rls: 0, misses: [], receipts: 6, failures: 1, incomplete: false,
  });
  receipts.pop();
  assert.equal((await report(run, list, read)).incomplete, true);
  await assert.rejects(report({ ...run, pull_requests: [{ number: 18 }] }, list, read), /Wrong PR/);
});
