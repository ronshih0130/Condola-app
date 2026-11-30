import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

// Fixture-only checks for the production loader and wrangler wrapper.
// No network, no real bundles: a throwaway age key and fake values are made in a temp dir,
// HOME points at that dir, and wrangler is replaced by a stub `npx` placed first on PATH.
const repo = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const loader = path.join(repo, "scripts/secrets-run-prod.sh");
const wrapper = path.join(repo, "scripts/wr-prod.sh");

function which(tool) {
  const found = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" });
  return found.status === 0 ? found.stdout.trim() : "";
}
const tools = { age: which("age"), keygen: which("age-keygen"), python: which("python3"), git: which("git") };
const missing = Object.entries(tools).filter(([, p]) => !p).map(([name]) => name);
const skip = missing.length ? `requires ${missing.join(", ")}` : false;
// Run probes on the real interpreter: Apple's /usr/bin/python3 is an xcrun shim that adds
// SDKROOT, CPATH, LIBRARY_PATH and MANPATH to the environment of the Python it launches.
const realPython = tools.python ? execFileSync(tools.python, ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).trim() : "";
// CoreFoundation sets __CF_USER_TEXT_ENCODING inside any macOS process that loads it, so a
// probe sees it even though the scripts never pass it (run() never supplies it either).
const observed = names => names.filter(name => !(process.platform === "darwin" && name === "__CF_USER_TEXT_ENCODING"));

const sha = value => createHash("sha256").update(value).digest("hex");
const fake = label => `fixture-${label}-${randomBytes(12).toString("hex")}`;
const secrets = {
  CLOUDFLARE_API_TOKEN: fake("token"),
  CLOUDFLARE_ACCOUNT_ID: fake("account"),
  DATABASE_URL: `postgres://u:${fake("db")}@db.invalid/postgres`,
  DATABASE_URL_SESSION: `postgres://u:${fake("dbs")}@db.invalid/postgres`,
};
const inherited = {
  CLOUDFLARE_API_TOKEN: fake("inherited-token"),
  CLOUDFLARE_ACCOUNT_ID: fake("inherited-account"),
  CLOUDFLARE_ENV: "staging",
  CF_API_TOKEN: fake("inherited-cf"),
  DATABASE_URL: fake("inherited-db"),
  DATABASE_URL_SESSION: fake("inherited-dbs"),
  SUPABASE_URL: fake("inherited-supabase-url"),
  SUPABASE_SERVICE_ROLE_KEY: fake("inherited-service-role"),
  NEXT_PUBLIC_SUPABASE_ANON_KEY: fake("inherited-anon"),
  CRON_SECRET: fake("inherited-cron"),
  WRANGLER_CI_OVERRIDE_NAME: "condola-other-worker",
  WRANGLER_CI_MATCH_TAG: fake("inherited-match"),
  WRANGLER_LOG: "debug",
  LINE_CHANNEL_SECRET: fake("inherited-line-secret"),
  LINE_CHANNEL_ACCESS_TOKEN: fake("inherited-line-token"),
  RANDOM_VENDOR_SECRET: fake("inherited-random"),
  NODE_OPTIONS: "--require /nonexistent/inject.js",
  CONDOLA_STAGING_BUNDLE: "/nonexistent/condola-staging-20261130.env.age",
};
// Non-secret basics the child may inherit; everything else must be absent.
const basics = { USER: "fixture-user", TERM: "xterm-256color", TMPDIR: "/tmp/" };
const leakable = [...Object.values(secrets), ...Object.values(inherited).filter(v => v.startsWith("fixture-"))];

let tmp, key, recipient, home, stubDir, stubLog, basePath;

before(() => {
  if (skip) return;
  tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "condola-prod-loader-")));
  home = path.join(tmp, "home");
  mkdirSync(path.join(home, ".config/condola/age"), { recursive: true });
  mkdirSync(path.join(home, ".config/condola/bundles"), { recursive: true });
  key = path.join(tmp, "id.key");
  execFileSync(tools.keygen, ["-o", key], { stdio: "pipe" });
  chmodSync(key, 0o600);
  recipient = execFileSync(tools.keygen, ["-y", key], { encoding: "utf8" }).trim();
  // Stub npx: records that it ran and prints its argv, cwd and only hashes of secrets.
  stubDir = path.join(tmp, "stub");
  mkdirSync(stubDir);
  stubLog = path.join(tmp, "stub-ran");
  writeFileSync(path.join(stubDir, "npx"), `#!${realPython}
import hashlib, json, os, sys
open(${JSON.stringify(stubLog)}, "a").write("ran\\n")
token = os.environ.get("CLOUDFLARE_API_TOKEN")
print(json.dumps({
    "argv": sys.argv[1:], "cwd": os.getcwd(), "env": os.environ.get("CLOUDFLARE_ENV"),
    "token_sha": hashlib.sha256(token.encode()).hexdigest() if token else None,
    "names": sorted(os.environ),
}))
`);
  chmodSync(path.join(stubDir, "npx"), 0o755);
  const dirs = [tools.age, tools.keygen, tools.python, tools.git].map(p => path.dirname(p));
  basePath = [...new Set([...dirs, "/usr/bin", "/bin"])].join(":");
});

after(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

function bundle(name, body, { dir = tmp, mode = 0o600 } = {}) {
  const file = path.join(dir, name);
  rmSync(file, { force: true });
  execFileSync(tools.age, ["-r", recipient, "-o", file], { input: body, stdio: ["pipe", "pipe", "pipe"] });
  chmodSync(file, mode);
  return file;
}
const goodBody = Object.entries(secrets).map(([k, v]) => `${k}=${v}`).join("\n") + "\n";

// Every run asserts that no fixture secret value reached stdout or stderr.
function run(file, args, env = {}, { stub = false } = {}) {
  const result = spawnSync("bash", [file, ...args], {
    cwd: tmp,
    encoding: "utf8",
    // LANG is set as in a terminal; without a locale Python's PEP 538 coercion adds LC_CTYPE.
    env: { PATH: stub ? `${stubDir}:${basePath}` : basePath, HOME: home, LANG: "en_US.UTF-8", CONDOLA_AGE_IDENTITY: key, ...env },
  });
  for (const value of leakable) {
    assert.ok(!result.stdout.includes(value) && !result.stderr.includes(value), "a fixture secret value was printed");
  }
  return result;
}
const refused = (result, pattern) => {
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  if (pattern) assert.match(result.stderr, pattern);
};

// Child that reports names and hashes only, never values.
const probe = [realPython, "-c", `
import hashlib, json, os
print(json.dumps({
    "names": sorted(os.environ),
    "env": os.environ.get("CLOUDFLARE_ENV"),
    "sha": {k: hashlib.sha256(os.environ[k].encode()).hexdigest() for k in ("CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "DATABASE_URL", "DATABASE_URL_SESSION") if k in os.environ},
}))`];

// What the loader's child should see when run() supplies only PATH, HOME and LANG as basics.
const childBase = ["HOME", "LANG", "PATH"];
const sorted = names => [...names].sort();

test("--list prints variable names only", { skip }, () => {
  const b = bundle("condola-prod-deploy.env.age", goodBody);
  const result = run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "CLOUDFLARE_ACCOUNT_ID\nCLOUDFLARE_API_TOKEN\nDATABASE_URL\nDATABASE_URL_SESSION\n");
});

test("exec passes prod values to the child (verified by hash) and sets CLOUDFLARE_ENV=production", { skip }, () => {
  const b = bundle("condola-prod-deploy.env.age", goodBody);
  const result = run(loader, ["production", "--", ...probe], { CONDOLA_PROD_BUNDLE: b });
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.equal(out.env, "production");
  assert.deepEqual(observed(out.names), sorted([...childBase, "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ENV", "DATABASE_URL", "DATABASE_URL_SESSION"]));
  for (const [k, v] of Object.entries(secrets)) assert.equal(out.sha[k], sha(v), k);
});

test("default bundle path and identity discovery resolve under HOME/.config/condola", { skip }, () => {
  const fakeHomeKey = path.join(home, ".config/condola/age/prod.key");
  writeFileSync(fakeHomeKey, readFileSync(key), { mode: 0o600 });
  bundle("condola-prod-deploy.env.age", goodBody, { dir: path.join(home, ".config/condola/bundles") });
  const result = run(loader, ["production", "--list"], { CONDOLA_AGE_IDENTITY: "" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^CLOUDFLARE_ACCOUNT_ID\n/);
  rmSync(fakeHomeKey);
});

test("mode word must be exactly production", { skip }, () => {
  const b = bundle("condola-prod-deploy.env.age", goodBody);
  for (const mode of ["staging", "Production", "prod", "production ", "--list"]) {
    refused(run(loader, [mode, "--list"], { CONDOLA_PROD_BUNDLE: b }), /Mode must be exactly 'production'/);
  }
  assert.equal(run(loader, ["production"], { CONDOLA_PROD_BUNDLE: b }).status, 2);
  refused(run(loader, ["production", "--"], { CONDOLA_PROD_BUNDLE: b }), /Command required/);
});

test("bundle names outside condola-prod-*.env.age or mentioning staging are refused", { skip }, () => {
  for (const name of ["condola-staging-20261130.env.age", "condola-prod-staging.env.age", "condola-prod-STAGING-x.env.age", "prod.env.age", "condola-prod-deploy.env"]) {
    const b = bundle(name, goodBody);
    refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b }), /Bundle name must match|mentions staging/);
  }
  refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: path.join(tmp, "condola-prod-missing.env.age") }), /No production bundle found/);
});

test("non-600 or non-regular bundles are refused (O_NOFOLLOW + fstat on the opened fd)", { skip }, () => {
  for (const mode of [0o644, 0o640, 0o400, 0o700]) {
    const b = bundle("condola-prod-deploy.env.age", goodBody, { mode });
    refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b }), /chmod 600/);
  }
  const real = bundle("condola-prod-real.env.age", goodBody);
  const link = path.join(tmp, "condola-prod-link.env.age");
  rmSync(link, { force: true });
  symlinkSync(real, link);
  refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: link }), /regular file \(not a symlink\)/);
  const dir = path.join(tmp, "condola-prod-dir.env.age");
  mkdirSync(dir, { recursive: true });
  refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: dir }), /regular file/);
  const fifo = path.join(tmp, "condola-prod-fifo.env.age");
  rmSync(fifo, { force: true });
  execFileSync("mkfifo", ["-m", "600", fifo]);
  refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: fifo }), /regular file/);
});

test("values naming condola-staging are refused without printing them", { skip }, () => {
  for (const value of ["https://condola-staging.workers.dev", "postgres://x@db/CONDOLA-STAGING"]) {
    const b = bundle("condola-prod-deploy.env.age", `CLOUDFLARE_API_TOKEN=${secrets.CLOUDFLARE_API_TOKEN}\nDATABASE_URL=${value}\n`);
    const result = run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b });
    refused(result, /Forbidden or invalid value for DATABASE_URL/);
    assert.ok(!result.stderr.includes(value));
  }
});

test("non-allowlisted names are refused with name and value withheld", { skip }, () => {
  const lines = goodBody.trimEnd().split("\n").length;
  for (const name of ["SUPABASE_SERVICE_ROLE_KEY", "CLOUDFLARE_API_TOKEN_PROD", "ID_DOC_HMAC_KEY", "CLOUDFLARE_ENV", "PATH", "WRANGLER_CI_OVERRIDE_NAME", "LINE_CHANNEL_SECRET"]) {
    const value = fake("extra");
    const b = bundle("condola-prod-deploy.env.age", `${goodBody}${name}=${value}\n`);
    const result = run(loader, ["production", "--", ...probe], { CONDOLA_PROD_BUNDLE: b });
    refused(result, new RegExp(`not on the production allowlist on line ${lines + 1}; name and value withheld`));
    assert.ok(!result.stderr.includes(name), `name ${name} was printed`);
    assert.ok(!result.stderr.includes(value));
  }
  // A secret pasted on the left of "=" (it matches the NAME pattern) is not echoed either.
  const misplaced = `FIXTURE${randomBytes(12).toString("hex").toUpperCase()}`;
  const b = bundle("condola-prod-deploy.env.age", `${goodBody}${misplaced}=x\n`);
  const result = run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b });
  refused(result, /name and value withheld/);
  assert.ok(!result.stderr.includes(misplaced));
});

test("missing token, invalid records, duplicates, CR and NUL are refused", { skip }, () => {
  const cases = [
    [`CLOUDFLARE_ACCOUNT_ID=${secrets.CLOUDFLARE_ACCOUNT_ID}\n`, /no CLOUDFLARE_API_TOKEN/],
    [`CLOUDFLARE_API_TOKEN=\n`, /no CLOUDFLARE_API_TOKEN/],
    ["", /no CLOUDFLARE_API_TOKEN/],
    [`${goodBody}export X=1\n`, /Invalid NAME=value record on line 5/],
    [`${goodBody}${secrets.CLOUDFLARE_API_TOKEN}\n`, /Invalid NAME=value record on line 5; contents withheld/],
    [`${goodBody}CLOUDFLARE_API_TOKEN=${secrets.CLOUDFLARE_API_TOKEN}\n`, /Duplicate variable name: CLOUDFLARE_API_TOKEN/],
    [`CLOUDFLARE_API_TOKEN=${secrets.CLOUDFLARE_API_TOKEN}\r\n`, /Forbidden or invalid value for CLOUDFLARE_API_TOKEN/],
    // Bash would silently drop the NUL; the bytes now go straight from age to Python.
    [`CLOUDFLARE_API_TOKEN=${secrets.CLOUDFLARE_API_TOKEN}\0tail\n`, /NUL byte; contents withheld/],
    [`CLOUDFLARE_API_TOKEN=${secrets.CLOUDFLARE_API_TOKEN}\n\0\n`, /NUL byte; contents withheld/],
  ];
  for (const [body, pattern] of cases) {
    const b = bundle("condola-prod-deploy.env.age", body);
    refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b }), pattern);
    refused(run(loader, ["production", "--", ...probe], { CONDOLA_PROD_BUNDLE: b }), pattern);
  }
});

test("identity must be a chmod 600 regular file (not a symlink) outside any git checkout", { skip }, () => {
  const b = bundle("condola-prod-deploy.env.age", goodBody);
  const checkout = path.join(tmp, "checkout");
  mkdirSync(checkout, { recursive: true });
  execFileSync(tools.git, ["init", "-q", checkout]);
  const inRepo = path.join(checkout, "id.key");
  writeFileSync(inRepo, readFileSync(key), { mode: 0o600 });
  refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b, CONDOLA_AGE_IDENTITY: inRepo }), /outside any git checkout/);
  // A symlink outside the checkout pointing into it is refused before git is consulted.
  const linkToRepo = path.join(tmp, "link-to-repo.key");
  rmSync(linkToRepo, { force: true });
  symlinkSync(inRepo, linkToRepo);
  refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b, CONDOLA_AGE_IDENTITY: linkToRepo }), /Identity must be a regular file \(not a symlink\)/);
  const loose = path.join(tmp, "loose.key");
  writeFileSync(loose, readFileSync(key));
  chmodSync(loose, 0o644);
  refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b, CONDOLA_AGE_IDENTITY: loose }), /Identity must be chmod 600/);
  refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b, CONDOLA_AGE_IDENTITY: path.join(tmp, "absent.key") }), /No identity found/);
  // Default discovery does not skip a symlinked key; it refuses it.
  const homeLink = path.join(home, ".config/condola/age/linked.key");
  symlinkSync(key, homeLink);
  bundle("condola-prod-deploy.env.age", goodBody, { dir: path.join(home, ".config/condola/bundles") });
  refused(run(loader, ["production", "--list"], { CONDOLA_AGE_IDENTITY: "" }), /Identity must be a regular file/);
  rmSync(homeLink);
  const other = path.join(tmp, "other.key");
  execFileSync(tools.keygen, ["-o", other], { stdio: "pipe" });
  chmodSync(other, 0o600);
  refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b, CONDOLA_AGE_IDENTITY: other }), /Decryption failed; no plaintext diagnostics/);
});

test("child environment is an allowlist: inherited Wrangler, Cloudflare, LINE and other secrets are absent", { skip }, () => {
  const b = bundle("condola-prod-deploy.env.age", `CLOUDFLARE_API_TOKEN=${secrets.CLOUDFLARE_API_TOKEN}\n`);
  const result = run(loader, ["production", "--", ...probe], { CONDOLA_PROD_BUNDLE: b, ...inherited, ...basics });
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.deepEqual(observed(out.names), sorted([...childBase, ...Object.keys(basics), "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ENV"]));
  for (const name of Object.keys(inherited)) {
    if (name !== "CLOUDFLARE_API_TOKEN" && name !== "CLOUDFLARE_ENV") assert.ok(!out.names.includes(name), name);
  }
  assert.equal(out.env, "production");
  assert.equal(out.sha.CLOUDFLARE_API_TOKEN, sha(secrets.CLOUDFLARE_API_TOKEN));
});

// wr-prod: direct runs supply the token as if under the loader.
const prodEnv = { CLOUDFLARE_ENV: "production", CLOUDFLARE_API_TOKEN: secrets.CLOUDFLARE_API_TOKEN };
const v1 = "0f6a1c2e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
const v2 = "9e8d7c6b-5a49-4382-9170-6f5e4d3c2b1a";
const wranglerPrefix = ["-y", "-p", "node@22", "--", "node", "node_modules/wrangler/bin/wrangler.js"];
const wranglerSuffix = () => ["--config", path.join(repo, "wrangler.jsonc"), "--env-file", "/dev/null", "--env", "production"];

test("wr-prod refuses to run outside the prod loader", { skip }, () => {
  rmSync(stubLog, { force: true });
  for (const env of [{}, { CLOUDFLARE_ENV: "staging", CLOUDFLARE_API_TOKEN: inherited.CLOUDFLARE_API_TOKEN }, { CLOUDFLARE_ENV: "production" }, { CLOUDFLARE_ENV: "production", CLOUDFLARE_API_TOKEN: "" }]) {
    refused(run(wrapper, ["whoami"], env, { stub: true }), /secrets-run-prod\.sh/);
  }
  assert.equal(existsSync(stubLog), false, "wrangler stub must not run");
});

test("wr-prod refuses every subcommand, flag, value and positional outside the allowlist", { skip }, () => {
  rmSync(stubLog, { force: true });
  const forbidden = [
    // --cwd and config/env/name/profile selection.
    ["versions", "upload", "--cwd", "/tmp/other-project"], ["versions", "upload", "--cwd=/tmp/other-project"], ["whoami", "--cwd", "."],
    ["versions", "upload", "--config", "x"], ["versions", "upload", "--config=x"], ["versions", "upload", "-c", "x"], ["versions", "upload", "-cx"],
    ["versions", "upload", "--env", "production"], ["versions", "upload", "--env=production"], ["versions", "upload", "-e", "production"], ["versions", "upload", "--e=x"],
    ["versions", "upload", "--env-file", "x"], ["versions", "list", "--name", "condola"], ["versions", "list", "--name=condola"], ["whoami", "--profile", "x"], ["whoami", "--account", "x"],
    // Positional script paths and other build/upload knobs.
    ["versions", "upload", "./other/index.js"], ["versions", "upload", "/tmp/other-project/worker.js"], ["versions", "upload", "dist"],
    ["versions", "upload", "--script", "x.js"], ["versions", "upload", "--assets", "public"], ["versions", "upload", "--compatibility-date", "2026-01-01"],
    ["versions", "upload", "--compatibility-flags", "nodejs_compat"], ["versions", "upload", "--var", "A:1"], ["versions", "upload", "--define", "A:1"],
    ["versions", "upload", "--secrets-file", "x"], ["versions", "upload", "--outdir", "x"], ["versions", "upload", "--keep-vars"], ["versions", "upload", "--preview-alias", "x"],
    ["versions", "upload", "--json"], ["versions", "upload", "--dry-run=false"], ["versions", "upload", "--"], ["versions", "upload", "--message"],
    ["versions", "upload", "--message", "--cwd"], ["versions", "upload", "--message=-x"], ["versions", "upload", "--message="], ["versions", "upload", "--tag", "Staging-1"],
    ["versions", "deploy", `${v1}@100%`, "-y --dry-run"], ["versions", "deploy", `${v1}@100%`, "--json"],
    // Version specs and view ids.
    ["versions", "deploy"], ["versions", "deploy", `${v1}@101%`], ["versions", "deploy", `${v1}@50`], ["versions", "deploy", v1], ["versions", "deploy", `${v1.toUpperCase()}@50%`],
    ["versions", "deploy", "not-a-uuid@50%"], ["versions", "deploy", `${v1}@050%`], ["versions", "deploy", "--version-id", v1, "--percentage", "100"], ["versions", "deploy", "--version-tag", "x@100%"],
    ["versions", "view"], ["versions", "view", "latest"], ["versions", "view", v1, v2], ["versions", "list", v1],
    // Unknown subcommands.
    ["deploy"], ["deploy", "--dry-run"], ["delete"], ["rollback", v1], ["secret", "put", "X"], ["tail"], ["versions", "secret", "put"], ["deployments", "view"],
    ["versions"], ["whoami", "list"], ["versions upload"], ["--cwd", "/tmp", "versions", "upload"], ["deployments", "list", "condola-staging"],
  ];
  for (const args of forbidden) {
    refused(run(wrapper, args, prodEnv, { stub: true }), /Refusing|Missing value|needs|mentions staging/);
  }
  refused(run(wrapper, [], prodEnv, { stub: true }), /subcommand required/);
  assert.equal(existsSync(stubLog), false, "wrangler stub must not run");
});

test("wr-prod forwards allowlisted shapes with the repo config, no .env files and --env production", { skip }, () => {
  const allowed = [
    ["whoami"], ["whoami", "--json"], ["deployments", "list"], ["deployments", "status", "--json"], ["versions", "list", "--json"],
    ["versions", "view", v1, "--json"],
    ["versions", "upload", "--message", "P70 no-traffic upload", "--tag", "r1", "--dry-run"], ["versions", "upload", "--message", "one=two", "--tag", "abc"],
    ["versions", "deploy", `${v1}@0%`, `${v2}@100%`, "--message", "go", "-y"], ["versions", "deploy", `${v2}@100%`, "--yes", "--dry-run"],
  ];
  for (const args of allowed) {
    const result = run(wrapper, args, prodEnv, { stub: true });
    assert.equal(result.status, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    assert.deepEqual(out.argv, [...wranglerPrefix, ...args, ...wranglerSuffix()]);
    assert.equal(realpathSync(out.cwd), repo);
    assert.equal(out.env, "production");
  }
  // --flag=value is forwarded as two arguments after the same checks.
  const out = JSON.parse(run(wrapper, ["versions", "upload", "--message=one=two", "--tag=abc"], prodEnv, { stub: true }).stdout);
  assert.deepEqual(out.argv, [...wranglerPrefix, "versions", "upload", "--message", "one=two", "--tag", "abc", ...wranglerSuffix()]);
});

test("wr-prod rebuilds wrangler's environment from an allowlist", { skip }, () => {
  const result = run(wrapper, ["versions", "list"], { ...inherited, ...basics, ...prodEnv, DATABASE_URL: secrets.DATABASE_URL, CLOUDFLARE_ACCOUNT_ID: secrets.CLOUDFLARE_ACCOUNT_ID }, { stub: true });
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.deepEqual(observed(out.names), sorted([...childBase, ...Object.keys(basics), "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ENV"]));
  assert.equal(out.token_sha, sha(secrets.CLOUDFLARE_API_TOKEN));
});

test("loader plus wr-prod end to end: stub wrangler sees only the prod token and pinned config", { skip }, () => {
  const b = bundle("condola-prod-deploy.env.age", goodBody);
  const result = run(loader, ["production", "--", wrapper, "versions", "upload", "--dry-run"], { CONDOLA_PROD_BUNDLE: b, ...inherited }, { stub: true });
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.deepEqual(out.argv, [...wranglerPrefix, "versions", "upload", "--dry-run", ...wranglerSuffix()]);
  assert.equal(out.env, "production");
  assert.equal(out.token_sha, sha(secrets.CLOUDFLARE_API_TOKEN));
  assert.deepEqual(observed(out.names), sorted([...childBase, "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ENV"]));
});
