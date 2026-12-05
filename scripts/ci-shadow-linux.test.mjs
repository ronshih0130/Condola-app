import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const workflow = readFileSync(new URL('../.github/workflows/ci-shadow-linux.yml', import.meta.url), 'utf8');
// Spec-Change: Lane G (Ron 2026-12-04) replaces the opt-in self-hosted Linux
// lane with a budget-capped, non-required GitHub-hosted PR signal.
const section = (key) => workflow.split('\n').slice(
  workflow.split('\n').findIndex(line => line === `${key}:`) + 1,
).join('\n').split(/\n(?=\S)/)[0].trimEnd();

test('Linux lane runs only for same-repo PRs to main; docs-only PRs are excluded', () => {
  const triggers = section('on');
  assert.deepEqual(triggers.match(/^  \w+:$/gm), ['  pull_request:']);
  assert.match(triggers, /^    branches: \[main\]$/m);
  assert.match(triggers, /^    types: \[opened, synchronize, reopened\]$/m);
  assert.match(triggers, /^    paths:\n      - '\*\*'\n      - '!\*\*\/\*\.md'\n      - '!docs\/\*\*'\n      - 'content\/\*\*'\n      - 'src\/\*\*'\n      - 'public\/\*\*'\n      - 'third-party\/\*\*'$/m);
  assert.match(workflow, /^    if: >-\n      github\.repository == 'ronshih0130\/Condola-app' &&\n      github\.event_name == 'pull_request' &&\n      github\.event\.pull_request\.head\.repo\.full_name == github\.repository$/m);
  assert.doesNotMatch(workflow, /vars\.CI_LINUX_LANE_ENABLED|^  pull_request_target:/m);
});

test('Linux lane uses one standard hosted job bounded by 25 minutes per PR run', () => {
  const jobs = section('jobs');
  assert.deepEqual(jobs.match(/^  \w+:$/gm), ['  check:']);
  assert.match(jobs, /^    runs-on: ubuntu-24\.04$/m);
  const timeout = jobs.match(/^    timeout-minutes: (\d+)$/m);
  assert.ok(timeout && Number(timeout[1]) > 0 && Number(timeout[1]) <= 25);
  assert.doesNotMatch(jobs, /^    (?:strategy|services):|^      matrix:/m);
  assert.match(section('concurrency'), /^  group: ci-shadow-linux-\$\{\{ github\.event\.pull_request\.number \}\}\n  cancel-in-progress: true$/);
});

test('Linux lane runs all three fast checks without DB or deploy work', () => {
  assert.match(workflow, /uses: actions\/checkout@v4\n\s+with:\n\s+fetch-depth: 0\n\s+persist-credentials: false/);
  assert.match(workflow, /uses: actions\/setup-node@v4\n\s+with:\n\s+node-version-file: '\.nvmrc'\n\s+cache: npm/);
  for (const command of ['npm ci', 'npm run typecheck', 'npm run lint', 'npm run test:unit']) {
    assert.ok(workflow.split('\n').includes(`      - run: ${command}`), `Missing ${command}`);
  }
  assert.doesNotMatch(workflow, /npm run (?:test:rls|db:|cf:|test:worker|test:e2e)|\bDATABASE_URL\b|secrets\./);
  assert.equal(section('permissions'), '  contents: read\n  pull-requests: read');
});
