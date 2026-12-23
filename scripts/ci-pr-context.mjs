#!/usr/bin/env node
// Lauren 6-W: the PR context for `npm run gate:pr` in CI (hosted ci.yml and the
// Mac shadow ci-shadow.yml), so both run the same gate entry point.
//
//   node scripts/ci-pr-context.mjs <out-dir>
//
// Writes <out-dir>/body.md (PR body), <out-dir>/title (PR title) and
// <out-dir>/base (the base commit for check-pr-rules), then prints one summary
// line. Exits non-zero, writing nothing, when no PR can be tied to HEAD.
//
// Which PR (all looked up in the GitHub API, so a re-run sees the PR's current
// title and body, and no commit subject is trusted):
//   - pull_request: the event's PR number, re-read from /pulls/N. Base = HEAD^1
//     (the checked-out merge commit's first parent, i.e. the base branch).
//   - push: the PR associated with HEAD (/commits/HEAD/pulls) that was merged
//     with merge_commit_sha == HEAD (merge, squash and rebase merges, any
//     subject). Base = the event's `before`, the branch tip before this push,
//     so a rebase merge of several commits is checked as a whole (Codex 6-W r2).
//   - workflow_dispatch on the default branch: the same PR, but only when HEAD
//     is a two-parent merge commit (base HEAD^1); a squash or rebase commit has
//     no recorded "before", so the run fails with a message instead of guessing.
//   - workflow_dispatch on another branch: the PR associated with HEAD whose head
//     branch is the dispatched branch (open first, so a branch that merged
//     another PR into itself still gets its own PR; a re-run after the branch
//     moved on still finds it). Base = origin/<PR base branch>.
//     Without such a PR, a HEAD that is already on the default branch (a release
//     tag, or a branch made at an older merge) is handled like a dispatch on
//     the default branch: the PR merged as HEAD, base HEAD^1. GitHub runs the
//     tag's own copy of this file, so tags made before 2026-12-23 still fail.
//   - anything else (e.g. a direct push that no PR merged): an error. The PR
//     rules (R2 Spec-Change, R4 Verification) need a PR body.
//
// For push and default-branch dispatch, an empty commit-to-PR association is
// retried with up to 580s of backoff, then falls back to searching up to three
// pages of recently updated closed PRs targeting the default branch.
// CI_PR_CONTEXT_RETRY_DELAYS_MS overrides the backoff with comma-separated
// milliseconds (e.g. "0" for CLI tests).
//
// API reads use $GH_API_TOKEN when set (the workflow's read-only token) and
// retry without it on 401/403 (the repository was public; it is private since 2026-11-23). Nothing is written
// to the API; the token is never printed.
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export class ContextError extends Error {}

export const RETRY_DELAYS_MS = Object.freeze([10000, 20000, 40000, 60000, 90000, 120000, 120000, 120000]);
export const FALLBACK_MAX_PAGES = 3;

export function parseRetryDelaysEnv(value) {
  if (typeof value !== 'string') return null;
  const items = value.split(',').map(item => item.trim());
  if (items.some(item => item === '')) return null;
  const delays = items.map(Number);
  return delays.every(delay => Number.isFinite(delay) && delay >= 0) ? delays : null;
}

const pick = (pr, base, how) => ({ number: pr.number, title: pr.title || '', body: pr.body || '', base, how });

// Pure resolution, with every input injected (tests stub them).
// io: { eventName, event, headSha, firstParent, parentCount, onDefaultBranch?, branch, repo, getJson(urlPath), sleep?(ms), retryDelaysMs? }
export async function resolveContext(io) {
  const { eventName, event } = io;
  const needParent = () => { if (!io.firstParent) throw new ContextError('HEAD has no first parent (checkout needs fetch-depth: 0)'); return io.firstParent; };
  if (eventName === 'pull_request') {
    const n = event && event.pull_request && event.pull_request.number;
    if (!n) throw new ContextError('pull_request event without pull_request data');
    const pr = await io.getJson(`/repos/${io.repo}/pulls/${n}`);
    if (!pr || pr.number !== n) throw new ContextError(`PR #${n} not found`);
    return pick(pr, needParent(), 'pull_request event, current PR text');
  }
  if (eventName !== 'push' && eventName !== 'workflow_dispatch') {
    throw new ContextError(`unsupported event ${eventName}`);
  }
  const assocPath = `/repos/${io.repo}/commits/${io.headSha}/pulls`;
  let list = await io.getJson(assocPath);
  let prs = Array.isArray(list) ? list.filter(Boolean) : [];
  const defaultBranch = (event && event.repository && event.repository.default_branch) || 'main';
  const sha = io.headSha.slice(0, 12);
  if (eventName === 'workflow_dispatch' && io.branch && io.branch !== defaultBranch) {
    const own = prs.filter(pr => pr.head && pr.head.ref === io.branch);
    const open = own.filter(pr => pr.state === 'open');
    const chosen = open.length ? open : own;
    if (chosen.length || !io.onDefaultBranch) {
      if (chosen.length !== 1) {
        throw new ContextError(`expected one PR with head branch ${io.branch} containing ${sha}, found ${chosen.length}${open.length ? ' open' : ''}`);
      }
      const pr = chosen[0];
      if (!pr.base || !pr.base.ref) throw new ContextError(`PR #${pr.number} has no base branch`);
      return pick(pr, `origin/${pr.base.ref}`, `PR for branch ${io.branch}`);
    }
  }

  // GitHub can return HTTP 200 with an empty association list for several
  // minutes after a merge. Retry only an actually empty list, not a non-empty
  // list without a matching PR or an HTTP error from getJson.
  const isEmptyList = value => Array.isArray(value) && value.length === 0;
  if (isEmptyList(list)) {
    const sleep = io.sleep ?? (ms => new Promise(r => setTimeout(r, ms)));
    for (const delay of io.retryDelaysMs ?? RETRY_DELAYS_MS) {
      await sleep(delay);
      list = await io.getJson(assocPath);
      if (!isEmptyList(list)) break;
    }
    prs = Array.isArray(list) ? list.filter(Boolean) : [];

    // If the association is still empty, look for PRs merged as HEAD in
    // recently updated closed PRs targeting the default branch.
    if (isEmptyList(list)) {
      const matches = [];
      try {
        for (let page = 1; page <= FALLBACK_MAX_PAGES; page++) {
          const closed = await io.getJson(`/repos/${io.repo}/pulls?state=closed&base=${encodeURIComponent(defaultBranch)}&sort=updated&direction=desc&per_page=100&page=${page}`);
          if (!Array.isArray(closed)) break;
          matches.push(...closed.filter(pr => pr && pr.merged_at && pr.merge_commit_sha === io.headSha));
          if (closed.length < 100) break;
        }
        prs = matches;
      } catch {
        // An unavailable fallback must not replace the original context error.
        prs = [];
      }
    }
  }

  const merged = prs.filter(pr => pr.merged_at && pr.merge_commit_sha === io.headSha);
  if (merged.length !== 1) {
    throw new ContextError(`${eventName} of ${sha}: expected one PR merged as this commit, found ${merged.length}; the PR rules need a PR body`);
  }
  const pr = merged[0];
  if (eventName === 'push') {
    const before = event && event.before;
    if (typeof before !== 'string' || !/^[0-9a-f]{40}$/.test(before) || /^0+$/.test(before)) {
      throw new ContextError(`push of ${sha}: the event has no usable "before" commit to diff the whole push against`);
    }
    return pick(pr, before, `PR #${pr.number} merged as HEAD; base = push before`);
  }
  if (io.parentCount !== 2) {
    throw new ContextError(`workflow_dispatch of ${sha} on ${defaultBranch}: HEAD is not a two-parent merge commit (PR #${pr.number} was squash- or rebase-merged), so the PR's base cannot be derived; use the push run of that merge`);
  }
  return pick(pr, needParent(), `PR #${pr.number} merged as HEAD (merge commit)`);
}

// A just-pushed commit can briefly answer 422 on /commits/<sha>/pulls; 422 and
// 5xx are retried a few times before failing.
export function makeGetJson({ token, fetchImpl = globalThis.fetch, apiUrl = 'https://api.github.com', retries = 3, delayMs = 3000 }) {
  return async urlPath => {
    const call = auth => fetchImpl(`${apiUrl}${urlPath}`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'condola-ci-pr-context', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
    });
    let res;
    for (let attempt = 0; ; attempt++) {
      res = await call(token);
      if (token && (res.status === 401 || res.status === 403)) res = await call(null);
      if (res.ok || !(res.status === 422 || res.status >= 500) || attempt >= retries) break;
      await new Promise(r => setTimeout(r, delayMs));
    }
    if (!res.ok) throw new ContextError(`GitHub API ${urlPath.split('?')[0]}: HTTP ${res.status}`);
    return res.json();
  };
}

function git(args) {
  try { return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; }
}

function isAncestor(a, b) {
  try { execFileSync('git', ['merge-base', '--is-ancestor', a, b], { stdio: 'ignore' }); return true; } catch { return false; }
}

async function main() {
  const out = process.argv[2];
  if (!out) { process.stderr.write('usage: node scripts/ci-pr-context.mjs <out-dir>\n'); process.exit(2); }
  const eventName = process.env.GITHUB_EVENT_NAME || '';
  let event = null;
  if (process.env.GITHUB_EVENT_PATH) {
    try { event = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')); } catch { event = null; }
  }
  const defaultBranch = event?.repository?.default_branch || 'main';
  const io = {
    eventName,
    event,
    headSha: git(['rev-parse', 'HEAD']),
    firstParent: git(['rev-parse', '--verify', '--quiet', 'HEAD^1']),
    parentCount: Math.max(0, git(['rev-list', '--parents', '-n', '1', 'HEAD']).split(/\s+/).filter(Boolean).length - 1),
    onDefaultBranch: isAncestor('HEAD', `refs/remotes/origin/${defaultBranch}`),
    branch: process.env.GITHUB_REF_NAME || '',
    repo: process.env.GITHUB_REPOSITORY || '',
    getJson: makeGetJson({ token: process.env.GH_API_TOKEN || '', apiUrl: process.env.GITHUB_API_URL || 'https://api.github.com' }),
    retryDelaysMs: parseRetryDelaysEnv(process.env.CI_PR_CONTEXT_RETRY_DELAYS_MS) ?? RETRY_DELAYS_MS,
  };
  try {
    const ctx = await resolveContext(io);
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'body.md'), ctx.body);
    fs.writeFileSync(path.join(out, 'title'), ctx.title);
    fs.writeFileSync(path.join(out, 'base'), ctx.base);
    process.stdout.write(`ci-pr-context: ${eventName} → PR #${ctx.number} (${ctx.how}); base ${ctx.base}; body ${Buffer.byteLength(ctx.body)} bytes\n`);
  } catch (e) {
    process.stderr.write(`ci-pr-context: ${e instanceof ContextError ? e.message : `error: ${e && e.message ? e.message : e}`}\n`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
