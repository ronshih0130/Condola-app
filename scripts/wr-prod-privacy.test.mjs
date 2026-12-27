import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../", import.meta.url));
const config = "config/partner-consent-documents.json";
const wrapper = "scripts/wr-prod.sh";
// Pin origin/main before the guard landed so the comparison survives a merge.
const main = "e4e76ac01558d9da1c63b494461def7190a96a14";
const refusal = "wr-prod: Privacy date provisional. Run node scripts/set-privacy-ship-date.mjs <date> on the release tag.\n";
const id = "01234567-89ab-cdef-0123-456789abcdef";
const upload = ["versions", "upload", "--message=one=two words", "--tag", "r1", "--dry-run"];
const deploy = ["versions", "deploy", id + "@100%", "--message", "go live", "-y"];
const reads = [["whoami"], ["deployments", "status"], ["versions", "list", "--json"], ["versions", "view", id]];

// wr-prod.sh refuses a python3, node or git that is not owned by root or the current user.
// The CI runner is its own macOS user and Homebrew's tools belong to another user, so there
// the fixture swaps the wrapper copy's single trusted_path line (identically in the current
// and in main's wrapper) for a private copy of this node, then root-owned /usr/bin:/bin.
// The ownership check itself is unchanged and still runs on every tool.
const trustedLine = "trusted_path=/opt/homebrew/bin:/usr/bin:/bin";
const defaultTrusted = trustedLine.slice("trusted_path=".length);
function which(tool, searchPath) {
  const found = spawnSync("/bin/sh", ["-c", `command -v ${tool}`], { encoding: "utf8", env: { PATH: searchPath } });
  return found.status === 0 ? found.stdout.trim() : "";
}
function owned(path) {
  if (!path) return false;
  const st = statSync(path);
  return (st.uid === 0 || st.uid === process.getuid()) && (st.mode & 0o022) === 0;
}
const tools = ["python3", "node", "git"];
const localTools = process.env.WR_PROD_TEST_LOCAL_TOOLS === "1" || tools.some(tool => !owned(which(tool, defaultTrusted)));

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "privacy-prod-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function write(file, text, mode = 0o644) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, { mode });
  }
  const documents = JSON.parse(readFileSync(join(repo, config), "utf8"));
  const marker = value => write(config, JSON.stringify({ ...documents, privacy_version_provisional: value }, null, 2));
  marker(true);
  let trusted = defaultTrusted;
  if (localTools) {
    mkdirSync(join(root, "bin"));
    copyFileSync(process.execPath, join(root, "bin/node"));
    chmodSync(join(root, "bin/node"), 0o755);
    // Homebrew's node loads libnode from @rpath (../lib next to the executable).
    const lib = join(dirname(realpathSync(process.execPath)), "..", "lib");
    if (existsSync(lib)) symlinkSync(realpathSync(lib), join(root, "lib"), "dir");
    trusted = `${join(root, "bin")}:/usr/bin:/bin`;
  }
  for (const tool of tools) assert.ok(owned(which(tool, trusted)), `${tool} in ${trusted} must be owned by root or this user`);
  // Install a wrapper text with only its trusted_path line changed.
  function install(file, text) {
    assert.equal(text.split("\n").filter(line => line.startsWith("trusted_path=")).length, 1, file);
    assert.ok(text.includes(trustedLine + "\n"), file);
    write(file, text.replace(trustedLine + "\n", `trusted_path=${trusted}\n`), 0o755);
  }
  return { root, write, marker, trusted, install };
}

test("PLT-06 production refuses provisional writes and preserves main's invocation after stamping", t => {
  const { root, write, marker, trusted, install } = fixture(t);
  t.diagnostic(localTools ? "Using a private node copy: trusted_path tools are not owned by this user." : "Using the real trusted_path.");
  // Only rev-parse and show. No init, index changes or commits in the fixture.
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  symlinkSync(git("rev-parse", "--absolute-git-dir").trim(), join(root, ".git"), "dir");
  write("wrangler.jsonc", "{}");
  const log = join(root, "invocation.json");
  write("node_modules/wrangler/bin/wrangler.js", `
    require("node:fs").writeFileSync("invocation.json", JSON.stringify({
      argv: process.argv.slice(2), cwd: process.cwd(), names: Object.keys(process.env).sort(),
      target: process.env.CLOUDFLARE_ENV
    }));
    process.exitCode = 17;
  `);
  function run(args) {
    rmSync(log, { force: true });
    const result = spawnSync(join(root, wrapper), args, {
      cwd: tmpdir(), encoding: "utf8", timeout: 30000,
      env: { HOME: root, PATH: trusted, CLOUDFLARE_ENV: "production",
        CLOUDFLARE_API_TOKEN: "FIXTURE_ONLY", DATABASE_URL: "FIXTURE_ONLY" },
    });
    assert.ifError(result.error);
    const invocation = existsSync(log) ? JSON.parse(readFileSync(log, "utf8")) : null;
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, invocation };
  }
  const current = readFileSync(join(repo, wrapper), "utf8");
  install(wrapper, current);
  const blocked = { status: 1, stdout: "", stderr: refusal, invocation: null };
  for (const args of [["deploy"], ["versions", "upload"], ["versions", "deploy"], upload, deploy, ["rollback", id, "--yes"]]) {
    assert.deepEqual(run(args), blocked);
  }
  for (const args of reads) assert.equal(run(args).status, 17);
  for (const invalid of [undefined, "false", null]) {
    marker(invalid);
    assert.deepEqual(run(upload), blocked);
  }

  marker(false);
  const commands = [upload, deploy, ...reads, ["deploy"], ["versions", "upload", "--config", "x"]];
  const actual = commands.map(run);
  const suffix = ["--config", join(root, "wrangler.jsonc"), "--env-file", "/dev/null", "--env", "production"];
  const forwarded = [["versions", "upload", "--message", "one=two words", ...upload.slice(3)], deploy, ...reads];
  for (const [index, args] of forwarded.entries()) {
    const result = actual[index];
    assert.equal(result.status, 17, result.stderr);
    assert.deepEqual(result.invocation.argv, [...args, ...suffix]);
    assert.equal(result.invocation.target, "production");
    assert.ok(!result.invocation.names.includes("DATABASE_URL"));
  }
  for (const result of actual.slice(-2)) {
    assert.equal(result.status, 1);
    assert.equal(result.invocation, null);
    assert.match(result.stderr, /not on the allowlist/);
  }

  // Shallow CI checkouts still exercise the exact argv assertions above.
  const baseline = spawnSync("git", ["show", main + ":" + wrapper], {
    cwd: repo, encoding: "utf8", env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
  });
  assert.ifError(baseline.error);
  if (baseline.status !== 0 && git("rev-parse", "--is-shallow-repository").trim() === "true") {
    t.diagnostic("Shallow checkout lacks the pre-guard wrapper. Used pinned argv expectations.");
    return;
  }
  assert.equal(baseline.status, 0, baseline.stderr);
  install(wrapper, baseline.stdout);
  assert.deepEqual(actual, commands.map(run));
});

test("PLT-06 preflight warns only for a provisional target and still passes", t => {
  const { root, write, marker } = fixture(t);
  write(".nvmrc", process.version);
  write(".open-next/build-node-version.txt", process.version);
  write(".open-next/server-functions/default/handler.mjs", "getMiddlewareManifest(){return null}");
  write(".open-next/worker.js", "");
  mkdirSync(join(root, "node_modules"));
  const run = () => execFileSync("bash", [join(repo, "scripts/preflight-deploy.sh"), root], { encoding: "utf8" });
  const output = run();
  assert.match(output, /^WARNING: .*provisional/m);
  assert.match(output, /^PREFLIGHT PASS$/m);
  marker(false);
  assert.doesNotMatch(run(), /WARNING/);
});
