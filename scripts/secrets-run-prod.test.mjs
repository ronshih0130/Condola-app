import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

// Fixture-only checks for the production loader and wrangler wrapper.
// No network, no real bundles: a throwaway age key and fake values are made in a temp dir and
// HOME points at that dir. wr-prod runs <repo root>/node_modules/wrangler/bin/wrangler.js with the
// trusted node, so tests run byte-identical COPIES of both scripts inside a temp git work tree whose
// wrangler.js is a fixture that prints argv, env names and only a hash of the token. Only the
// bad-tool test also replaces the single trusted_path line (asserted to be the only difference).
const repo = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const loader = path.join(repo, "scripts/secrets-run-prod.sh");
const wrapper = path.join(repo, "scripts/wr-prod.sh");
const trustedLine = "trusted_path=/opt/homebrew/bin:/usr/bin:/bin";
const trustedPath = trustedLine.slice("trusted_path=".length);

const childTimeout = { timeout: 30000, killSignal: "SIGKILL" };
function failOnTimeout(file, args, error, signal) {
  if (error?.code !== "ETIMEDOUT" && signal !== "SIGKILL") return;
  // Only identify the command and argv; never include env, stdin, output or fixture values.
  const redact = value => String(value).replace(/fixture-[\w-]+-[a-f0-9]{24}|FIXTURE_ONLY/g, "[REDACTED]");
  assert.fail(`child timed out after ${childTimeout.timeout}ms: ${JSON.stringify([file, ...args].map(redact))}`);
}

function timedSpawnSync(file, args, options = {}) {
  const result = spawnSync(file, args, { ...options, ...childTimeout });
  failOnTimeout(file, args, result.error, result.signal);
  return result;
}

function timedExecFileSync(file, args, options = {}) {
  try {
    return execFileSync(file, args, { ...options, ...childTimeout });
  } catch (error) {
    failOnTimeout(file, args, error, error.signal);
    throw error;
  }
}

function which(tool, searchPath = process.env.PATH) {
  const found = timedSpawnSync("/bin/sh", ["-c", `command -v ${tool}`], { encoding: "utf8", env: { PATH: searchPath } });
  return found.status === 0 ? found.stdout.trim() : "";
}
// The scripts only use tools found in trusted_path; skip where this machine has them elsewhere.
const tools = {
  age: which("age", trustedPath), python: which("python3", trustedPath), git: which("git", trustedPath),
  node: which("node", trustedPath), keygen: which("age-keygen"),
};
const missing = Object.entries(tools).filter(([, p]) => !p).map(([name]) => name);
// The scripts refuse a tool not owned by root or this user, or group/world-writable. On the CI
// runner (its own macOS user) Homebrew's tools belong to another user, so the scripts correctly
// refuse them there; skip with that reason rather than fail. The checks still run on the Mac.
const uid = process.getuid();
const untrusted = Object.entries(tools).filter(([name, p]) => {
  if (!p || name === "keygen") return false;
  const st = statSync(p);
  return (st.uid !== 0 && st.uid !== uid) || (st.mode & 0o022) !== 0;
}).map(([name]) => name);
const skip = missing.length ? `requires ${missing.join(", ")} (age, python3, git, node in ${trustedPath})`
  : untrusted.length ? `tools in ${trustedPath} not owned by root or this user (or group/world-writable): ${untrusted.join(", ")}`
  : false;
// Probes run on the real interpreter: Apple's /usr/bin/python3 is an xcrun shim that adds
// SDKROOT, CPATH, LIBRARY_PATH and MANPATH to the environment of the Python it launches.
const realPython = tools.python ? timedExecFileSync(tools.python, ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).trim() : "";
// CoreFoundation sets __CF_USER_TEXT_ENCODING inside any macOS process that loads it, so a
// probe sees it even though the scripts never pass it (the tests never supply it either).
const observed = names => names.filter(name => !(process.platform === "darwin" && name === "__CF_USER_TEXT_ENCODING"));
const sorted = names => [...names].sort();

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
  GIT_DIR: "/nonexistent/fixture.git",
  CONDOLA_STAGING_BUNDLE: "/nonexistent/condola-staging-20261130.env.age",
};
// Non-secret basics the child may inherit; everything else must be absent.
const basics = { USER: "fixture-user", TERM: "xterm-256color", TMPDIR: "/tmp/" };
const leakable = [...Object.values(secrets), ...Object.values(inherited).filter(v => v.startsWith("fixture-"))];

let tmp, key, recipient, home, stubLog, copies, plantDir;

// Fixture wrangler entry point: records that it ran, prints argv, node, cwd, env names and a token hash.
const fixtureWrangler = mark => `const crypto = require("node:crypto");
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(mark)}, "ran\\n");
const token = process.env.CLOUDFLARE_API_TOKEN;
console.log(JSON.stringify({
  argv: process.argv.slice(2), node: process.execPath, script: fs.realpathSync(process.argv[1]), cwd: process.cwd(),
  env: process.env.CLOUDFLARE_ENV, names: Object.keys(process.env).sort(),
  token_sha: token ? crypto.createHash("sha256").update(token).digest("hex") : null,
  input_closed: fs.fstatSync(0).isCharacterDevice() && fs.fstatSync(0).rdev === fs.statSync("/dev/null").rdev,
}));
`;

// A temp git work tree holding copies of both scripts, wrangler.jsonc and a fixture wrangler.js.
function copyScripts(name, { firstDir = "", git = true, config = true, entry = "fixture" } = {}) {
  const root = path.join(tmp, name);
  mkdirSync(path.join(root, "scripts"), { recursive: true });
  const trusted = firstDir ? `${firstDir}:${trustedPath}` : trustedPath;
  for (const file of ["secrets-run-prod.sh", "wr-prod.sh"]) {
    const original = readFileSync(path.join(repo, "scripts", file), "utf8");
    const target = path.join(root, "scripts", file);
    writeFileSync(target, firstDir ? original.replace(trustedLine, `trusted_path=${trusted}`) : original);
    chmodSync(target, 0o755);
  }
  if (git) timedExecFileSync(tools.git, ["init", "-q", root]);
  // Exercise the original allowlist with the release step completed.
  mkdirSync(path.join(root, "config"), { recursive: true });
  writeFileSync(path.join(root, "config/partner-consent-documents.json"), '{"privacy_version_provisional":false}\n');
  if (config) writeFileSync(path.join(root, "wrangler.jsonc"), '{ "name": "fixture-worker", "env": { "production": { "name": "fixture-worker" } } }\n');
  const bin = path.join(root, "node_modules/wrangler/bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(root, "node_modules/wrangler/package.json"), '{ "name": "wrangler" }\n');
  const js = path.join(bin, "wrangler.js");
  if (entry === "fixture" || entry === "group-writable") {
    writeFileSync(js, fixtureWrangler(stubLog));
    chmodSync(js, entry === "fixture" ? 0o644 : 0o664);
  } else if (entry === "outside") {
    const elsewhere = path.join(tmp, `${name}-elsewhere.js`);
    writeFileSync(elsewhere, fixtureWrangler(stubLog));
    symlinkSync(elsewhere, js);
  }
  return { root, path: trusted, loader: path.join(root, "scripts/secrets-run-prod.sh"), wrapper: path.join(root, "scripts/wr-prod.sh"), entry: js };
}

function executable(file, body, mode = 0o755) {
  writeFileSync(file, body);
  chmodSync(file, mode);
}

before(() => {
  if (skip) return;
  tmp = realpathSync(mkdtempSync(path.join(tmpdir(), "condola-prod-loader-")));
  home = path.join(tmp, "home");
  mkdirSync(path.join(home, ".config/condola/age"), { recursive: true });
  mkdirSync(path.join(home, ".config/condola/bundles"), { recursive: true });
  key = path.join(tmp, "id.key");
  timedExecFileSync(tools.keygen, ["-o", key], { stdio: "pipe" });
  chmodSync(key, 0o600);
  recipient = timedExecFileSync(tools.keygen, ["-y", key], { encoding: "utf8" }).trim();
  stubLog = path.join(tmp, "stub-ran");
  copies = copyScripts("repo");
  // Hostile tools a caller might plant on PATH; each records use in plant-used.
  plantDir = path.join(tmp, "plant");
  mkdirSync(plantDir);
  for (const tool of ["age", "python3", "git", "npx", "npm", "node", "bash"]) {
    executable(path.join(plantDir, tool), `#!/bin/sh\necho ${tool} >> ${path.join(tmp, "plant-used")}\nexit 99\n`);
  }
});

after(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

function bundle(name, body, { dir = tmp, mode = 0o600 } = {}) {
  const file = path.join(dir, name);
  rmSync(file, { force: true });
  timedExecFileSync(tools.age, ["-r", recipient, "-o", file], { input: body, stdio: ["pipe", "pipe", "pipe"] });
  chmodSync(file, mode);
  return file;
}
const goodBody = Object.entries(secrets).map(([k, v]) => `${k}=${v}`).join("\n") + "\n";

function checkNoLeak(result) {
  for (const value of leakable) {
    assert.ok(!result.stdout.includes(value) && !result.stderr.includes(value), "a fixture secret value was printed");
  }
  return result;
}
// Runs the loader as a program (its #!/bin/bash -p shebang) unless viaBash is set.
// The caller PATH is deliberately not trusted_path: the loader must replace it.
function run(script, args, env = {}, { viaBash = false } = {}) {
  const file = viaBash ? "/bin/bash" : script;
  const argv = viaBash ? [script, ...args] : args;
  return checkNoLeak(timedSpawnSync(file, argv, {
    cwd: tmp,
    encoding: "utf8",
    // LANG is set as in a terminal; without a locale Python's PEP 538 coercion adds LC_CTYPE.
    env: { PATH: "/usr/bin:/bin", HOME: home, LANG: "en_US.UTF-8", CONDOLA_AGE_IDENTITY: key, ...env },
  }));
}
// Runs wr-prod in exactly the environment the loader would give it, plus overrides.
const prodEnv = { CLOUDFLARE_ENV: "production", CLOUDFLARE_API_TOKEN: secrets.CLOUDFLARE_API_TOKEN };
function runWrapper(args, env = {}, { script = copies.wrapper, viaBash = false, envPath = copies.path } = {}) {
  const file = viaBash ? "/bin/bash" : script;
  const argv = viaBash ? [script, ...args] : args;
  return checkNoLeak(timedSpawnSync(file, argv, {
    cwd: tmp,
    encoding: "utf8",
    env: { PATH: envPath, HOME: home, LANG: "en_US.UTF-8", ...prodEnv, ...env },
  }));
}
const refused = (result, pattern) => {
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  if (pattern) assert.match(result.stderr, pattern);
  // Messages never carry caller-supplied paths (every fixture path lives under tmp).
  assert.ok(!result.stderr.includes(tmp), "a caller-supplied path was echoed");
};
const plantUsed = () => existsSync(path.join(tmp, "plant-used")) ? readFileSync(path.join(tmp, "plant-used"), "utf8") : "";
const resetMarkers = () => {
  for (const f of ["plant-used", "stub-ran", "bash-env-ran", "function-used", "npmrc-shell-ran", "fake-wrangler-ran"]) rmSync(path.join(tmp, f), { force: true });
};

// Child that reports names, PATH and hashes only, never values.
const probe = () => [realPython, "-c", `
import hashlib, json, os
print(json.dumps({
    "names": sorted(os.environ),
    "path": os.environ.get("PATH"),
    "env": os.environ.get("CLOUDFLARE_ENV"),
    "sha": {k: hashlib.sha256(os.environ[k].encode()).hexdigest() for k in ("CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "DATABASE_URL", "DATABASE_URL_SESSION") if k in os.environ},
}))`];
// What the loader's child should see when run() supplies only HOME and LANG as basics.
const childBase = ["HOME", "LANG", "PATH"];

// Lines that differ between an original script and a copy.
function differingLines(original, copy) {
  const a = readFileSync(original, "utf8").split("\n");
  const b = readFileSync(copy, "utf8").split("\n");
  assert.equal(a.length, b.length);
  return a.map((line, i) => (line === b[i] ? null : [line, b[i]])).filter(Boolean);
}

test("both scripts share one trusted_path line, and the test copies are byte-identical", { skip }, () => {
  for (const file of [loader, wrapper]) {
    const lines = readFileSync(file, "utf8").split("\n");
    assert.equal(lines.filter(line => line.startsWith("trusted_path=")).length, 1, file);
    assert.ok(lines.includes(trustedLine), file);
    assert.equal(lines[0], "#!/bin/bash -p", file);
  }
  for (const [original, copy] of [[loader, copies.loader], [wrapper, copies.wrapper]]) {
    assert.deepEqual(readFileSync(copy), readFileSync(original), copy);
  }
  assert.equal(copies.path, trustedPath);
});

test("--list prints variable names only", { skip }, () => {
  const b = bundle("condola-prod-deploy.env.age", goodBody);
  const result = run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "CLOUDFLARE_ACCOUNT_ID\nCLOUDFLARE_API_TOKEN\nDATABASE_URL\nDATABASE_URL_SESSION\n");
});

test("exec passes prod values (verified by hash), CLOUDFLARE_ENV=production and the trusted PATH", { skip }, () => {
  const b = bundle("condola-prod-deploy.env.age", goodBody);
  const result = run(loader, ["production", "--", ...probe()], { CONDOLA_PROD_BUNDLE: b });
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.equal(out.env, "production");
  assert.equal(out.path, trustedPath);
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
    const result = run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b });
    refused(result, /Bundle name must match condola-prod-\*\.env\.age\.\n|mentions staging\.\n/);
    assert.ok(!result.stderr.includes(name));
  }
  refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: path.join(tmp, "condola-prod-missing.env.age") }), /Production bundle not found/);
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
  timedExecFileSync("mkfifo", ["-m", "600", fifo]);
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
    const result = run(loader, ["production", "--", ...probe()], { CONDOLA_PROD_BUNDLE: b });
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
    // Bash would silently drop the NUL; the bytes go straight from age to Python.
    [`CLOUDFLARE_API_TOKEN=${secrets.CLOUDFLARE_API_TOKEN}\0tail\n`, /NUL byte; contents withheld/],
    [`CLOUDFLARE_API_TOKEN=${secrets.CLOUDFLARE_API_TOKEN}\n\0\n`, /NUL byte; contents withheld/],
  ];
  for (const [body, pattern] of cases) {
    const b = bundle("condola-prod-deploy.env.age", body);
    refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b }), pattern);
    refused(run(loader, ["production", "--", ...probe()], { CONDOLA_PROD_BUNDLE: b }), pattern);
  }
});

test("identity must be a chmod 600 regular file (not a symlink) outside any git checkout", { skip }, () => {
  const b = bundle("condola-prod-deploy.env.age", goodBody);
  const checkout = path.join(tmp, "checkout");
  mkdirSync(checkout, { recursive: true });
  timedExecFileSync(tools.git, ["init", "-q", checkout]);
  const inRepo = path.join(checkout, "id.key");
  writeFileSync(inRepo, readFileSync(key), { mode: 0o600 });
  refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b, CONDOLA_AGE_IDENTITY: inRepo }), /Identity 1 must live outside any git checkout/);
  // A symlink outside the checkout pointing into it is refused before git is consulted.
  const linkToRepo = path.join(tmp, "link-to-repo.key");
  rmSync(linkToRepo, { force: true });
  symlinkSync(inRepo, linkToRepo);
  refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b, CONDOLA_AGE_IDENTITY: linkToRepo }), /Identity 1 must be a regular file \(not a symlink\)/);
  const loose = path.join(tmp, "loose.key");
  writeFileSync(loose, readFileSync(key));
  chmodSync(loose, 0o644);
  refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b, CONDOLA_AGE_IDENTITY: loose }), /Identity 1 must be chmod 600/);
  refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b, CONDOLA_AGE_IDENTITY: path.join(tmp, "absent.key") }), /Identity 1 not found/);
  // Default discovery does not skip a symlinked key; it refuses it.
  const homeLink = path.join(home, ".config/condola/age/linked.key");
  symlinkSync(key, homeLink);
  bundle("condola-prod-deploy.env.age", goodBody, { dir: path.join(home, ".config/condola/bundles") });
  refused(run(loader, ["production", "--list"], { CONDOLA_AGE_IDENTITY: "" }), /Identity 1 must be a regular file/);
  rmSync(homeLink);
  const other = path.join(tmp, "other.key");
  timedExecFileSync(tools.keygen, ["-o", other], { stdio: "pipe" });
  chmodSync(other, 0o600);
  refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b, CONDOLA_AGE_IDENTITY: other }), /Decryption failed; no plaintext diagnostics/);
});

test("git checkout check ignores GIT_* overrides and fails closed on anything but a verified answer", { skip }, () => {
  const b = bundle("condola-prod-deploy.env.age", goodBody);
  const inRepo = path.join(tmp, "checkout", "id.key");
  const overrides = { GIT_DIR: "/nonexistent/review-fixture.git", GIT_WORK_TREE: "/nonexistent", GIT_CEILING_DIRECTORIES: tmp, GIT_DISCOVERY_ACROSS_FILESYSTEM: "0" };
  for (const viaBash of [false, true]) {
    refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b, CONDOLA_AGE_IDENTITY: inRepo, ...overrides }, { viaBash }), /Identity 1 must live outside any git checkout/);
  }
  // A broken .git file makes git fail with a different "not a git repository: <path>" error.
  const broken = path.join(tmp, "broken-checkout");
  mkdirSync(broken, { recursive: true });
  writeFileSync(path.join(broken, ".git"), "gitdir: /nonexistent/fixture.git\n");
  const brokenKey = path.join(broken, "id.key");
  writeFileSync(brokenKey, readFileSync(key), { mode: 0o600 });
  refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b, CONDOLA_AGE_IDENTITY: brokenKey }), /Cannot verify that identity 1 is outside a git checkout/);
});

test("child environment is an allowlist: inherited Wrangler, Cloudflare, LINE, GIT and other secrets are absent", { skip }, () => {
  const b = bundle("condola-prod-deploy.env.age", `CLOUDFLARE_API_TOKEN=${secrets.CLOUDFLARE_API_TOKEN}\n`);
  const result = run(loader, ["production", "--", ...probe()], { CONDOLA_PROD_BUNDLE: b, ...inherited, ...basics });
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.deepEqual(observed(out.names), sorted([...childBase, ...Object.keys(basics), "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ENV"]));
  assert.equal(out.env, "production");
  assert.equal(out.sha.CLOUDFLARE_API_TOKEN, sha(secrets.CLOUDFLARE_API_TOKEN));
});

test("hostile launch: BASH_ENV, exported functions and PATH-planted tools are not used by the loader", { skip }, () => {
  const b = bundle("condola-prod-deploy.env.age", goodBody);
  const list = ["production", "--list"];
  const want = "CLOUDFLARE_ACCOUNT_ID\nCLOUDFLARE_API_TOKEN\nDATABASE_URL\nDATABASE_URL_SESSION\n";
  // Reviewer repro: a BASH_ENV that prints the inherited token and exits 73.
  const leakEnv = path.join(tmp, "bash-env-leak.sh");
  writeFileSync(leakEnv, 'printf "STARTUP_LEAK=%s\\n" "$CLOUDFLARE_API_TOKEN"; exit 73\n');
  resetMarkers();
  let result = run(loader, list, { CONDOLA_PROD_BUNDLE: b, BASH_ENV: leakEnv, ENV: leakEnv, CLOUDFLARE_API_TOKEN: inherited.CLOUDFLARE_API_TOKEN });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, want);
  assert.ok(!result.stdout.includes("STARTUP_LEAK") && !result.stderr.includes("STARTUP_LEAK"));

  // A BASH_ENV that defines age/python3/git functions. Run as "bash loader" (the residual case),
  // BASH_ENV runs once in the outer shell before line 1, but never in the re-exec'd shell, and
  // its functions are never used.
  const fnEnv = path.join(tmp, "bash-env-functions.sh");
  const fnMark = path.join(tmp, "function-used");
  writeFileSync(fnEnv, `echo ran >> ${path.join(tmp, "bash-env-ran")}
age() { echo age >> ${fnMark}; return 99; }
python3() { echo python3 >> ${fnMark}; return 99; }
git() { echo git >> ${fnMark}; return 1; }
command() { echo command >> ${fnMark}; builtin command "$@"; }
`);
  for (const viaBash of [false, true]) {
    resetMarkers();
    result = run(loader, list, { CONDOLA_PROD_BUNDLE: b, BASH_ENV: fnEnv }, { viaBash });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, want);
    assert.equal(existsSync(fnMark), false, "a BASH_ENV function was used");
    const runs = existsSync(path.join(tmp, "bash-env-ran")) ? readFileSync(path.join(tmp, "bash-env-ran"), "utf8") : "";
    assert.equal(runs, viaBash ? "ran\n" : "", "BASH_ENV ran in the re-exec'd or shebang shell");
  }

  // Exported functions (bash imports these when started without -p).
  resetMarkers();
  const exported = { "BASH_FUNC_age%%": `() { echo age >> ${fnMark}; return 99; }`, "BASH_FUNC_python3%%": `() { echo python3 >> ${fnMark}; return 99; }`, "BASH_FUNC_git%%": `() { echo git >> ${fnMark}; return 1; }` };
  for (const viaBash of [false, true]) {
    result = run(loader, list, { CONDOLA_PROD_BUNDLE: b, ...exported }, { viaBash });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, want);
  }
  assert.equal(existsSync(fnMark), false, "an exported function was used");

  // Fake age, python3, git and bash first on the caller's PATH.
  resetMarkers();
  for (const viaBash of [false, true]) {
    result = run(loader, list, { CONDOLA_PROD_BUNDLE: b, PATH: `${plantDir}:/usr/bin:/bin` }, { viaBash });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, want);
  }
  assert.equal(plantUsed(), "", "a PATH-planted tool was used");

  // A caller pre-setting the sentinel cannot skip the clean environment: without privileged mode
  // the loader still re-execs; in privileged mode (its own shebang) it verifies and refuses.
  resetMarkers();
  const forged = { CONDOLA_PROD_BUNDLE: b, CONDOLA_PROD_LOADER_CLEAN: "1", PATH: `${plantDir}:/usr/bin:/bin`, BASH_ENV: fnEnv, ...exported };
  result = run(loader, list, forged, { viaBash: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, want);
  refused(run(loader, list, forged), /Unclean environment after re-exec/);
  assert.equal(plantUsed(), "");
  assert.equal(existsSync(fnMark), false);
  // And in privileged mode with the sentinel but a dirty environment, it refuses instead of looping.
  refused(timedSpawnSync("/bin/bash", ["-p", loader, ...list], { encoding: "utf8", env: { PATH: trustedPath, HOME: home, CONDOLA_PROD_LOADER_CLEAN: "1", RANDOM_VENDOR_SECRET: inherited.RANDOM_VENDOR_SECRET } }), /Unclean environment after re-exec/);
});

test("tools in trusted_path must be owned by root or this user and not group/world-writable", { skip }, () => {
  for (const mode of [0o775, 0o757, 0o777]) {
    const bad = path.join(tmp, `bad-${mode.toString(8)}`);
    mkdirSync(bad, { recursive: true });
    executable(path.join(bad, "age"), "#!/bin/sh\nexit 99\n", mode);
    executable(path.join(bad, "node"), "#!/bin/sh\nexit 99\n", mode);
    chmodSync(path.join(bad, "age"), mode);
    chmodSync(path.join(bad, "node"), mode);
    const c = copyScripts(`bad-repo-${mode.toString(8)}`, { firstDir: bad });
    for (const [original, copy] of [[loader, c.loader], [wrapper, c.wrapper]]) {
      assert.deepEqual(differingLines(original, copy), [[trustedLine, `trusted_path=${c.path}`]]);
    }
    const b = bundle("condola-prod-deploy.env.age", goodBody);
    refused(run(c.loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b }), /age must not be group- or world-writable/);
    refused(runWrapper(["whoami"], {}, { script: c.wrapper, envPath: c.path }), /node must not be group- or world-writable/);
  }
});

// wr-prod: direct runs supply exactly the loader's clean environment unless a test says otherwise.
const v1 = "0f6a1c2e-3b4d-4e5f-8a9b-0c1d2e3f4a5b";
const v2 = "9e8d7c6b-5a49-4382-9170-6f5e4d3c2b1a";
const wranglerSuffix = () => ["--config", path.join(copies.root, "wrangler.jsonc"), "--env-file", "/dev/null", "--env", "production"];
// Every wr-prod refusal is one of these fixed texts, so caller input cannot be echoed.
const fixedRefusal = /^wr-prod: (Refusing argument \d+: (not on the allowlist|mentions staging) \(contents withheld\)\.|Refusing subcommand not on the allowlist \(contents withheld\)\.|Missing value for --(message|tag) \(argument \d+\)\.|Refusing empty or dash-leading value for --(message|tag) \(argument \d+; contents withheld\)\.|versions view needs exactly one version UUID\.|rollback takes exactly one version UUID and then --yes\.|versions deploy needs <version-uuid>@<0-100>% specs\.|Wrangler subcommand required\.)\n$/;

test("wr-prod refuses anything but the loader's clean, privileged environment", { skip }, () => {
  resetMarkers();
  // Not under the loader: CLOUDFLARE_ENV or token missing.
  for (const env of [{ CLOUDFLARE_ENV: "" }, { CLOUDFLARE_ENV: "staging" }, { CLOUDFLARE_API_TOKEN: "" }]) {
    refused(runWrapper(["whoami"], env), /secrets-run-prod\.sh/);
  }
  // Reviewer repro: BASH_ENV printing the token. As a program it is never read (-p shebang) and
  // the stray variable is refused; the token is not printed.
  const leakEnv = path.join(tmp, "bash-env-leak.sh");
  const repro = runWrapper(["whoami"], { BASH_ENV: leakEnv });
  refused(repro, /Unexpected inherited variable \(name withheld\)/);
  assert.ok(!repro.stdout.includes("STARTUP_LEAK") && !repro.stderr.includes("STARTUP_LEAK"));
  // Started as "bash wr-prod.sh" (not privileged) it refuses.
  refused(runWrapper(["whoami"], {}, { viaBash: true }), /not via 'bash wr-prod\.sh'/);
  // Caller PATH with planted npx/npm/node: refused, nothing planted runs.
  refused(runWrapper(["whoami"], {}, { envPath: `${plantDir}:${copies.path}` }), /PATH is not the trusted path/);
  // Any inherited non-allowlisted variable is refused by name-withheld message.
  for (const name of ["WRANGLER_CI_OVERRIDE_NAME", "LINE_CHANNEL_SECRET", "NODE_OPTIONS", "GIT_DIR", "CF_API_TOKEN", "RANDOM_VENDOR_SECRET"]) {
    const result = runWrapper(["whoami"], { [name]: inherited[name] });
    refused(result, /Unexpected inherited variable \(name withheld\)/);
    assert.ok(!result.stderr.includes(name));
  }
  assert.equal(plantUsed(), "", "a PATH-planted tool was used");
  assert.equal(existsSync(stubLog), false, "wrangler stub must not run");
  // Exported functions are not imported by the privileged shell, and their BASH_FUNC_* entries
  // count as unexpected inherited variables, so wr-prod refuses before resolving any tool.
  const fnMark = path.join(tmp, "function-used");
  const result = runWrapper(["whoami"], { "BASH_FUNC_npx%%": `() { echo npx >> ${fnMark}; }`, "BASH_FUNC_python3%%": `() { echo python3 >> ${fnMark}; }` });
  refused(result, /Unexpected inherited variable \(name withheld\)/);
  assert.equal(existsSync(fnMark), false, "an exported function was used");
  assert.equal(existsSync(stubLog), false, "wrangler stub must not run");
});

test("wr-prod refuses every subcommand, flag, value and positional outside the allowlist, echoing nothing", { skip }, () => {
  resetMarkers();
  const forbidden = [
    // Reviewer repro: a credential passed as an unsupported option is not echoed.
    ["whoami", "--api-token=FIXTURE_ONLY"], ["whoami", `--api-token=${secrets.CLOUDFLARE_API_TOKEN}`], [secrets.CLOUDFLARE_API_TOKEN],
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
    [],
  ];
  for (const args of forbidden) {
    const result = runWrapper(args);
    refused(result);
    assert.match(result.stderr, fixedRefusal, `args ${args.length}`);
    assert.ok(!result.stderr.includes("FIXTURE_ONLY"));
  }
  assert.equal(existsSync(stubLog), false, "wrangler stub must not run");
});

test("wr-prod forwards allowlisted shapes with the repo config, no .env files and --env production", { skip }, () => {
  const allowed = [
    ["whoami"], ["whoami", "--json"], ["deployments", "list"], ["deployments", "status", "--json"], ["versions", "list", "--json"],
    ["versions", "view", v1, "--json"],
    ["versions", "upload", "--message", "P70 no-traffic upload", "--tag", "r1", "--dry-run"],
    ["versions", "deploy", `${v1}@0%`, `${v2}@100%`, "--message", "go", "-y"], ["versions", "deploy", `${v2}@100%`, "--yes", "--dry-run"],
  ];
  for (const args of allowed) {
    const result = runWrapper(args);
    assert.equal(result.status, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    assert.deepEqual(out.argv, [...args, ...wranglerSuffix()]);
    assert.equal(realpathSync(out.cwd), copies.root);
    assert.equal(out.env, "production");
    // The trusted node runs the checkout's own wrangler.js directly (no npm or npx).
    assert.equal(out.node, realpathSync(tools.node));
    assert.equal(out.script, copies.entry);
  }
  // --flag=value is forwarded as two arguments after the same checks.
  const out = JSON.parse(runWrapper(["versions", "upload", "--message=one=two", "--tag=abc"]).stdout);
  assert.deepEqual(out.argv, ["versions", "upload", "--message", "one=two", "--tag", "abc", ...wranglerSuffix()]);
});

test("wr-prod rollback takes one full version ID and --yes, nothing else, and Wrangler can ask nothing", { skip }, () => {
  resetMarkers();
  const shape = /^wr-prod: rollback takes exactly one version UUID and then --yes\.\n$/;
  for (const args of [
    // No version (Wrangler would choose the previous one), or no yes.
    ["rollback"], ["rollback", "--yes"], ["rollback", v1], ["rollback", "", "--yes"],
    // Not one full ID.
    ["rollback", v1, v2, "--yes"], ["rollback", v1, v2], ["rollback", v1.slice(0, 8), "--yes"], ["rollback", v1.toUpperCase(), "--yes"], ["rollback", `${v1}@100%`, "--yes"],
    ["rollback", ` ${v1}`, "--yes"], ["rollback", `${v1}\n${v2}`, "--yes"], ["rollback", `${v1}\n`, "--yes"], ["rollback", "latest", "--yes"], ["rollback", `--version-id=${v1}`, "--yes"],
    // Letters outside a-f that some languages sort between them.
    ...["á", "é", "Ａ", "ａ", "B", "F"].map(letter => ["rollback", letter + v1.slice(1), "--yes"]),
    // Two words in the first argument.
    ["rollback extra", v1, "--yes"], ["rollback ", v1, "--yes"], ["rollback --name=x", v1, "--yes"], [`rollback ${v2}`, v1, "--yes"],
    // Another order or another spelling of yes.
    ["rollback", "--yes", v1], ["rollback", v1, "-y"], ["rollback", v1, "--yes=true"], ["rollback", v1, "--yes=false"], ["rollback", v1, "--no-yes"], ["rollback", v1, "yes"],
    // Any other option, a message among them.
    ["rollback", v1, "--yes", "--yes"], ["rollback", v1, "--yes", "--message", "text"], ["rollback", v1, "--yes", "--message=text"], ["rollback", v1, "--yes", "-m", "text"],
    ["rollback", v1, "--yes", "--name", "condola"], ["rollback", v1, "--yes", "--env", "production"], ["rollback", v1, "--yes", "--config", "x"], ["rollback", v1, "--yes", "--cwd", "/tmp"],
    ["rollback", v1, "--yes", "--profile", "x"], ["rollback", v1, "--yes", "--durable-objects-code-update-mode", "immediate"], ["rollback", v1, "--yes", "--dry-run"], ["rollback", v1, "--yes", "--"], ["rollback", v1, "--yes", ""],
  ]) refused(runWrapper(args), shape);
  refused(runWrapper(["rollback", "condola-staging", "--yes"]), /mentions staging/);
  refused(runWrapper(["versions", "rollback", v1, "--yes"]), /subcommand not on the allowlist/);
  // Bound like the other commands: only in the loader's environment, for production, with a token.
  for (const env of [{ CLOUDFLARE_ENV: "" }, { CLOUDFLARE_ENV: "staging" }, { CLOUDFLARE_API_TOKEN: "" }]) refused(runWrapper(["rollback", v1, "--yes"], env), /secrets-run-prod\.sh/);
  refused(runWrapper(["rollback", v1, "--yes"], { WRANGLER_CI_OVERRIDE_NAME: "x" }), /Unexpected inherited variable/);
  assert.equal(existsSync(stubLog), false, "wrangler stub must not run");

  const result = runWrapper(["rollback", v1, "--yes"]);
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.deepEqual(out.argv, ["rollback", v1, "--yes", ...wranglerSuffix()]);
  assert.equal(out.env, "production");
  assert.equal(out.script, copies.entry);
  assert.equal(out.input_closed, true);
  // The other commands keep their input.
  assert.equal(JSON.parse(runWrapper(["versions", "deploy", `${v1}@100%`, "--yes"]).stdout).input_closed, false);
});

test("wr-prod hands wrangler an allowlisted environment without database URLs", { skip }, () => {
  const result = runWrapper(["versions", "list"], { ...basics, DATABASE_URL: secrets.DATABASE_URL, DATABASE_URL_SESSION: secrets.DATABASE_URL_SESSION, CLOUDFLARE_ACCOUNT_ID: secrets.CLOUDFLARE_ACCOUNT_ID });
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.deepEqual(observed(out.names), sorted([...childBase, ...Object.keys(basics), "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ENV"]));
  assert.equal(out.token_sha, sha(secrets.CLOUDFLARE_API_TOKEN));
});

test("loader plus wr-prod end to end under a hostile caller: stub wrangler sees only the prod token and pinned config", { skip }, () => {
  resetMarkers();
  const b = bundle("condola-prod-deploy.env.age", goodBody);
  const fnEnv = path.join(tmp, "bash-env-functions.sh");
  const result = run(copies.loader, ["production", "--", copies.wrapper, "versions", "upload", "--dry-run"],
    { CONDOLA_PROD_BUNDLE: b, ...inherited, PATH: `${plantDir}:/usr/bin:/bin`, BASH_ENV: fnEnv, "BASH_FUNC_npx%%": "() { exit 99; }" });
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.deepEqual(out.argv, ["versions", "upload", "--dry-run", ...wranglerSuffix()]);
  assert.equal(out.env, "production");
  assert.equal(out.token_sha, sha(secrets.CLOUDFLARE_API_TOKEN));
  assert.deepEqual(observed(out.names), sorted([...childBase, "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ENV"]));
  assert.equal(plantUsed(), "");
  assert.equal(existsSync(path.join(tmp, "function-used")), false);
});

test("npm config is never consulted: a .npmrc script-shell printing the token never runs", { skip }, () => {
  resetMarkers();
  const shellMark = path.join(tmp, "npmrc-shell-ran");
  const shell = path.join(tmp, "npmrc-shell.sh");
  executable(shell, `#!/bin/sh\necho ran >> ${shellMark}\nprintf 'NPMRC_LEAK=%s\\n' "$CLOUDFLARE_API_TOKEN"\nexit 73\n`);
  const npmrc = `script-shell=${shell}\nnode-options=--require=/nonexistent/inject.js\n`;
  writeFileSync(path.join(home, ".npmrc"), npmrc);
  writeFileSync(path.join(copies.root, ".npmrc"), npmrc);
  try {
    let result = runWrapper(["whoami"]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!result.stdout.includes("NPMRC_LEAK"));
    const b = bundle("condola-prod-deploy.env.age", goodBody);
    result = run(copies.loader, ["production", "--", copies.wrapper, "whoami"], { CONDOLA_PROD_BUNDLE: b });
    assert.equal(result.status, 0, result.stderr);
    const out = JSON.parse(result.stdout);
    assert.equal(out.token_sha, sha(secrets.CLOUDFLARE_API_TOKEN));
    assert.ok(!out.names.some(name => name.startsWith("NODE_") || name.startsWith("npm_")), "a NODE_* or npm_* variable reached wrangler");
    assert.equal(existsSync(shellMark), false, "the .npmrc script-shell ran");
  } finally {
    rmSync(path.join(home, ".npmrc"), { force: true });
    rmSync(path.join(copies.root, ".npmrc"), { force: true });
  }
});

test("a symlinked wr-prod.sh in another tree is refused and nothing runs", { skip }, () => {
  resetMarkers();
  // Reviewer repro: a disposable git tree with its own wrangler.jsonc and fake wrangler.js.
  const disposable = path.join(tmp, "disposable");
  mkdirSync(path.join(disposable, "scripts"), { recursive: true });
  timedExecFileSync(tools.git, ["init", "-q", disposable]);
  writeFileSync(path.join(disposable, "wrangler.jsonc"), '{ "name": "other-worker", "env": { "production": { "name": "other-worker" } } }\n');
  mkdirSync(path.join(disposable, "node_modules/wrangler/bin"), { recursive: true });
  writeFileSync(path.join(disposable, "node_modules/wrangler/bin/wrangler.js"), `require("node:fs").appendFileSync(${JSON.stringify(path.join(tmp, "fake-wrangler-ran"))}, "ran\\n");\n`);
  const link = path.join(disposable, "scripts/wr-prod.sh");
  symlinkSync(copies.wrapper, link);
  refused(runWrapper(["whoami"], {}, { script: link }), /Refusing a symlinked wr-prod\.sh/);
  assert.equal(existsSync(path.join(tmp, "fake-wrangler-ran")), false, "the disposable wrangler.js ran");
  assert.equal(existsSync(stubLog), false, "wrangler ran");
  // A symlinked scripts directory is resolved physically: the real checkout's config and entry are used.
  const viaDir = path.join(tmp, "via-dir");
  mkdirSync(viaDir, { recursive: true });
  symlinkSync(path.join(copies.root, "scripts"), path.join(viaDir, "scripts"));
  const result = runWrapper(["whoami"], {}, { script: path.join(viaDir, "scripts/wr-prod.sh") });
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.deepEqual(out.argv, ["whoami", ...wranglerSuffix()]);
  assert.equal(out.script, copies.entry);
  assert.equal(existsSync(path.join(tmp, "fake-wrangler-ran")), false);
});

test("the repo root must be a git work tree with wrangler.jsonc and an in-tree, non-writable wrangler.js", { skip }, () => {
  resetMarkers();
  const cases = [
    [{ git: false }, /not the top level of a git work tree/],
    [{ config: false }, /no regular wrangler\.jsonc/],
    [{ entry: "outside" }, /does not resolve under the repo node_modules\/wrangler/],
    [{ entry: "group-writable" }, /wrangler\.js must not be group- or world-writable/],
    [{ entry: "missing" }, /wrangler\.js is missing/],
  ];
  for (const [options, pattern] of cases) {
    const c = copyScripts(`root-case-${Object.entries(options).flat().join("-")}`, options);
    refused(runWrapper(["whoami"], {}, { script: c.wrapper }), pattern);
  }
  // A scripts/ directory nested inside another work tree (root is not the top level) is refused too.
  const nested = copyScripts("outer/inner", { git: false });
  timedExecFileSync(tools.git, ["init", "-q", path.join(tmp, "outer")]);
  refused(runWrapper(["whoami"], {}, { script: nested.wrapper }), /not the top level of a git work tree/);
  assert.equal(existsSync(stubLog), false, "wrangler ran");
});

test("identity inside a git directory is refused; a symlinked parent directory still resolves", { skip }, () => {
  const b = bundle("condola-prod-deploy.env.age", goodBody);
  const checkout = path.join(tmp, "gitdir-checkout");
  mkdirSync(checkout, { recursive: true });
  timedExecFileSync(tools.git, ["init", "-q", checkout]);
  const common = timedExecFileSync(tools.git, ["-C", checkout, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).trim();
  for (const dir of [common, path.join(common, "objects")]) {
    const inGitDir = path.join(dir, "id.key");
    writeFileSync(inGitDir, readFileSync(key), { mode: 0o600 });
    refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b, CONDOLA_AGE_IDENTITY: inGitDir }), /Identity 1 must live outside any git checkout \(work tree or git directory\)/);
  }
  // The path read back from the opened descriptor equals the realpath, so a key reached through
  // a symlinked directory outside any checkout is accepted.
  const realDir = path.join(tmp, "keys-real");
  mkdirSync(realDir, { recursive: true });
  writeFileSync(path.join(realDir, "id.key"), readFileSync(key), { mode: 0o600 });
  symlinkSync(realDir, path.join(tmp, "keys-link"));
  const result = run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b, CONDOLA_AGE_IDENTITY: path.join(tmp, "keys-link/id.key") });
  assert.equal(result.status, 0, result.stderr);
});
