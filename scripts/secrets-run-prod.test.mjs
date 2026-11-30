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
};
const leakable = [...Object.values(secrets), ...Object.values(inherited).filter(v => v !== "staging")];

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
  writeFileSync(path.join(stubDir, "npx"), `#!${tools.python}
import hashlib, json, os, sys
open(${JSON.stringify(stubLog)}, "a").write("ran\\n")
token = os.environ.get("CLOUDFLARE_API_TOKEN")
print(json.dumps({
    "argv": sys.argv[1:], "cwd": os.getcwd(), "env": os.environ.get("CLOUDFLARE_ENV"),
    "token_sha": hashlib.sha256(token.encode()).hexdigest() if token else None,
    "db": sorted(k for k in os.environ if k.startswith("DATABASE_URL")),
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
    env: { PATH: stub ? `${stubDir}:${basePath}` : basePath, HOME: home, CONDOLA_AGE_IDENTITY: key, ...env },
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
const probe = ["python3", "-c", `
import hashlib, json, os
print(json.dumps({
    "names": sorted(k for k in os.environ if k.startswith(("CLOUDFLARE_", "CF_", "DATABASE_URL", "SUPABASE_", "NEXT_PUBLIC_SUPABASE_", "CRON_"))),
    "env": os.environ.get("CLOUDFLARE_ENV"),
    "sha": {k: hashlib.sha256(os.environ[k].encode()).hexdigest() for k in ("CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "DATABASE_URL", "DATABASE_URL_SESSION") if k in os.environ},
}))`];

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
  assert.deepEqual(out.names, ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ENV", "DATABASE_URL", "DATABASE_URL_SESSION"]);
  for (const [k, v] of Object.entries(secrets)) assert.equal(out.sha[k], sha(v), k);
});

test("default bundle path and identity discovery resolve under HOME/.config/condola", { skip }, () => {
  const fakeHomeKey = path.join(home, ".config/condola/age/prod.key");
  writeFileSync(fakeHomeKey, readFileSync(key), { mode: 0o600 });
  bundle("condola-prod-deploy.env.age", goodBody, { dir: path.join(home, ".config/condola/bundles") });
  const result = run(loader, ["production", "--list"], { CONDOLA_AGE_IDENTITY: "" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^CLOUDFLARE_ACCOUNT_ID\n/);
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

test("non-600 or non-regular bundles are refused", { skip }, () => {
  for (const mode of [0o644, 0o640, 0o400, 0o700]) {
    const b = bundle("condola-prod-deploy.env.age", goodBody, { mode });
    refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b }), /chmod 600/);
  }
  const real = bundle("condola-prod-real.env.age", goodBody);
  const link = path.join(tmp, "condola-prod-link.env.age");
  rmSync(link, { force: true });
  symlinkSync(real, link);
  refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: link }), /regular file/);
  const dir = path.join(tmp, "condola-prod-dir.env.age");
  mkdirSync(dir, { recursive: true });
  refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: dir }), /regular file/);
});

test("values naming condola-staging are refused without printing them", { skip }, () => {
  for (const value of ["https://condola-staging.workers.dev", "postgres://x@db/CONDOLA-STAGING"]) {
    const b = bundle("condola-prod-deploy.env.age", `CLOUDFLARE_API_TOKEN=${secrets.CLOUDFLARE_API_TOKEN}\nDATABASE_URL=${value}\n`);
    const result = run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b });
    refused(result, /Forbidden or invalid value for DATABASE_URL/);
    assert.ok(!result.stderr.includes(value));
  }
});

test("non-allowlisted names are refused by name, never by value", { skip }, () => {
  for (const name of ["SUPABASE_SERVICE_ROLE_KEY", "CLOUDFLARE_API_TOKEN_PROD", "ID_DOC_HMAC_KEY", "CLOUDFLARE_ENV", "PATH"]) {
    const value = fake("extra");
    const b = bundle("condola-prod-deploy.env.age", `${goodBody}${name}=${value}\n`);
    const result = run(loader, ["production", "--", ...probe], { CONDOLA_PROD_BUNDLE: b });
    refused(result, new RegExp(`Variable not allowed in a production bundle: ${name}\\n`));
    assert.ok(!result.stderr.includes(value));
  }
});

test("missing token, invalid records, duplicates and CR are refused", { skip }, () => {
  const cases = [
    [`CLOUDFLARE_ACCOUNT_ID=${secrets.CLOUDFLARE_ACCOUNT_ID}\n`, /no CLOUDFLARE_API_TOKEN/],
    [`CLOUDFLARE_API_TOKEN=\n`, /no CLOUDFLARE_API_TOKEN/],
    ["", /no CLOUDFLARE_API_TOKEN/],
    [`${goodBody}export X=1\n`, /Invalid NAME=value record/],
    [`${goodBody}${secrets.CLOUDFLARE_API_TOKEN}\n`, /Invalid NAME=value record; contents withheld/],
    [`${goodBody}CLOUDFLARE_API_TOKEN=${secrets.CLOUDFLARE_API_TOKEN}\n`, /Duplicate variable name: CLOUDFLARE_API_TOKEN/],
    [`CLOUDFLARE_API_TOKEN=${secrets.CLOUDFLARE_API_TOKEN}\r\n`, /Forbidden or invalid value for CLOUDFLARE_API_TOKEN/],
  ];
  for (const [body, pattern] of cases) {
    const b = bundle("condola-prod-deploy.env.age", body);
    refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b }), pattern);
  }
});

test("identity must be chmod 600 and outside any git checkout", { skip }, () => {
  const b = bundle("condola-prod-deploy.env.age", goodBody);
  const checkout = path.join(tmp, "checkout");
  mkdirSync(checkout, { recursive: true });
  execFileSync(tools.git, ["init", "-q", checkout]);
  const inRepo = path.join(checkout, "id.key");
  writeFileSync(inRepo, readFileSync(key), { mode: 0o600 });
  refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b, CONDOLA_AGE_IDENTITY: inRepo }), /outside any git checkout/);
  const loose = path.join(tmp, "loose.key");
  writeFileSync(loose, readFileSync(key));
  chmodSync(loose, 0o644);
  refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b, CONDOLA_AGE_IDENTITY: loose }), /chmod 600/);
  const other = path.join(tmp, "other.key");
  execFileSync(tools.keygen, ["-o", other], { stdio: "pipe" });
  chmodSync(other, 0o600);
  refused(run(loader, ["production", "--list"], { CONDOLA_PROD_BUNDLE: b, CONDOLA_AGE_IDENTITY: other }), /Decryption failed; no plaintext diagnostics/);
});

test("inherited staging and sensitive variables are stripped from the child", { skip }, () => {
  const b = bundle("condola-prod-deploy.env.age", `CLOUDFLARE_API_TOKEN=${secrets.CLOUDFLARE_API_TOKEN}\n`);
  const result = run(loader, ["production", "--", ...probe], { CONDOLA_PROD_BUNDLE: b, ...inherited });
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.deepEqual(out.names, ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ENV"]);
  assert.equal(out.env, "production");
  assert.equal(out.sha.CLOUDFLARE_API_TOKEN, sha(secrets.CLOUDFLARE_API_TOKEN));
});

test("wr-prod refuses to run outside the prod loader", { skip }, () => {
  rmSync(stubLog, { force: true });
  for (const env of [{}, { CLOUDFLARE_ENV: "staging", CLOUDFLARE_API_TOKEN: inherited.CLOUDFLARE_API_TOKEN }, { CLOUDFLARE_ENV: "production" }, { CLOUDFLARE_ENV: "production", CLOUDFLARE_API_TOKEN: "" }]) {
    refused(run(wrapper, ["deploy"], env, { stub: true }), /secrets-run-prod\.sh/);
  }
  assert.equal(existsSync(stubLog), false, "wrangler stub must not run");
});

test("wr-prod refuses env, name, config, -- and staging arguments", { skip }, () => {
  rmSync(stubLog, { force: true });
  const env = { CLOUDFLARE_ENV: "production", CLOUDFLARE_API_TOKEN: secrets.CLOUDFLARE_API_TOKEN };
  const forbidden = [
    ["--env", "production"], ["--env=production"], ["--env-file", "x"], ["-e", "production"], ["-eproduction"], ["--e", "x"], ["--e=x"], ["-xe"],
    ["--name", "condola"], ["--name=condola"], ["-c", "wrangler.jsonc"], ["-cwrangler.jsonc"], ["--c=x"], ["--config", "x"], ["--config=x"], ["--configPath", "x"],
    ["deploy", "--"], ["deploy", "condola-staging"], ["versions", "upload", "--tag", "Staging-1"],
  ];
  for (const args of forbidden) {
    refused(run(wrapper, args, env, { stub: true }), /Refusing argument/);
  }
  refused(run(wrapper, [], env, { stub: true }), /arguments required/);
  assert.equal(existsSync(stubLog), false, "wrangler stub must not run");
});

test("wr-prod appends --env production and runs the repo wrangler under Node 22 from the repo root", { skip }, () => {
  const env = { CLOUDFLARE_ENV: "production", CLOUDFLARE_API_TOKEN: secrets.CLOUDFLARE_API_TOKEN, DATABASE_URL: secrets.DATABASE_URL };
  const result = run(wrapper, ["versions", "upload", "--dry-run"], env, { stub: true });
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.deepEqual(out.argv, ["-y", "-p", "node@22", "--", "node", "node_modules/wrangler/bin/wrangler.js", "versions", "upload", "--dry-run", "--env", "production"]);
  assert.equal(realpathSync(out.cwd), repo);
  assert.deepEqual(out.db, []);
});

test("loader plus wr-prod end to end: stub wrangler sees the prod token and --env production", { skip }, () => {
  const b = bundle("condola-prod-deploy.env.age", goodBody);
  const result = run(loader, ["production", "--", wrapper, "deploy", "--dry-run"], { CONDOLA_PROD_BUNDLE: b, ...inherited }, { stub: true });
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.deepEqual(out.argv.slice(-4), ["deploy", "--dry-run", "--env", "production"]);
  assert.equal(out.env, "production");
  assert.equal(out.token_sha, sha(secrets.CLOUDFLARE_API_TOKEN));
  assert.deepEqual(out.db, []);
});
