#!/usr/bin/env node
// Dec 13 Linux lane decision. Never import code or configuration from a PR.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const MAC = '.github/workflows/ci-shadow.yml';
const LINUX = '.github/workflows/ci-shadow-linux.yml';
const MAC_JOB = 'shadow (self-hosted macOS)';
const SHARDS = ['check (shard 1/2)', 'check (shard 2/2)'];
const isLane = path => path === MAC || path === LINUX;
const relevant = (path, name) => path === MAC ? name === MAC_JOB : path === LINUX && SHARDS.includes(name);
const validId = n => Number.isSafeInteger(n) && n > 0;
// Keep the lane inventory explicit. Only the tests read workflow YAML.
const LANE_SCRIPTS = new Set([
  'scripts/check-function-privileges.sh',
  'scripts/ci-mac-runner-disk.sh',
  'scripts/ci-pr-context.mjs',
  'scripts/ci-rls-shards.sh',
  'scripts/ci-shard-rls.mjs',
  'scripts/run-e2e.ts',
]);
const isCI = path => path.startsWith('.github/workflows/') || path.startsWith('.github/actions/')
  || path.startsWith('scripts/merge-gate') || /^scripts\/ci-[^/]*$/.test(path) || LANE_SCRIPTS.has(path);

// Run IDs order distinct runs. Attempt numbers only order retries of the SAME run.
// GitHub can rerun a subset of jobs. Keep the latest evidence for each job.
function newer(a, b) {
  return a.run_id - b.run_id || a.run_attempt - b.run_attempt || (a.id ?? 0) - (b.id ?? 0);
}

// Input is scoped to one head SHA by the adapter. Each job carries its parent
// workflow's path and html_url, plus its own run_id, run_attempt and conclusion.
export function decide(jobs, { workflowChanged = false, ciChanged = false } = {}) {
  if (workflowChanged || ciChanged) {
    return { state: 'failure', description: 'CI/gate files changed in PR; needs Ron GO review' };
  }
  const latest = new Map();
  for (const job of jobs) {
    if (!relevant(job.path, job.name)) continue;
    const previous = latest.get(job.name);
    if (!previous || newer(job, previous) > 0) latest.set(job.name, job);
  }
  const mac = latest.get(MAC_JOB);
  const [one, two] = SHARDS.map(name => latest.get(name));
  const selected = [mac, one, two].filter(Boolean);
  const failed = selected.find(j => j.conclusion === 'failure');
  const running = j => j.conclusion === null;
  const macGreen = mac?.conclusion === 'success';
  // "Re-run failed jobs" leaves successful shards on their original attempts.
  // Only the run ID must match between the two latest shard results.
  const linuxGreen = one?.conclusion === 'success' && two?.conclusion === 'success'
    && validId(one.run_id) && one.run_id === two.run_id;
  const green = macGreen ? mac : linuxGreen ? one : undefined;
  const target = failed ?? green ?? selected.find(running) ?? selected[0];

  function label(green, jobs) {
    if (jobs.some(j => j.conclusion === 'failure')) return 'failed';
    if (green) return 'green';
    return jobs.some(running) ? 'running' : 'absent';
  }
  return {
    state: failed ? 'failure' : green ? 'success' : 'pending',
    description: `Mac ${label(macGreen, mac ? [mac] : [])}, Linux ${label(linuxGreen, [one, two].filter(Boolean))}`,
    target_url: target?.html_url,
  };
}

// Keep requests on the repository API. Never follow a link supplied by a run.
async function list(request, path, field, params = {}) {
  const items = [];
  for (let page = 1; ; page++) {
    const query = new URLSearchParams({ ...params, per_page: 100, page });
    const data = await request(`${path}?${query}`);
    const batch = field ? data[field] : data;
    if (!Array.isArray(batch)) throw new Error('Invalid GitHub list');
    items.push(...batch);
    if (field) {
      // Filtered workflow searches are capped at 1,000 results.
      if (!Number.isSafeInteger(data.total_count) || (field === 'workflow_runs' && data.total_count > 1000)) {
        throw new Error('Cannot enumerate all CI results');
      }
      if (items.length === data.total_count) return items;
      if (!batch.length || items.length > data.total_count) throw new Error('Incomplete GitHub list');
    } else if (batch.length < 100) return items;
  }
}

async function readJobs(request, repo, sha, trigger) {
  const runs = await list(request, '/actions/runs', 'workflow_runs', { head_sha: sha });
  const lanes = runs.filter(r => r.head_sha === sha && isLane(r.path) && r.head_repository?.full_name === repo);
  // Do not publish green from a stale list that omits a just-completed run.
  if (trigger?.status === 'completed') {
    const seen = lanes.find(r => r.id === trigger.id && r.path === trigger.path);
    if (!seen || seen.run_attempt < trigger.run_attempt || (seen.run_attempt === trigger.run_attempt &&
        (seen.status !== 'completed' || seen.conclusion !== trigger.conclusion))) {
      throw new Error('Completed lane is missing from the run list');
    }
  }
  const jobs = [];
  for (const run of lanes) {
    if (!validId(run.id) || !validId(run.run_attempt)) throw new Error('Invalid run identity');
    const rows = await list(request, `/actions/runs/${run.id}/jobs`, 'jobs', { filter: 'all' });
    // The run summary is a consistency check only. It cannot award a pass.
    if (run.conclusion === 'failure' && !rows.some(j =>
      j.run_attempt === run.run_attempt && j.conclusion === 'failure')) {
      throw new Error('Incomplete job list for failed run');
    }
    const matching = rows.filter(job => relevant(run.path, job.name));
    for (const job of matching) {
      if (job.run_id !== run.id || !validId(job.run_attempt) || job.run_attempt > run.run_attempt
          || job.head_sha !== sha || job.conclusion === undefined) {
        throw new Error('Inconsistent job evidence');
      }
      jobs.push({ ...job, path: run.path, html_url: run.html_url });
    }
    // Queued runs and skipped matrices may have no named jobs yet. Represent
    // that attempt explicitly so it cannot inherit a previous pair of greens.
    // For partial reruns, retain the actual per-job history above.
    if (!matching.some(job => job.run_attempt === run.run_attempt)) {
      for (const name of run.path === MAC ? [MAC_JOB] : SHARDS) {
        jobs.push({ name, path: run.path, run_id: run.id, run_attempt: run.run_attempt,
          html_url: run.html_url, conclusion: run.status === 'completed' ? 'skipped' : null });
      }
    }
  }
  return jobs;
}

function current(pr, repo, sha) {
  return pr.state === 'open' && pr.base?.ref === 'main' && pr.head?.repo?.full_name === repo && pr.head.sha === sha;
}

// A workflow_run can have an empty pull_requests array and the commit-to-PR
// index can lag. Match open PRs directly by exact head, never by branch tip.
async function evaluate(request, repo, sha, pr, run) {
  if (!pr) {
    const prs = await list(request, '/pulls', undefined, { state: 'open', base: 'main' });
    pr = prs.find(p => current(p, repo, sha));
  }
  if (!pr || !current(pr, repo, sha)) return;
  if (!validId(pr.number)) throw new Error('Invalid PR number');
  const path = `/pulls/${pr.number}`;
  const files = await list(request, `${path}/files`);
  // Check both ends of a rename, including moves out of protected paths.
  const paths = files.flatMap(({ filename, previous_filename, status }) => {
    if (typeof filename !== 'string' || !filename || (status === 'renamed' &&
        (typeof previous_filename !== 'string' || !previous_filename))) {
      throw new Error('Inconsistent PR file list');
    }
    return previous_filename ? [filename, previous_filename] : [filename];
  });
  const ciChanged = paths.some(isCI);
  const jobs = ciChanged ? [] : await readJobs(request, repo, sha, run);

  // /pulls/N/files is mutable and limited to 3,000 files. Recheck the head,
  // base and count before trusting its negative result.
  const fresh = await request(path);
  if (!current(fresh, repo, sha)) return;
  if (fresh.base.sha !== pr.base.sha || fresh.changed_files !== files.length) {
    throw new Error('PR diff changed or was truncated');
  }
  return decide(jobs, { ciChanged });
}

export async function reconcile({ eventName, event, repo, runId, request }) {
  const run = eventName === 'workflow_run'
    ? { ...event.workflow_run, path: event.workflow_run?.path ?? event.workflow?.path } : undefined;
  const pr = eventName === 'pull_request_target' ? event.pull_request : undefined;
  if (eventName === 'workflow_run') {
    if (run?.head_repository?.full_name !== repo || !isLane(run.path)) return;
  } else if (eventName === 'pull_request_target') {
    if (pr?.head?.repo?.full_name !== repo || pr.base?.ref !== 'main') return;
  } else throw new Error('Unexpected event');
  const sha = eventName === 'workflow_run' ? run.head_sha : pr.head.sha;
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/i.test(sha)) throw new Error('Invalid head SHA');
  const gateUrl = `https://github.com/${repo}/actions/runs/${runId}`;
  const post = result => request(`/statuses/${sha}`, {
    context: 'condola/merge-gate', ...result, target_url: result.target_url ?? gateUrl,
  });

  let result;
  try {
    result = await evaluate(request, repo, sha, pr, run);
  } catch (error) {
    // Try to replace any previous green. Let a failed write escape to the
    // runner too, since the head status may still be stale in that case.
    await post({ state: 'failure', description: 'gate read error; re-run Merge gate workflow' });
    throw error;
  }
  if (result) await post(result);
}

async function main() {
  const { GITHUB_EVENT_NAME: eventName, GITHUB_EVENT_PATH, GITHUB_REPOSITORY: repo,
    GITHUB_TOKEN, GITHUB_RUN_ID: runId } = process.env;
  if (!GITHUB_TOKEN || !repo) throw new Error('GitHub Actions environment required');
  const event = JSON.parse(readFileSync(GITHUB_EVENT_PATH, 'utf8'));
  async function request(path, body) {
    const res = await fetch(`https://api.github.com/repos/${repo}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: {
        Accept: 'application/vnd.github+json', Authorization: `Bearer ${GITHUB_TOKEN}`,
        'Content-Type': 'application/json', 'X-GitHub-Api-Version': '2022-11-28',
      },
      body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`GitHub API ${body ? 'status write' : 'read'} HTTP ${res.status}`);
    return res.json();
  }
  await reconcile({ eventName, event, repo, runId, request });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
