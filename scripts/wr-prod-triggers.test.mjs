import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

// "wr-prod.sh triggers deploy" on this machine only: a copy of the wrapper in a temp git repository, a stand-in
// for Cloudflare on 127.0.0.1 and a stand-in for Wrangler. Both work on one state file. Three lines of the
// copy differ from the original: trusted_path (as in wr-prod-privacy.test.mjs), cloudflare_api and triggers_seconds.
const repo = fileURLToPath(new URL("../", import.meta.url));
const original = readFileSync(join(repo, "scripts/wr-prod.sh"), "utf8");
const trustedLine = "trusted_path=/opt/homebrew/bin:/usr/bin:/bin";
const apiLine = "cloudflare_api=https://api.cloudflare.com/client/v4";
const limitLine = "triggers_seconds=120";
const account = "0123456789abcdef0123456789abcdef", token = "FIXTURE_ONLY_TOKEN";
const old = ["0 1 * * *", "0 19 * * *"], quarter = "7,22,37,52 * * * *", planned = [...old, quarter];

const which = (tool, path) => spawnSync("/bin/sh", ["-c", `command -v ${tool}`], { encoding: "utf8", env: { PATH: path } }).stdout.trim();
function owned(path) {
  if (!path) return false;
  const st = statSync(path);
  return (st.uid === 0 || st.uid === process.getuid()) && (st.mode & 0o022) === 0;
}

let root, trusted, server, api;
const asked = () => existsSync(join(root, "asked")) ? readFileSync(join(root, "asked"), "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
const deployed = () => existsSync(join(root, "deployed.json")) ? JSON.parse(readFileSync(join(root, "deployed.json"), "utf8")) : null;
const git = (...args) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const standIn = `
const fs = require("node:fs"), [dir, account, token] = process.argv.slice(1);
require("node:http").createServer((q, r) => {
  const s = JSON.parse(fs.readFileSync(dir + "/state.json", "utf8")), path = q.url.split("?")[0];
  const ran = fs.existsSync(dir + "/deployed.json"), name = path.split("/").at(-1);
  fs.appendFileSync(dir + "/asked", JSON.stringify({ method: q.method, url: q.url }) + "\\n");
  const send = (code, result, headers = {}) => { r.writeHead(code, { "content-type": "application/json", ...headers }); r.end(JSON.stringify({ success: code === 200, result })); };
  if (q.headers.authorization !== "Bearer " + token) return send(403);
  const fault = (ran ? s.faultAfter : s.fault)?.[name];
  if (fault === "redirect") return send(302, null, { location: "/elsewhere" });
  if (fault === "junk") { r.writeHead(200); return r.end("<html>"); }
  if (fault) return send(fault);
  if (path === "/accounts") return send(200, s.accounts.map(id => ({ id })));
  if (name === "schedules") return send(200, { schedules: s.times.map(cron => ({ cron })) });
  if (name === "subdomain") return send(200, { enabled: s.dev, previews_enabled: s.previews });
  if (name === "domains") return send(200, s.domains.map(hostname => ({ hostname, service: "condola-prod", ...s.domain })).concat({ hostname: "elsewhere.condola.app", service: "another" }));
  send(404);
}).listen(0, "127.0.0.1", function () { console.log(this.address().port); });
`;
// Does what state.json says a deploy does: by default it sets the times of the wrangler.jsonc it was given.
const wrangler = `
const fs = require("node:fs"), dir = ${"`${__dirname}/../../..`"}, file = dir + "/state.json", s = JSON.parse(fs.readFileSync(file, "utf8"));
fs.writeFileSync(dir + "/deployed.json", JSON.stringify({ argv: process.argv.slice(2), names: Object.keys(process.env).sort(), env: process.env.CLOUDFLARE_ENV, account: process.env.CLOUDFLARE_ACCOUNT_ID, terminal: Boolean(process.stdin.isTTY || process.stdout.isTTY) }));
const write = () => fs.writeFileSync(file, JSON.stringify({ ...s, times: ${JSON.stringify([...planned].reverse())}, ...s.deploy }));
// As the real one does, a second process does the work; here it hangs and would write later.
if (s.late) { require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => require('node:fs').writeFileSync(process.argv[1], process.argv[2]), 9000)", file, JSON.stringify({ ...s, times: ${JSON.stringify(planned)} })], { stdio: "inherit" }); setInterval(() => {}, 1000); }
else write();
console.log("\u26c5 deployed for account " + process.env.CLOUDFLARE_ACCOUNT_ID + " with " + process.env.CLOUDFLARE_API_TOKEN);
process.exitCode = s.exit ?? 0;
`;
const jsonc = (change = {}, crons = planned) => `{
  // a comment with "quotes", and one with an address: https://example.invalid/*
  "name": "condola", /* another */
  "env": { "staging": { "triggers": { "crons": ["1 1 1 1 1"] } }, "production": ${JSON.stringify({
    name: "condola-prod", workers_dev: false, triggers: { crons }, routes: [{ pattern: "app.condola.app", custom_domain: true }],
    vars: { CONDOLA_SITE_URL: "https://app.condola.app" }, ...change }, null, 2).replace(/\n}$/, ",\n}")} },
}
`;

before(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "wr-triggers-")));
  const write = (file, text, mode = 0o644) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), text, { mode }); };
  trusted = trustedLine.slice("trusted_path=".length);
  if (process.env.WR_PROD_TEST_LOCAL_TOOLS === "1" || ["python3", "node", "git"].some(tool => !owned(which(tool, trusted)))) {
    mkdirSync(join(root, "bin"));
    copyFileSync(process.execPath, join(root, "bin/node"));
    chmodSync(join(root, "bin/node"), 0o755);
    const lib = join(dirname(realpathSync(process.execPath)), "..", "lib");
    if (existsSync(lib)) symlinkSync(realpathSync(lib), join(root, "lib"), "dir");
    trusted = `${join(root, "bin")}:/usr/bin:/bin`;
  }
  mkdirSync(join(root, ".open-next/assets"), { recursive: true });
  write("config/partner-consent-documents.json", '{"privacy_version_provisional":false}\n');
  write("node_modules/wrangler/bin/wrangler.js", wrangler);
  server = spawn(process.execPath, ["-e", standIn, root, account, token], { stdio: ["ignore", "pipe", "inherit"] });
  api = `http://127.0.0.1:${await new Promise(done => server.stdout.once("data", data => done(String(data).trim())))}`;
  write("scripts/wr-prod.sh", original.replace(trustedLine, `trusted_path=${trusted}`).replace(apiLine, `cloudflare_api=${api}`).replace(limitLine, "triggers_seconds=6"), 0o755);
  write("wrangler.jsonc", jsonc());
  execFileSync("git", ["init", "-q", root]);
  git("add", "wrangler.jsonc", "scripts", "config");
  git("commit", "-qm", "release");
  git("tag", "-am", "release", "rel-20261231.1");
});
after(() => {
  server?.kill();
  if (root) rmSync(root, { recursive: true, force: true });
});

function run(args = ["triggers", "deploy"], change = {}, env = {}) {
  for (const file of ["asked", "deployed.json"]) rmSync(join(root, file), { force: true });
  writeFileSync(join(root, "state.json"), JSON.stringify({ accounts: [account], times: old, domains: ["app.condola.app"], dev: false, previews: false, ...change }));
  const result = spawnSync(join(root, "scripts/wr-prod.sh"), args, { cwd: tmpdir(), encoding: "utf8", timeout: 60000,
    env: { HOME: root, PATH: trusted, CLOUDFLARE_ENV: "production", CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account, DATABASE_URL: "FIXTURE_ONLY_DB", ...env } });
  assert.ifError(result.error);
  for (const secret of [token, account, "FIXTURE_ONLY_DB"]) assert.ok(!(result.stdout + result.stderr).includes(secret), "a token, an account or an address was printed");
  assert.ok(asked().every(q => q.method === "GET"), "the wrapper itself only reads");
  return result;
}
// Refused before anything was written.
function refused(result, pattern) {
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, pattern);
  assert.equal(deployed(), null, "Wrangler ran");
}
// A release whose wrangler.jsonc is another one; put back afterwards.
function withConfig(text, body, { tag = true } = {}) {
  const head = git("rev-parse", "HEAD");
  writeFileSync(join(root, "wrangler.jsonc"), text);
  git("commit", "-qam", "other");
  if (tag) git("tag", "rel-20261231.2");
  try { body(); } finally {
    if (tag) git("tag", "-d", "rel-20261231.2");
    git("reset", "-q", "--hard", head);
  }
}

test("only three lines of the test copy differ: where the tools are, where Cloudflare is and how long Wrangler may take", () => {
  const copy = readFileSync(join(root, "scripts/wr-prod.sh"), "utf8").split("\n"), lines = original.split("\n");
  assert.equal(lines.filter(line => line.startsWith("cloudflare_api=")).length, 1);
  assert.deepEqual(lines.filter((line, i) => line !== copy[i]).filter(line => line !== trustedLine), [apiLine, limitLine]);
});

test("triggers deploy shows the times, runs the one command, and reads the times back", () => {
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const ran = deployed();
  assert.deepEqual(ran.argv, ["triggers", "deploy", "--config", join(root, "wrangler.jsonc"), "--env-file", "/dev/null", "--env", "production"]);
  assert.equal(ran.env, "production");
  assert.equal(ran.account, account);
  assert.equal(ran.terminal, false);
  assert.ok(!ran.names.some(name => /^(DATABASE_URL|NODE_)/.test(name)));
  const said = result.stdout.split("\n");
  for (const line of ["times now: 0 1 * * * | 0 19 * * *", `times in wrangler.jsonc of this commit: ${planned.join(" | ")}`, `added: ${quarter}`, "removed: none",
    `times now, read back: ${[...planned].sort().join(" | ")}`]) assert.ok(said.includes("wr-prod: " + line), line + "\n" + result.stdout);
  assert.ok(result.stdout.indexOf("added:") < result.stdout.indexOf("deployed for"), "shown before the command");
  assert.match(result.stdout, new RegExp(`release rel-20261231\\.1, commit ${git("rev-parse", "HEAD")}, Worker condola-prod`));
  assert.match(result.stdout, /Done: the times are the ones in wrangler\.jsonc/);
});

test("nothing runs when the times stand there already; a time that goes away is named", () => {
  const same = run(undefined, { times: planned });
  assert.equal(same.status, 0, same.stderr);
  assert.equal(deployed(), null);
  assert.match(same.stdout, /Nothing to do/);
  assert.match(run(undefined, { times: [...old, "5 5 * * *"] }).stdout, /^wr-prod: removed: 5 5 \* \* \*$/m);
});

test("every other form of the command is refused, and nothing is read or run", () => {
  for (const args of [["triggers"], ["triggers", "deploy", "--dry-run"], ["triggers", "deploy", "--env", "production"], ["triggers", "deploy", "--env=staging"], ["triggers", "deploy", "--env", "dev"],
    ["triggers", "deploy", "-e", "x"], ["triggers", "deploy", "--config", "x"], ["triggers", "deploy", "--config=x"], ["triggers", "deploy", "-c", "x"], ["triggers", "deploy", "--cwd", "."],
    ["triggers", "deploy", "--name", "condola"], ["triggers", "deploy", "--triggers", "* * * * *"], ["triggers", "deploy", "--schedule=* * * * *"], ["triggers", "deploy", "--schedules", "x"],
    ["triggers", "deploy", "--routes", "x"], ["triggers", "deploy", "--route=x"], ["triggers", "deploy", "--zone-id", "x"], ["triggers", "deploy", "--env-file", "x"], ["triggers", "deploy", "--yes"],
    ["triggers", "deploy", "--json"], ["triggers", "deploy", "--message", "x"], ["triggers", "deploy", "--"], ["triggers", "deploy", ""], ["triggers", "deploy", "deploy"], ["triggers", "deploy", "condola-prod"],
    ["triggers", "list"], ["triggers", "Deploy"], ["triggers deploy"], ["--env", "production", "triggers", "deploy"]]) {
    refused(run(args), /^wr-prod: Refusing [^\n]*\n$/);
    assert.equal(asked().length, 0, args.join(" "));
  }
  refused(run(undefined, {}, { CLOUDFLARE_ENV: "staging" }), /CLOUDFLARE_ENV must be production/);
});

test("only the released commit with its own wrangler.jsonc", () => {
  const file = join(root, "wrangler.jsonc"), documents = join(root, "config/partner-consent-documents.json");
  writeFileSync(file, jsonc({}, ["* * * * *"]));
  try { refused(run(), /not the file of the released commit/); } finally { git("checkout", "-q", "--", "wrangler.jsonc"); }
  withConfig(jsonc({}, ["* * * * *"]), () => refused(run(), /no rel- tag/), { tag: false });
  writeFileSync(documents, '{"privacy_version_provisional":true}\n');
  try { refused(run(), /Privacy date provisional/); } finally { git("checkout", "-q", "--", "config"); }
  assert.equal(asked().length, 0);
});

test("a configuration that sets more than times and custom domains is refused", () => {
  const domain = { pattern: "app.condola.app", custom_domain: true };
  for (const change of [{ workers_dev: true }, { workers_dev: undefined }, { preview_urls: true }, { queues: {} }, { workflows: [] }, { routes: ["app.condola.app/*"] }, { routes: [{ ...domain, zone_name: "x" }] },
    { routes: [{ ...domain, custom_domain: false }] }, { triggers: { crons: planned, events: [] } }, { triggers: { crons: [] } }, { triggers: { crons: [...planned, quarter] } }, { triggers: undefined }, { name: "../x" }]) {
    withConfig(jsonc(change), () => refused(run(), /sets more than schedule times/));
    assert.equal(asked().length, 0, JSON.stringify(change));
  }
  withConfig(jsonc().replace('"name": "condola"', '"name": "condola", "queues": {}'), () => refused(run(), /sets more than schedule times/));
  // The repository's own file is one this command accepts.
  withConfig(readFileSync(join(repo, "wrangler.jsonc"), "utf8"), () => {
    const result = run();
    assert.doesNotMatch(result.stderr, /sets more than|cannot be read/);
    assert.match(result.stdout, /^wr-prod: times in wrangler\.jsonc of this commit: \S/m);
  });
  withConfig("{", () => refused(run(), /cannot be read/));
});

test("another domain, workers.dev on, or an unreadable answer stops before the command", () => {
  for (const domains of [[], ["app.condola.app", "other.condola.app"], ["other.condola.app"]]) refused(run(undefined, { domains }), /custom domains at Cloudflare are not the ones/);
  refused(run(undefined, { dev: true }), /workers\.dev or its previews are on/);
  refused(run(undefined, { previews: true }), /workers\.dev or its previews are on/);
  for (const domain of [{ enabled: false }, { previews_enabled: true }]) refused(run(undefined, { domain }), /a custom domain is turned off or has previews/);
  assert.equal(run(undefined, { domain: { enabled: true, previews_enabled: false } }).status, 0);
  for (const name of ["schedules", "subdomain", "domains"]) {
    refused(run(undefined, { fault: { [name]: 403 } }), /Nothing was changed: Cloudflare answered 403; nobody widens the token/);
    refused(run(undefined, { fault: { [name]: 500 } }), /Nothing was changed: Cloudflare answered 500/);
    refused(run(undefined, { fault: { [name]: "junk" } }), /Nothing was changed: no readable answer/);
    refused(run(undefined, { fault: { [name]: "redirect" } }), /Nothing was changed: Cloudflare answered 302/);
    assert.ok(!asked().some(q => q.url === "/elsewhere"), "a redirect was followed");
  }
  refused(run(undefined, { previews: null }), /no readable answer/);
});

test("without an account id the token must name exactly one", () => {
  const none = { CLOUDFLARE_ACCOUNT_ID: "" };
  assert.equal(run(undefined, {}, none).status, 0);
  assert.equal(deployed().account, account);
  refused(run(undefined, { accounts: [account, account.replace("0", "1")] }, none), /exactly one account/);
  refused(run(undefined, {}, { CLOUDFLARE_ACCOUNT_ID: "../x" }), /account id is not readable/);
});

test("a write that did not end as planned exits 3 and says what stands", () => {
  const unplanned = (change, pattern) => {
    const result = run(undefined, change);
    assert.equal(result.status, 3, result.stdout + result.stderr);
    assert.match(result.stderr, pattern);
    assert.ok(deployed());
    assert.doesNotMatch(result.stdout, /Done:/);
  };
  unplanned({ deploy: { times: old }, exit: 1 }, /Not as planned: the times are not the planned ones\. Stop and look/);
  unplanned({ deploy: { times: old } }, /the times are not the planned ones/);
  unplanned({ deploy: { previews: true } }, /Not as planned: previews changed/);
  unplanned({ deploy: { dev: true } }, /Not as planned: workers\.dev changed/);
  unplanned({ deploy: { domain: { enabled: false } } }, /Not as planned: domain settings changed/);
  unplanned({ deploy: { domains: [] } }, /Not as planned: domains changed/);
  unplanned({ exit: 1 }, /times stand as planned and the domains are as before, but Wrangler did not end cleanly/);
  unplanned({ faultAfter: { schedules: 500 } }, /could not be read back: Cloudflare answered 500/);
});

test("a checkout that isn't built and a variable nobody knows stop before the command", () => {
  const assets = join(root, ".open-next/assets");
  rmSync(assets, { recursive: true });
  try { refused(run(), /this checkout is not built/); } finally { mkdirSync(assets); }
  // A proxy in the environment never gets this far: the wrapper refuses a variable it doesn't know.
  refused(run(undefined, {}, { https_proxy: "http://127.0.0.1:9" }), /Unexpected inherited variable/);
});

test("Wrangler's signs in a terminal without them, and a reader that has left, don't keep the times from being read back", () => {
  const plain = run(undefined, {}, { LC_ALL: "en_US.ISO8859-1" });
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /Done:/);
  run(undefined, { times: planned }); // clears the marks of the last run
  rmSync(join(root, "asked"));
  writeFileSync(join(root, "state.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(root, "state.json"), "utf8")), times: old }));
  const left = spawnSync("/bin/bash", ["-c", '"$0" triggers deploy | head -n 5; echo "exit ${PIPESTATUS[0]}"', join(root, "scripts/wr-prod.sh")], { cwd: tmpdir(), encoding: "utf8", timeout: 60000,
    env: { HOME: root, PATH: trusted, CLOUDFLARE_ENV: "production", CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account } });
  assert.ok(deployed());
  assert.match(left.stdout, /exit 0/);
  assert.doesNotMatch(left.stderr, /Nothing was changed|Traceback/);
  assert.equal(asked().filter(q => q.url.endsWith("/schedules")).length, 2, "read back");
});

test("when Wrangler takes too long, it and the process it started are gone before the times are read back", async () => {
  const result = run(undefined, { late: true });
  assert.equal(result.status, 3, result.stdout + result.stderr);
  assert.match(result.stdout, /Wrangler was stopped: no end within its time/);
  assert.match(result.stdout, /deployed for account <account>/, "what Wrangler had said so far");
  assert.match(result.stderr, /the times are not the planned ones/);
  await new Promise(done => setTimeout(done, 5000));
  assert.deepEqual(JSON.parse(readFileSync(join(root, "state.json"), "utf8")).times, old, "nothing was written afterwards");
});

test("an interrupted run stops Wrangler, reads the times back and exits 3", async () => {
  run(undefined, { times: planned });
  writeFileSync(join(root, "state.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(root, "state.json"), "utf8")), times: old, late: true }));
  const child = spawn(join(root, "scripts/wr-prod.sh"), ["triggers", "deploy"], { cwd: tmpdir(), env: { HOME: root, PATH: trusted, CLOUDFLARE_ENV: "production", CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account } });
  const ended = new Promise(done => child.on("close", done));
  let said = "";
  child.stdout.on("data", data => said += data);
  for (let i = 0; i < 100 && !deployed(); i++) await new Promise(done => setTimeout(done, 50));
  child.kill("SIGINT");
  assert.equal(await ended, 3);
  assert.match(said, /Wrangler was stopped: interrupted/);
  assert.match(said, /times now, read back: 0 1 \* \* \* \| 0 19 \* \* \*/);
});
