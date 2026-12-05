import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';

const workflow = readFileSync(new URL('../.github/workflows/ci-shadow-linux.yml', import.meta.url), 'utf8');
const config = parse(workflow);
// Spec-Change: Lane G (Ron 2026-12-04) replaces the opt-in self-hosted Linux
// lane with a budget-capped, non-required GitHub-hosted PR signal.
const section = (key) => {
  const lines = workflow.split('\n');
  const start = lines.findIndex(line => line === `${key}:`);
  assert.notEqual(start, -1, `Missing ${key} section`);
  return lines.slice(start + 1).join('\n').split(/\n(?=\S)/)[0].trimEnd();
};

// Model the subset of Actions path-filter syntax used here: * excludes /,
// ** includes /, and the last matching positive/negative pattern wins.
function pathIncluded(patterns, path) {
  let included = false;
  for (const pattern of patterns) {
    assert.match(pattern, /^!?[A-Za-z0-9_./*-]+$/, `Unsupported path pattern: ${pattern}`);
    const glob = pattern.replace(/^!/, '').replace(/\./g, '\\.');
    const regex = glob.replace(/\*\*|\*/g, token => token === '**' ? '.*' : '[^/]*');
    if (new RegExp(`^${regex}$`).test(path)) included = !pattern.startsWith('!');
  }
  return included;
}

test('Linux lane runs only for same-repo PRs to main; docs-only PRs are excluded', () => {
  const triggers = section('on');
  assert.deepEqual(triggers.match(/^  \w+:$/gm), ['  pull_request:']);
  assert.match(triggers, /^    branches: \[main\]$/m);
  assert.match(triggers, /^    types: \[opened, synchronize, reopened\]$/m);
  // Spec-Change: docs-only skip includes root Markdown, while runtime Markdown stays included.
  const paths = config.on.pull_request.paths;
  for (const path of ['README.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'guides/guide.md', 'docs/guide.md', 'docs/image.png']) {
    assert.equal(pathIncluded(paths, path), false, `Docs-only path must be excluded: ${path}`);
  }
  for (const path of ['content/legal.md', 'src/legal.md', 'public/privacy.md', 'third-party/license.md', 'src/index.ts', 'package.json', '.github/workflows/ci-shadow-linux.yml']) {
    assert.equal(pathIncluded(paths, path), true, `Runtime or CI path must be included: ${path}`);
  }
  assert.deepEqual(paths, ['**', '!**.md', '!docs/**', 'content/**', 'src/**', 'public/**', 'third-party/**']);
  assert.match(workflow, /^    if: >-\n      github\.repository == 'ronshih0130\/Condola-app' &&\n      github\.event_name == 'pull_request' &&\n      github\.event\.pull_request\.head\.repo\.full_name == github\.repository$/m);
  assert.doesNotMatch(workflow, /vars\.CI_LINUX_LANE_ENABLED|^  pull_request_target:/m);
});

test('Linux lane uses one standard hosted job bounded by 25 minutes per PR run', () => {
  const jobs = section('jobs');
  // Spec-Change: count every YAML job ID, including hyphenated IDs.
  assert.deepEqual(Object.keys(config.jobs), ['check']);
  assert.match(jobs, /^    runs-on: ubuntu-24\.04$/m);
  const timeout = jobs.match(/^    timeout-minutes: (\d+)$/m);
  assert.ok(timeout && Number(timeout[1]) > 0 && Number(timeout[1]) <= 25);
  assert.doesNotMatch(jobs, /^    (?:strategy|services):|^      matrix:/m);
  assert.match(section('concurrency'), /^  group: ci-shadow-linux-\$\{\{ github\.event\.pull_request\.number \}\}\n  cancel-in-progress: true$/);
});

test('Linux lane runs all three fast checks without DB or deploy work', () => {
  // Spec-Change: allow exactly the approved steps, including the guarded PDF tool install
  // and Chromium with OS dependencies before mounted unit tests on hosted Linux.
  assert.deepEqual(config.jobs.check.steps, [
    { uses: 'actions/checkout@v4', with: { 'fetch-depth': 0, 'persist-credentials': false } },
    { uses: 'actions/setup-node@v4', with: { 'node-version-file': '.nvmrc', cache: 'npm' } },
    { run: 'npm ci' },
    {
      name: 'Ensure PDF raster tools are available for unit tests',
      run: 'if ! command -v pdftoppm >/dev/null; then\n  sudo apt-get update\n  sudo apt-get install -y --no-install-recommends poppler-utils\nfi\n',
    },
    { run: 'npm run typecheck' },
    { run: 'npm run lint' },
    { name: 'Install Playwright Chromium', run: 'npx playwright install --with-deps chromium' },
    { run: 'npm run test:unit' },
  ]);
  assert.doesNotMatch(workflow, /npm run (?:test:rls|db:|cf:|test:worker|test:e2e)|\bDATABASE_URL\b|secrets\./);
  assert.equal(section('permissions'), '  contents: read\n  pull-requests: read');
});
