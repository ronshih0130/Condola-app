#!/usr/bin/env node
// Dec 13 Linux lane decision. Never import code or configuration from a PR.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const MAC = '.github/workflows/ci-shadow.yml';
const LINUX = '.github/workflows/ci-shadow-linux.yml';
const MAC_JOB = 'shadow (self-hosted macOS)';
// Only the compatibility pair awards Linux green. Matrix jobs can veto it early.
const COMPAT = ['check (shard 1/2)', 'check (shard 2/2)'];
export const MATRIX = Array.from({ length: 6 }, (_, i) => `check (shard ${i + 1}/6)`);
const SHARDS = [...MATRIX, ...COMPAT];
const red = job => ['failure', 'cancelled', 'timed_out'].includes(job.conclusion);
const isLane = path => path === MAC || path === LINUX;
const relevant = (path, name) => path === MAC ? name === MAC_JOB : path === LINUX && SHARDS.includes(name);
const validId = n => Number.isSafeInteger(n) && n > 0;
// Keep the lane inventory explicit. Only the tests read workflow YAML.
const LANE_SCRIPTS = new Set([
  'scripts/check-function-privileges.sh',
  'scripts/check-pr-rules.mjs',
  'scripts/ci-mac-runner-disk.sh',
  'scripts/ci-pr-context.mjs',
  'scripts/ci-rls-shards.sh',
  'scripts/ci-shard-rls.mjs',
  'scripts/run-e2e.ts',
  'scripts/run-test-lists.mjs',
]);
const isCI = path => path.startsWith('.github/workflows/') || path.startsWith('.github/actions/')
  || path.startsWith('ci/') || path.startsWith('scripts/merge-gate')
  || /^scripts\/ci-[^/]*$/.test(path) || LANE_SCRIPTS.has(path);

// Run IDs order distinct runs. Attempt numbers only order retries of the SAME run.
// GitHub can rerun a subset of jobs. Keep the latest evidence for each job.
function newer(a, b) {
  return a.run_id - b.run_id || a.run_attempt - b.run_attempt || (a.id ?? 0) - (b.id ?? 0);
}

// Input is scoped to one head SHA by the adapter. Each job carries its parent
// workflow's path and html_url, plus its own run_id, run_attempt and conclusion.
export function decide(jobs, { workflowChanged = false, ciChanged = false } = {}) {
  if (workflowChanged || ciChanged) {
    return { state: 'failure', description: 'CI/gate files changed in PR, approval required' };
  }
  const latest = new Map();
  for (const job of jobs) {
    if (!relevant(job.path, job.name)) continue;
    const previous = latest.get(job.name);
    if (!previous || newer(job, previous) > 0) latest.set(job.name, job);
  }
  const mac = latest.get(MAC_JOB);
  const linuxJobs = SHARDS.map(name => latest.get(name)).filter(Boolean);
  const newestRun = Math.max(...linuxJobs.map(j => j.run_id).filter(validId));
  const linux = linuxJobs.filter(j => j.run_id === newestRun);
  const selected = mac ? [mac, ...linux] : linux;
  const failed = selected.find(red);
  const running = j => j.conclusion === null;
  const macGreen = mac?.conclusion === 'success';
  // A partial retry may carry a success from an earlier attempt of the same run.
  const [one, two] = COMPAT.map(name => linux.find(j => j.name === name));
  const linuxGreen = one?.conclusion === 'success' && two?.conclusion === 'success';
  const green = macGreen ? mac : linuxGreen ? one : undefined;
  const target = failed ?? green ?? selected.find(running) ?? selected[0];

  function label(green, jobs) {
    if (jobs.some(red)) return 'failed';
    if (green) return 'green';
    return jobs.some(running) ? 'running' : 'absent';
  }
  return {
    state: failed ? 'failure' : green ? 'success' : 'pending',
    description: `Mac ${label(macGreen, mac ? [mac] : [])}, Linux ${label(linuxGreen, linux)}`,
    target_url: target?.html_url,
  };
}

class EvidenceError extends Error {}
class ApiError extends Error {
  name = 'ApiError';
}

// Keep requests on the repository API. Never follow a link supplied by a run.
async function list(request, path, field, params = {}) {
  const items = [];
  for (let page = 1; ; page++) {
    const query = new URLSearchParams({ ...params, per_page: 100, page });
    const data = await request(`${path}?${query}`);
    const batch = field ? data[field] : data;
    if (!Array.isArray(batch)) throw new EvidenceError('Invalid GitHub list');
    items.push(...batch);
    if (field) {
      // Filtered workflow searches are capped at 1,000 results.
      if (!Number.isSafeInteger(data.total_count) || (field === 'workflow_runs' && data.total_count > 1000)) {
        throw new EvidenceError('Cannot enumerate all CI results');
      }
      if (items.length === data.total_count) return items;
      if (!batch.length || items.length > data.total_count) throw new EvidenceError('Incomplete GitHub list');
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
      throw new EvidenceError('Completed lane is missing from the run list');
    }
  }
  // A newer run supersedes every job in an older run of that lane.
  const jobs = [];
  let linuxRunning = false;
  for (const run of lanes) {
    if (lanes.some(other => other.path === run.path && other.id > run.id)) continue;
    if (!validId(run.id) || !validId(run.run_attempt)) throw new EvidenceError('Invalid run identity');
    const rows = await list(request, `/actions/runs/${run.id}/jobs`, 'jobs', { filter: 'all' });
    // The run summary is a consistency check only. It cannot award a pass.
    if (run.conclusion === 'failure' && !rows.some(j =>
      j.run_attempt === run.run_attempt && red(j))) {
      throw new EvidenceError('Incomplete job list for failed run');
    }
    const matching = rows.filter(job => relevant(run.path, job.name));
    for (const job of matching) {
      if (job.run_id !== run.id || !validId(job.run_attempt) || job.run_attempt > run.run_attempt
          || job.head_sha !== sha || job.conclusion === undefined) {
        throw new EvidenceError('Inconsistent job evidence');
      }
      if (run.path === LINUX && job.run_attempt === run.run_attempt && MATRIX.includes(job.name)
          && job.status === 'in_progress' && job.conclusion === null) linuxRunning = true;
      jobs.push({ ...job, path: run.path, html_url: run.html_url });
    }
    // Queued runs and skipped matrices may have no named jobs yet. Represent
    // that attempt explicitly so it cannot inherit a previous pair of greens.
    // For partial reruns, retain the actual per-job history above.
    const newAttempt = !matching.some(job => job.run_attempt === run.run_attempt);
    if (newAttempt) {
      for (const name of run.path === MAC ? [MAC_JOB] : SHARDS) {
        jobs.push({ name, path: run.path, run_id: run.id, run_attempt: run.run_attempt,
          html_url: run.html_url, conclusion: run.status === 'completed' ? 'skipped' : null });
      }
    }
  }
  return { jobs, linuxRunning };
}

function current(pr, repo, sha) {
  return pr.state === 'open' && pr.base?.ref === 'main' && pr.head?.repo?.full_name === repo && pr.head.sha === sha;
}

async function readDiff(request, path) {
  const files = await list(request, `${path}/files`);
  // Check both ends of a rename, including moves out of protected paths.
  const paths = files.flatMap(({ filename, previous_filename, status }) => {
    if (typeof filename !== 'string' || !filename || (status === 'renamed' &&
        (typeof previous_filename !== 'string' || !previous_filename))) {
      throw new EvidenceError('Inconsistent PR file list');
    }
    return previous_filename ? [filename, previous_filename] : [filename];
  });
  return { ciChanged: paths.some(isCI), count: files.length };
}

export function reconcile(input) {
  return watch(input);
}

// Completion events reconcile either lane. Only an active matrix needs polling
// between events, including while a green Mac status is already posted.
// An API error must fail the workflow run without posting a replacement status.
export async function watch({ eventName, event, repo, runId, request: api }, wait, now = Date.now) {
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
  // Embedded PRs are summaries. Verify the exact open head and repository via
  // the numbered endpoint before trusting a diff, without scanning open PRs.
  const ref = run ? run.pull_requests?.find(p => validId(p.number)
    && (!p.head?.sha || p.head.sha === sha) && (!p.base?.ref || p.base.ref === 'main')) : pr;
  if (!validId(ref?.number)) return;
  const path = `/pulls/${ref.number}`;
  const gateUrl = `https://github.com/${repo}/actions/runs/${runId}`;
  async function request(path, body) {
    try {
      return await api(path, body);
    } catch (error) {
      // Keep response bodies, URLs and exception text out of the job log.
      const status = Number.isInteger(error?.status) ? ' HTTP ' + error.status : '';
      throw new ApiError(`Merge gate API ${body ? 'write' : 'read'} failed for ${sha}${status}`);
    }
  }
  const post = result => request(`/statuses/${sha}`, {
    context: 'condola/merge-gate', ...result, target_url: result.target_url ?? gateUrl,
  });

  const deadline = now() + 30 * 60_000;
  const interval = 90_000;
  let last;
  try {
    const initial = pr ?? await request(path);
    if (!current(initial, repo, sha)) return;
    const { ciChanged, count } = await readDiff(request, path);
    do {
      const { jobs, linuxRunning } = ciChanged ? { jobs: [] } : await readJobs(request, repo, sha, run);
      const result = decide(jobs, { ciChanged });
      const key = JSON.stringify(result);
      if (key !== last) {
        // Reuse the file inventory only for the same base/head. GitHub caps
        // /files at 3,000 entries, so check the count before every write.
        const fresh = await request(path);
        if (!current(fresh, repo, sha)) return;
        if (fresh.base.sha !== initial.base.sha || fresh.changed_files !== count) {
          throw new EvidenceError('PR diff changed or was truncated');
        }
        await post(result);
        last = key;
      }
      if (!wait || !run || !linuxRunning || result.state === 'failure' || now() + interval > deadline) return result;
      await wait(interval);
    } while (now() < deadline);
  } catch (error) {
    // Contradictory evidence must still fail closed. Transport errors carry no
    // verdict and must never replace an existing status with a failure.
    if (error instanceof EvidenceError) {
      await post({ state: 'failure', description: 'Inconsistent CI evidence, re-run Merge gate workflow' });
    }
    throw error;
  }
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
    if (!res.ok) throw Object.assign(new Error('GitHub API error'), { status: res.status });
    return res.json();
  }
  await watch({ eventName, event, repo, runId, request }, ms => new Promise(resolve => setTimeout(resolve, ms)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    console.error(`${error.name}: ${error.message}`);
    process.exitCode = 1;
  }
}
