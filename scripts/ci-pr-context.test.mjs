// Lauren 6-W: scripts/ci-pr-context.mjs ties a CI run to its PR so `npm run gate:pr` gets the PR body and title,
// the same way in hosted CI (pull_request, push) and in the Mac shadow (push to main, workflow_dispatch).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { ContextError, FALLBACK_MAX_PAGES, RETRY_DELAYS_MS, makeGetJson, parseRetryDelaysEnv, resolveContext } from "./ci-pr-context.mjs";

const HEAD = "a".repeat(40), PARENT = "b".repeat(40), REPO = "ronshih0130/Condola-app";
const assoc = `/repos/${REPO}/commits/${HEAD}/pulls`;
const fallback = (page, branch = "main") => `/repos/${REPO}/pulls?state=closed&base=${encodeURIComponent(branch)}&sort=updated&direction=desc&per_page=100&page=${page}`;
const pr = (n, over = {}) => ({ number: n, state: "open", title: `PR ${n}`, body: `## Verification\nbody ${n}`, merged_at: null,
  merge_commit_sha: null, head: { ref: `feat/${n}`, sha: HEAD }, base: { ref: "main" }, ...over });
const mergedAs = (n, sha = HEAD, over = {}) => pr(n, { state: "closed", merged_at: "2026-11-20T00:00:00Z", merge_commit_sha: sha, ...over });
function io(over = {}) {
  const calls = [];
  const sleeps = [];
  const api = over.api ?? {};
  return {
    calls,
    sleeps,
    eventName: "push", event: { repository: { default_branch: "main" } }, headSha: HEAD, firstParent: PARENT, branch: "main", repo: REPO,
    sleep: async ms => { sleeps.push(ms); },
    getJson: async p => {
      calls.push(p);
      if (!(p in api)) throw new ContextError(`GitHub API ${p}: HTTP 404`);
      return typeof api[p] === "function" ? api[p]() : api[p];
    },
    ...over,
  };
}

test("parseRetryDelaysEnv: accepts finite non-negative delays and rejects the entire invalid override", () => {
  assert.deepEqual(parseRetryDelaysEnv("0"), [0]);
  assert.deepEqual(parseRetryDelaysEnv("0,5"), [0, 5]);
  assert.deepEqual(parseRetryDelaysEnv(" 1 , 2 "), [1, 2]);
  for (const value of [undefined, "", " ", "abc", "10s", "-1", "1,,2", "1, ,2", "1,", ",1", "NaN", "Infinity", "1e309", "0,abc"]) {
    assert.equal(parseRetryDelaysEnv(value), null, String(value));
    assert.equal(parseRetryDelaysEnv(value) ?? RETRY_DELAYS_MS, RETRY_DELAYS_MS);
  }
});

test("pull_request: the PR is re-read from the API, so a re-run after a body fix sees the current body (Codex 6-W r1 BLOCKING 3)", async () => {
  const x = io({ eventName: "pull_request", event: { pull_request: { number: 7, title: "old", body: "stale body without Verification" } },
    api: { [`/repos/${REPO}/pulls/7`]: pr(7, { title: "fix(x): y", body: "## Verification\nfixed" }) } });
  assert.deepEqual(await resolveContext(x), { number: 7, title: "fix(x): y", body: "## Verification\nfixed", base: PARENT, how: "pull_request event, current PR text" });
  assert.deepEqual(x.calls, [`/repos/${REPO}/pulls/7`]);
  assert.deepEqual(x.sleeps, []);
  // a null body is an empty body (R4 then fails in gate:pr, as it should)
  assert.equal((await resolveContext(io({ eventName: "pull_request", event: { pull_request: { number: 8 } }, api: { [`/repos/${REPO}/pulls/8`]: pr(8, { body: null }) } }))).body, "");
  await assert.rejects(() => resolveContext(io({ eventName: "pull_request", event: {} })), /without pull_request data/);
  await assert.rejects(() => resolveContext(io({ eventName: "pull_request", event: { pull_request: { number: 9 } } })), /HTTP 404/);
  await assert.rejects(() => resolveContext(io({ eventName: "pull_request", firstParent: "", event: { pull_request: { number: 7 } }, api: { [`/repos/${REPO}/pulls/7`]: pr(7) } })), /fetch-depth: 0/);
});

test("push: the PR merged as HEAD, for merge, squash, rebase and custom subjects; base is the push's before (Codex 6-W r1 BLOCKING 1, r2)", async () => {
  const BEFORE = "c".repeat(40);
  // the association list also holds the PR whose branch contained HEAD before; only the one merged as HEAD counts
  const x = io({ event: { before: BEFORE, repository: { default_branch: "main" } },
    api: { [assoc]: [pr(300, { state: "closed", merged_at: "2026-11-19T00:00:00Z", merge_commit_sha: "d".repeat(40) }), mergedAs(301)] } });
  assert.deepEqual(await resolveContext(x), { number: 301, title: "PR 301", body: "## Verification\nbody 301", base: BEFORE, how: "PR #301 merged as HEAD; base = push before" });
  assert.deepEqual(x.calls, [assoc]);
  for (const before of [undefined, "0".repeat(40), "short"]) {
    await assert.rejects(() => resolveContext(io({ event: { before }, api: { [assoc]: [mergedAs(301)] } })), /no usable "before" commit/, String(before));
  }
  // no PR merged as HEAD (a direct push), or two: fail, the PR rules need a PR body
  await assert.rejects(() => resolveContext(io({ event: { before: BEFORE }, api: { [assoc]: [] } })), /push of a{12}: expected one PR merged as this commit, found 0/);
  await assert.rejects(() => resolveContext(io({ event: { before: BEFORE }, api: { [assoc]: [pr(302)] } })), /found 0/);
  await assert.rejects(() => resolveContext(io({ event: { before: BEFORE }, api: { [assoc]: [mergedAs(303), mergedAs(304)] } })), /found 2/);
  await assert.rejects(() => resolveContext(io({ eventName: "schedule" })), /unsupported event schedule/);
});

test("push: an initially empty commit-to-PR association clears after two retries", async () => {
  const BEFORE = "c".repeat(40);
  let n = 0;
  const x = io({
    event: { before: BEFORE, repository: { default_branch: "main" } },
    api: { [assoc]: () => (++n <= 2 ? [] : [mergedAs(410)]) },
  });
  assert.deepEqual(await resolveContext(x), {
    number: 410, title: "PR 410", body: "## Verification\nbody 410",
    base: BEFORE, how: "PR #410 merged as HEAD; base = push before",
  });
  assert.deepEqual(x.sleeps, RETRY_DELAYS_MS.slice(0, 2));
  assert.deepEqual(x.calls, [assoc, assoc, assoc]);
});

test("push: exhausted association retries fall back to recently updated closed PRs", async () => {
  const BEFORE = "c".repeat(40);
  const x = io({
    event: { before: BEFORE, repository: { default_branch: "main" } },
    api: {
      [assoc]: [],
      [fallback(1)]: [pr(1), mergedAs(410), mergedAs(409, "d".repeat(40))],
    },
  });
  assert.deepEqual(await resolveContext(x), {
    number: 410, title: "PR 410", body: "## Verification\nbody 410",
    base: BEFORE, how: "PR #410 merged as HEAD; base = push before",
  });
  assert.deepEqual(x.sleeps, RETRY_DELAYS_MS);
  assert.equal(x.sleeps.length, RETRY_DELAYS_MS.length);
  assert.ok(x.sleeps.reduce((sum, ms) => sum + ms, 0) <= 600000);
  assert.deepEqual(x.calls, [
    ...Array(RETRY_DELAYS_MS.length + 1).fill(assoc),
    `/repos/${REPO}/pulls?state=closed&base=main&sort=updated&direction=desc&per_page=100&page=1`,
  ]);
});

test("push: fallback searches a second page after a full first page", async () => {
  const BEFORE = "c".repeat(40);
  const fullPage = Array.from({ length: 100 }, (_, i) => mergedAs(i + 1, "d".repeat(40)));
  const x = io({
    event: { before: BEFORE },
    api: {
      [assoc]: [],
      [fallback(1)]: fullPage,
      [fallback(2)]: [mergedAs(410)],
    },
  });
  assert.equal((await resolveContext(x)).number, 410);
  assert.deepEqual(x.sleeps, RETRY_DELAYS_MS);
  assert.deepEqual(x.calls, [
    ...Array(RETRY_DELAYS_MS.length + 1).fill(assoc),
    fallback(1), fallback(2),
  ]);
});

test("push: fallback searches at most three pages, even if page four contains a match", async () => {
  const BEFORE = "c".repeat(40);
  const fullPage = start => Array.from({ length: 100 }, (_, i) => mergedAs(start + i, "d".repeat(40)));
  const x = io({
    event: { before: BEFORE },
    api: {
      [assoc]: [],
      [fallback(1)]: fullPage(1),
      [fallback(2)]: fullPage(101),
      [fallback(3)]: fullPage(201),
      [fallback(4)]: [mergedAs(410)],
    },
  });
  assert.equal(FALLBACK_MAX_PAGES, 3);
  await assert.rejects(() => resolveContext(x), {
    name: "Error",
    message: "push of aaaaaaaaaaaa: expected one PR merged as this commit, found 0; the PR rules need a PR body",
  });
  assert.deepEqual(x.sleeps, RETRY_DELAYS_MS);
  assert.deepEqual(x.calls, [
    ...Array(RETRY_DELAYS_MS.length + 1).fill(assoc),
    fallback(1), fallback(2), fallback(3),
  ]);
});

test("push: an empty fallback preserves the exact original context error and stops paging", async () => {
  const x = io({
    event: { before: "c".repeat(40) },
    api: { [assoc]: [], [fallback(1)]: [] },
  });
  await assert.rejects(() => resolveContext(x), {
    name: "Error",
    message: "push of aaaaaaaaaaaa: expected one PR merged as this commit, found 0; the PR rules need a PR body",
  });
  assert.deepEqual(x.sleeps, RETRY_DELAYS_MS);
  assert.deepEqual(x.calls, [
    ...Array(RETRY_DELAYS_MS.length + 1).fill(assoc),
    fallback(1),
  ]);
});

test("push: fallback with two matching PRs preserves the strict exactly-one requirement", async () => {
  const x = io({
    event: { before: "c".repeat(40) },
    api: { [assoc]: [], [fallback(1)]: [mergedAs(410), mergedAs(411)] },
  });
  await assert.rejects(() => resolveContext(x), {
    name: "Error",
    message: "push of aaaaaaaaaaaa: expected one PR merged as this commit, found 2; the PR rules need a PR body",
  });
  assert.deepEqual(x.calls, [
    ...Array(RETRY_DELAYS_MS.length + 1).fill(assoc),
    fallback(1),
  ]);
});

test("push: fallback checks subsequent pages for additional matches before accepting a PR", async () => {
  const fullPage = [
    mergedAs(410),
    ...Array.from({ length: 99 }, (_, i) => mergedAs(i + 1, "d".repeat(40))),
  ];
  const x = io({
    event: { before: "c".repeat(40) },
    api: {
      [assoc]: [],
      [fallback(1)]: fullPage,
      [fallback(2)]: [mergedAs(411)],
    },
  });
  await assert.rejects(() => resolveContext(x), {
    name: "Error",
    message: "push of aaaaaaaaaaaa: expected one PR merged as this commit, found 2; the PR rules need a PR body",
  });
  assert.deepEqual(x.calls, [
    ...Array(RETRY_DELAYS_MS.length + 1).fill(assoc),
    fallback(1), fallback(2),
  ]);
});

test("push: fallback API errors are swallowed and preserve the original found-0 error", async () => {
  const x = io({
    event: { before: "c".repeat(40) },
    api: {
      [assoc]: [],
      [fallback(1)]: () => { throw new ContextError("GitHub API /pulls: HTTP 503"); },
    },
  });
  await assert.rejects(() => resolveContext(x), {
    name: "Error",
    message: "push of aaaaaaaaaaaa: expected one PR merged as this commit, found 0; the PR rules need a PR body",
  });
  assert.deepEqual(x.sleeps, RETRY_DELAYS_MS);
  assert.deepEqual(x.calls, [
    ...Array(RETRY_DELAYS_MS.length + 1).fill(assoc),
    fallback(1),
  ]);
});

test("push: a fallback failure on a later page discards partial matches", async () => {
  const fullPage = [
    mergedAs(410),
    ...Array.from({ length: 99 }, (_, i) => mergedAs(i + 1, "d".repeat(40))),
  ];
  const x = io({
    event: { before: "c".repeat(40) },
    api: { [assoc]: [], [fallback(1)]: fullPage },
  });
  // Page two is unavailable: the io helper throws a ContextError 404.
  await assert.rejects(() => resolveContext(x), {
    name: "Error",
    message: "push of aaaaaaaaaaaa: expected one PR merged as this commit, found 0; the PR rules need a PR body",
  });
  assert.deepEqual(x.calls, [
    ...Array(RETRY_DELAYS_MS.length + 1).fill(assoc),
    fallback(1), fallback(2),
  ]);
});

test("push: an initially non-empty association without a matching merge is not retried", async () => {
  for (const list of [[pr(410)], [mergedAs(410, "d".repeat(40))], [null]]) {
    const x = io({
      event: { before: "c".repeat(40) },
      api: { [assoc]: list, [fallback(1)]: [mergedAs(411)] },
    });
    await assert.rejects(() => resolveContext(x), {
      name: "Error",
      message: "push of aaaaaaaaaaaa: expected one PR merged as this commit, found 0; the PR rules need a PR body",
    });
    assert.deepEqual(x.sleeps, []);
    assert.deepEqual(x.calls, [assoc]);
  }
});

test("push: retries stop at the first non-empty association even if it has no matching merge", async () => {
  let n = 0;
  const x = io({
    event: { before: "c".repeat(40) },
    api: {
      [assoc]: () => (++n === 1 ? [] : [pr(410)]),
      [fallback(1)]: [mergedAs(411)],
    },
  });
  await assert.rejects(() => resolveContext(x), {
    name: "Error",
    message: "push of aaaaaaaaaaaa: expected one PR merged as this commit, found 0; the PR rules need a PR body",
  });
  assert.deepEqual(x.sleeps, RETRY_DELAYS_MS.slice(0, 1));
  assert.deepEqual(x.calls, [assoc, assoc]);
});

test("push: association HTTP errors propagate without extra retries or fallback", async () => {
  const error = new ContextError(`GitHub API ${assoc}: HTTP 503`);
  const x = io({
    api: {
      [assoc]: () => { throw error; },
      [fallback(1)]: [mergedAs(410)],
    },
  });
  await assert.rejects(() => resolveContext(x), e => e === error);
  assert.deepEqual(x.sleeps, []);
  assert.deepEqual(x.calls, [assoc]);

  // HTTP errors during an empty-list retry must propagate too.
  let n = 0;
  const y = io({
    api: {
      [assoc]: () => {
        if (++n === 1) return [];
        throw error;
      },
      [fallback(1)]: [mergedAs(410)],
    },
  });
  await assert.rejects(() => resolveContext(y), e => e === error);
  assert.deepEqual(y.sleeps, RETRY_DELAYS_MS.slice(0, 1));
  assert.deepEqual(y.calls, [assoc, assoc]);
});

test("push: the retry schedule can be overridden through io", async () => {
  const retryDelaysMs = [0, 5];
  const x = io({
    retryDelaysMs,
    event: { before: "c".repeat(40) },
    api: { [assoc]: [], [fallback(1)]: [mergedAs(410)] },
  });
  assert.equal((await resolveContext(x)).number, 410);
  assert.deepEqual(x.sleeps, retryDelaysMs);
  assert.deepEqual(x.calls, [assoc, assoc, assoc, fallback(1)]);
});

test("dispatch on the default branch: only a two-parent merge commit (base HEAD^1); a squash or rebase commit fails with a message", async () => {
  const x = io({ eventName: "workflow_dispatch", parentCount: 2, api: { [assoc]: [mergedAs(305)] } });
  assert.deepEqual(await resolveContext(x), { number: 305, title: "PR 305", body: "## Verification\nbody 305", base: PARENT, how: "PR #305 merged as HEAD (merge commit)" });
  for (const parentCount of [1, 0, undefined]) {
    await assert.rejects(() => resolveContext(io({ eventName: "workflow_dispatch", parentCount, api: { [assoc]: [mergedAs(305)] } })),
      /HEAD is not a two-parent merge commit \(PR #305 was squash- or rebase-merged\)/);
  }
  // the default branch is read from the event
  const dev = io({ eventName: "workflow_dispatch", parentCount: 2, branch: "dev", event: { repository: { default_branch: "dev" } }, api: { [assoc]: [mergedAs(306)] } });
  assert.equal((await resolveContext(dev)).number, 306);
});

test("dispatch on the default branch: retries an empty association and retains the original context shape", async () => {
  let n = 0;
  const x = io({
    eventName: "workflow_dispatch",
    parentCount: 2,
    api: { [assoc]: () => (++n === 1 ? [] : [mergedAs(410)]) },
  });
  assert.deepEqual(await resolveContext(x), {
    number: 410, title: "PR 410", body: "## Verification\nbody 410",
    base: PARENT, how: "PR #410 merged as HEAD (merge commit)",
  });
  assert.deepEqual(x.sleeps, RETRY_DELAYS_MS.slice(0, 1));
  assert.deepEqual(x.calls, [assoc, assoc]);
});

test("dispatch on the default branch: fallback uses the repository's configured default branch", async () => {
  const x = io({
    eventName: "workflow_dispatch",
    parentCount: 2,
    branch: "dev",
    event: { repository: { default_branch: "dev" } },
    api: { [assoc]: [], [fallback(1, "dev")]: [mergedAs(410)] },
  });
  assert.deepEqual(await resolveContext(x), {
    number: 410, title: "PR 410", body: "## Verification\nbody 410",
    base: PARENT, how: "PR #410 merged as HEAD (merge commit)",
  });
  assert.deepEqual(x.sleeps, RETRY_DELAYS_MS);
  assert.deepEqual(x.calls, [
    ...Array(RETRY_DELAYS_MS.length + 1).fill(assoc),
    fallback(1, "dev"),
  ]);
});

test("dispatch on the default branch: fallback does not bypass the two-parent requirement", async () => {
  const x = io({
    eventName: "workflow_dispatch",
    parentCount: 1,
    api: { [assoc]: [], [fallback(1)]: [mergedAs(410)] },
  });
  await assert.rejects(() => resolveContext(x),
    /HEAD is not a two-parent merge commit \(PR #410 was squash- or rebase-merged\)/);
});

test("push: fallback does not bypass the usable-before requirement", async () => {
  const x = io({
    event: { before: "0".repeat(40) },
    api: { [assoc]: [], [fallback(1)]: [mergedAs(410)] },
  });
  await assert.rejects(() => resolveContext(x), /no usable "before" commit/);
});

// Codex 6-W r2 BLOCKING: a two-commit rebase merge O -> A' (assertion change) -> B' (code). The push's before (O)
// makes check-pr-rules R2 see both commits; HEAD^1 (A') would hide A'.
test("a two-commit rebase push: R2 run on the resolved base sees the first commit's assertion change", async () => {
  const repo = mkdtempSync(join(tmpdir(), "ci-ctx-rebase-"));
  const g = (...a) => spawnSync("git", ["-C", repo, ...a], { encoding: "utf8" });
  g("init", "-q", "-b", "main"); g("config", "user.email", "t@example.com"); g("config", "user.name", "t");
  mkdirSync(join(repo, "scripts")); mkdirSync(join(repo, "src"));
  copyFileSync("scripts/check-pr-rules.mjs", join(repo, "scripts/check-pr-rules.mjs"));
  writeFileSync(join(repo, "src/a.test.ts"), "import assert from 'node:assert';\nassert.equal(1 + 1, 2);\n");
  writeFileSync(join(repo, "src/a.ts"), "export const a = 1;\n");
  g("add", "-A"); g("commit", "-qm", "O");
  const O = g("rev-parse", "HEAD").stdout.trim();
  writeFileSync(join(repo, "src/a.test.ts"), "import assert from 'node:assert';\nassert.equal(1 + 1, 3);\n");
  g("commit", "-qam", "A' (assertion change)");
  writeFileSync(join(repo, "src/a.ts"), "export const a = 2;\n");
  g("commit", "-qam", "B' (code)");
  const HEAD2 = g("rev-parse", "HEAD").stdout.trim(), A = g("rev-parse", "HEAD^1").stdout.trim();
  const ctx = await resolveContext(io({ headSha: HEAD2, firstParent: A, event: { before: O },
    api: { [`/repos/${REPO}/commits/${HEAD2}/pulls`]: [mergedAs(320, HEAD2)] } }));
  assert.equal(ctx.base, O);
  const r2 = base => spawnSync("node", ["scripts/check-pr-rules.mjs", "--r2-only", "--base", base, "--head", "HEAD", "--pr-body", ""], { cwd: repo, encoding: "utf8" });
  const seen = r2(ctx.base);
  assert.equal(seen.status, 1, seen.stdout + seen.stderr);
  assert.match(seen.stdout + seen.stderr, /R2 FAIL: 1 existing-test assertion change/);
  // the r2 defect, for contrast: HEAD^1 as base hides the change
  assert.equal(r2(A).status, 0);
});

test("dispatch on a branch: that branch's own PR, even when HEAD merged another PR into it or the branch moved on (Codex 6-W r1 BLOCKING 2, SHOULD 5)", async () => {
  // branch P merged PR Q into itself: HEAD is Q's merge commit, but the run is about P
  const q = mergedAs(310, HEAD, { head: { ref: "feat/q", sha: "e".repeat(40) }, base: { ref: "feat/p" } });
  const p = pr(311, { head: { ref: "feat/p", sha: HEAD } });
  let x = io({ eventName: "workflow_dispatch", branch: "feat/p", api: { [assoc]: [q, p] } });
  assert.deepEqual(await resolveContext(x), { number: 311, title: "PR 311", body: "## Verification\nbody 311", base: "origin/main", how: "PR for branch feat/p" });
  // a re-run after P moved on to a newer head still finds P (its head SHA is no longer HEAD)
  x = io({ eventName: "workflow_dispatch", branch: "feat/p", api: { [assoc]: [pr(311, { head: { ref: "feat/p", sha: "f".repeat(40) } })] } });
  assert.equal((await resolveContext(x)).number, 311);
  // after P was merged (closed), the re-run still uses P
  x = io({ eventName: "workflow_dispatch", branch: "feat/p", api: { [assoc]: [mergedAs(311, "9".repeat(40), { head: { ref: "feat/p", sha: HEAD } })] } });
  assert.equal((await resolveContext(x)).number, 311);
  // an open PR wins over an old closed PR from the same branch name
  x = io({ eventName: "workflow_dispatch", branch: "feat/p", api: { [assoc]: [pr(312, { state: "closed", head: { ref: "feat/p", sha: HEAD } }), p] } });
  assert.equal((await resolveContext(x)).number, 311);
  await assert.rejects(() => resolveContext(io({ eventName: "workflow_dispatch", branch: "feat/p", api: { [assoc]: [q] } })), /expected one PR with head branch feat\/p containing a{12}, found 0/);
  await assert.rejects(() => resolveContext(io({ eventName: "workflow_dispatch", branch: "feat/p", api: { [assoc]: [p, pr(313, { head: { ref: "feat/p", sha: HEAD } })] } })), /found 2 open/);
  // a push is never resolved by branch, only by the merged-as-HEAD rule
  await assert.rejects(() => resolveContext(io({ eventName: "push", branch: "feat/p", api: { [assoc]: [p] } })), /expected one PR merged as this commit/);
});

test("dispatch on a tag or branch without its own PR: a HEAD that is on the default branch uses the PR merged as HEAD", async () => {
  const release = { eventName: "workflow_dispatch", branch: "rel-20261224.6", onDefaultBranch: true, parentCount: 2 };
  // the association also lists a PR whose branch merely contains HEAD
  const x = io({ ...release, api: { [assoc]: [pr(320), mergedAs(321)] } });
  assert.deepEqual(await resolveContext(x), { number: 321, title: "PR 321", body: "## Verification\nbody 321", base: PARENT, how: "PR #321 merged as HEAD (merge commit)" });
  assert.deepEqual(x.calls, [assoc]);
  // a branch's own PR still wins, and two of them are still an error
  const own = n => pr(n, { head: { ref: "feat/p", sha: HEAD } });
  assert.equal((await resolveContext(io({ ...release, branch: "feat/p", api: { [assoc]: [mergedAs(321), own(322)] } }))).base, "origin/main");
  await assert.rejects(() => resolveContext(io({ ...release, branch: "feat/p", api: { [assoc]: [mergedAs(321), own(322), own(323)] } })), /found 2 open/);
  // not on the default branch, not merged as HEAD, or not a two-parent merge: no guess
  await assert.rejects(() => resolveContext(io({ ...release, onDefaultBranch: false, api: { [assoc]: [mergedAs(321)] } })), /expected one PR with head branch rel-20261224\.6/);
  await assert.rejects(() => resolveContext(io({ ...release, api: { [assoc]: [mergedAs(321, "d".repeat(40))] } })), /expected one PR merged as this commit, found 0/);
  await assert.rejects(() => resolveContext(io({ ...release, parentCount: 1, api: { [assoc]: [mergedAs(321)] } })), /not a two-parent merge commit/);
});

test("dispatch on another branch: an empty association does not trigger retries or fallback", async () => {
  const x = io({
    eventName: "workflow_dispatch",
    branch: "feat/p",
    api: {
      [assoc]: [],
      [fallback(1)]: [mergedAs(410)],
    },
  });
  await assert.rejects(() => resolveContext(x), {
    name: "Error",
    message: "expected one PR with head branch feat/p containing aaaaaaaaaaaa, found 0",
  });
  assert.deepEqual(x.sleeps, []);
  assert.deepEqual(x.calls, [assoc]);
});

test("API reads send the token when set, retry without it on 401/403, and fail on other errors", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    seen.push([url, init.headers.Authorization ?? null]);
    if (init.headers.Authorization) return { ok: false, status: 403 };
    return { ok: true, status: 200, json: async () => ({ number: 1 }) };
  };
  assert.deepEqual(await makeGetJson({ token: "t0k", fetchImpl })("/repos/a/b/pulls/1"), { number: 1 });
  assert.deepEqual(seen, [["https://api.github.com/repos/a/b/pulls/1", "Bearer t0k"], ["https://api.github.com/repos/a/b/pulls/1", null]]);
  let n = 0;
  await assert.rejects(() => makeGetJson({ token: "", delayMs: 1, fetchImpl: async () => { n++; return { ok: false, status: 500 }; } })("/x?y=1"), /GitHub API \/x: HTTP 500/);
  assert.equal(n, 4, "a 5xx is retried three times");
  // a just-pushed commit's 422 clears on retry; a 404 is not retried
  n = 0;
  const flaky = async () => (++n < 3 ? { ok: false, status: 422 } : { ok: true, status: 200, json: async () => [{ number: 2 }] });
  assert.deepEqual(await makeGetJson({ token: "", delayMs: 1, fetchImpl: flaky })("/c/pulls"), [{ number: 2 }]);
  n = 0;
  await assert.rejects(() => makeGetJson({ token: "", delayMs: 1, fetchImpl: async () => { n++; return { ok: false, status: 404 }; } })("/p"), /HTTP 404/);
  assert.equal(n, 1);
});

test("the CLI writes body, title and base from the API, sends the token only as a header, prints no token, and writes nothing on failure", async t => {
  const dir = mkdtempSync(join(tmpdir(), "ci-pr-context-"));
  const eventFile = join(dir, "event.json");
  writeFileSync(eventFile, JSON.stringify({ pull_request: { number: 9, title: "stale", body: "stale" } }));
  const seen = [];
  let emptyAssocPath = null;
  const server = createServer((req, res) => {
    seen.push([req.url, req.headers.authorization ?? null]);
    if (req.url === `/repos/${REPO}/pulls/9`) { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(pr(9, { title: "docs: t", body: "## Verification\n$ npm run gate:pr\nok" }))); return; }
    if (emptyAssocPath && (req.url === emptyAssocPath || req.url === fallback(1))) {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end("[]");
      return;
    }
    res.statusCode = 404; res.end("{}");
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const apiUrl = `http://127.0.0.1:${server.address().port}`;
  const run = (args, env, timeout = 0) => new Promise(resolve => {
    const child = spawn("node", ["scripts/ci-pr-context.mjs", ...args], { env, timeout });
    let out = "", err = "";
    child.stdout.on("data", c => { out += c; });
    child.stderr.on("data", c => { err += c; });
    child.on("close", status => resolve({ status, out, err }));
  });
  try {
    const out = join(dir, "ctx");
    const env = { ...process.env, GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventFile, GITHUB_REPOSITORY: REPO, GITHUB_API_URL: apiUrl, GH_API_TOKEN: "secret-token-value" };
    let r = await run([out], env);
    assert.equal(r.status, 0, r.out + r.err);
    assert.match(r.out, /^ci-pr-context: pull_request → PR #9 \(pull_request event, current PR text\); base [0-9a-f]{40}; body \d+ bytes\n$/);
    assert.ok(!(r.out + r.err).includes("secret-token-value"));
    assert.deepEqual(seen, [[`/repos/${REPO}/pulls/9`, "Bearer secret-token-value"]]);
    assert.equal(readFileSync(join(out, "body.md"), "utf8"), "## Verification\n$ npm run gate:pr\nok");
    assert.equal(readFileSync(join(out, "title"), "utf8"), "docs: t");
    assert.match(readFileSync(join(out, "base"), "utf8"), /^[0-9a-f]{40}$/);
    const out2 = join(dir, "ctx2");
    r = await run([out2], { ...env, GITHUB_EVENT_NAME: "push" });
    assert.equal(r.status, 1);
    assert.match(r.err, /ci-pr-context: GitHub API \/repos\/ronshih0130\/Condola-app\/commits\/[0-9a-f]{40}\/pulls: HTTP 404/);
    assert.equal(existsSync(out2), false);
    assert.equal((await run([], env)).status, 2);

    await t.test("the CLI retries an empty push association twice with zero delays, then fails after an empty fallback", async () => {
      const head = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" });
      assert.equal(head.status, 0, head.stderr);
      const headSha = head.stdout.trim();
      assert.match(headSha, /^[0-9a-f]{40}$/);
      emptyAssocPath = `/repos/${REPO}/commits/${headSha}/pulls`;
      const pushEventFile = join(dir, "push-event.json");
      writeFileSync(pushEventFile, JSON.stringify({ before: PARENT, repository: { default_branch: "main" } }));
      const out3 = join(dir, "ctx3");
      const start = seen.length;
      const result = await run([out3], {
        ...env,
        GITHUB_EVENT_NAME: "push",
        GITHUB_EVENT_PATH: pushEventFile,
        CI_PR_CONTEXT_RETRY_DELAYS_MS: "0,0",
      }, 1500);
      assert.equal(result.status, 1, result.out + result.err);
      assert.match(result.err, /expected one PR merged as this commit, found 0/);
      assert.equal(existsSync(out3), false);
      assert.ok(!(result.out + result.err).includes("secret-token-value"));
      assert.deepEqual(seen.slice(start), [
        [emptyAssocPath, "Bearer secret-token-value"],
        [emptyAssocPath, "Bearer secret-token-value"],
        [emptyAssocPath, "Bearer secret-token-value"],
        [fallback(1), "Bearer secret-token-value"],
      ]);
    });
  } finally {
    server.close();
  }
});

test("the CLI on a tag asks git whether the commit is on the default branch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-pr-context-tag-")), script = resolve("scripts/ci-pr-context.mjs");
  const git = (...args) => {
    const r = spawnSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "1");
  const before = git("rev-parse", "HEAD");
  git("checkout", "-q", "-b", "feat/1");
  git("commit", "-q", "--allow-empty", "-m", "2");
  git("checkout", "-q", "main");
  git("merge", "-q", "--no-ff", "-m", "merge", "feat/1");
  const merge = git("rev-parse", "HEAD");
  git("commit", "-q", "--allow-empty", "-m", "main moved on");
  const newest = git("rev-parse", "HEAD");
  git("checkout", "-q", "--detach", merge);
  const eventFile = join(dir, "event.json");
  writeFileSync(eventFile, JSON.stringify({ repository: { default_branch: "main" } }));
  const server = createServer((req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify([mergedAs(7, merge)])); });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const env = { ...process.env, GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_EVENT_PATH: eventFile, GITHUB_REF_NAME: "rel-1", GITHUB_REPOSITORY: REPO,
    GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`, GH_API_TOKEN: "" };
  const run = out => new Promise(done => {
    const child = spawn("node", [script, out], { env, cwd: dir });
    let text = "";
    child.stdout.on("data", c => { text += c; });
    child.stderr.on("data", c => { text += c; });
    child.on("close", status => done({ status, text }));
  });
  try {
    git("update-ref", "refs/remotes/origin/main", newest);
    let r = await run(join(dir, "on-main"));
    assert.equal(r.status, 0, r.text);
    assert.equal(readFileSync(join(dir, "on-main", "base"), "utf8"), before);
    // origin/main without this commit, or no origin/main at all: no guess
    git("update-ref", "refs/remotes/origin/main", before);
    r = await run(join(dir, "off-main"));
    assert.equal(r.status, 1);
    assert.match(r.text, /expected one PR with head branch rel-1/);
    git("update-ref", "-d", "refs/remotes/origin/main");
    assert.equal((await run(join(dir, "unknown"))).status, 1);
  } finally {
    server.close();
  }
});
