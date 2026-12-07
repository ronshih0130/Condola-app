import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { safeFinalUrl } from "../e2e/plt59-diagnostics.mjs";

const root = new URL("../", import.meta.url);
const localEnv = {
  ...process.env, NODE_ENV: "test", NODE_OPTIONS: "", CONDOLA_ENV: "local", CONDOLA_RLS_DISPOSABLE: "YES", DEMO_MODE: "true",
  DATABASE_URL: "postgres://127.0.0.1:5432/plt59_disposable",
  LINE_CHANNEL_SECRETS: JSON.stringify({ PLT59_TEST_SECRET_REF: {
    secret: randomBytes(32).toString("hex"), identityPepper: randomBytes(32).toString("hex"), destination: "plt59-local",
  } }),
};
function child(code, env = localEnv) {
  return spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: root, env, encoding: "utf8", timeout: 10_000 });
}

test("PLT59 preload refuses each missing or nonlocal gate", () => {
  for (const override of [
    { CONDOLA_ENV: "staging" }, { CONDOLA_ENV: "" }, { CONDOLA_RLS_DISPOSABLE: "" }, { DEMO_MODE: "false" },
    { NODE_ENV: "production" }, { DATABASE_URL: "postgres://example.invalid:5432/disposable" },
    { DATABASE_URL: "not-a-url" }, { LINE_CHANNEL_SECRETS: "" },
  ]) {
    const result = child("await import('./e2e/line-fake-provider.mjs')", { ...localEnv, ...override });
    assert.notEqual(result.status, 0, "unsafe process must reject preload");
    assert.match(result.stderr, /PLT59 requires/);
  }
});

test("PLT59 preload installs only in synthetic local env; unaffiliated fetch remains unchanged", () => {
  const result = child(`
    import assert from 'node:assert/strict';
    let passed = 0;
    globalThis.fetch = async () => { passed++; return new Response('original'); };
    await import('./e2e/line-fake-provider.mjs');
    assert.equal(await (await fetch('https://example.invalid')).text(), 'original');
    assert.equal(await (await fetch('https://api.line.me/oauth2/v2.1/token')).text(), 'original');
    const rejected = await fetch('https://api.line.me/oauth2/v2.1/token', {
      method: 'POST', headers: {'content-type':'application/x-www-form-urlencoded'},
      body: 'code=bad&client_id=not-the-test-channel'
    });
    assert.equal(rejected.status, 400);
    const {randomBytes, createHmac} = await import('node:crypto');
    const fixture = JSON.parse(process.env.LINE_CHANNEL_SECRETS).PLT59_TEST_SECRET_REF;
    const sub = 'U' + randomBytes(16).toString('hex'), nonce = randomBytes(32).toString('base64url');
    const request = code => fetch('https://api.line.me/oauth2/v2.1/token', {
      method: 'POST', headers: {'content-type':'application/x-www-form-urlencoded'},
      body: new URLSearchParams({grant_type:'authorization_code',client_id:'plt59-local',client_secret:fixture.secret,code})
    });
    const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
    for (const code of ['%', '', encode({sub, nonce, extra:true}), encode({sub, nonce:'short'}), encode({sub:'not-local-shape',nonce})]) {
      assert.equal((await request(code)).status, 400);
    }
    const valid = await request(encode({sub, nonce}));
    assert.equal(valid.status, 200);
    const parts = (await valid.json()).id_token.split('.');
    assert.equal(parts.length, 3);
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    assert.equal(claims.sub === sub && claims.nonce === nonce && claims.aud === 'plt59-local' &&
      claims.iss === 'https://access.line.me' && claims.exp > claims.iat, true);
    assert.equal(createHmac('sha256', fixture.secret).update(parts.slice(0,2).join('.')).digest('base64url') === parts[2], true);
    assert.equal(passed, 2);
  `);
  assert.equal(result.status, 0, "isolated preload contract");
});

test("runtime LINE handlers use the real exchange, and runtime source cannot reference the private harness", () => {
  const routes = readFileSync(new URL("src/server/line/login-routes.ts", root), "utf8");
  assert.match(routes, /import\s*\{\s*createLineCodeExchange\s*\}\s*from\s*["']\.\/oauth-exchange["']/);
  assert.match(routes, /export\s+const\s+lineHandlers\s*=\s*createLineHandlers\(\s*\{\s*exchangeCode:\s*createLineCodeExchange\(\)\s*\}\s*\)/);
  function inspect(dir) {
    for (const entry of readdirSync(new URL(dir + "/", root), { withFileTypes: true })) {
      const relative = dir + "/" + entry.name;
      if (entry.isDirectory()) inspect(relative);
      else if (entry.isFile()) {
        const contents = readFileSync(new URL(relative, root), "utf8");
        assert.equal(/line-fake-provider|PLT59_LOCAL_ONLY_FAKE_PROVIDER_V1/.test(contents), false, relative);
        // Pre-existing, test-only shared paging fixture at fb198c0d. No new
        // e2e import is exempt, including anywhere inside this test file.
        const source = relative === "src/server/list-search.integration.test.ts"
          ? contents.replace('import { clearPagingRows, seedPagingRows } from "../../e2e/paging-seed";', "")
          : contents;
        assert.equal(/(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)["'][^"']*\be2e\//.test(source), false, relative);
      }
    }
  }
  inspect("src");
});

test("bundle scan rejects absent, empty, marker-tainted and filename-tainted directories", () => {
  const dir = mkdtempSync(join(tmpdir(), "plt59-bundle-check-"));
  const scan = path => spawnSync(process.execPath, ["scripts/check-no-line-fake.mjs", path], { cwd: root, encoding: "utf8" }).status;
  try {
    assert.equal(scan(join(dir, "missing")), 1);
    assert.equal(scan(dir), 1);
    mkdirSync(join(dir, "nested"));
    const file = join(dir, "nested", "worker.js");
    writeFileSync(file, "ordinary bundle");
    assert.equal(scan(dir), 0);
    writeFileSync(file, "PLT59_LOCAL_ONLY_FAKE_PROVIDER_V1");
    assert.equal(scan(dir), 1);
    writeFileSync(file, "line-fake-provider.mjs");
    assert.equal(scan(dir), 1);
    writeFileSync(file, "ordinary bundle");
    writeFileSync(join(dir, "line-fake-provider.mjs"), "ordinary contents");
    assert.equal(scan(dir), 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


test("PLT59 final URL evidence omits all query values and fragments", () => {
  const url = new URL("https://local.test/liff");
  for (const key of ["flow", "state", "code", "token", "id_token", "liffClientId", "liffRedirectUri", "error", "error_description", "friendship_status_changed",
    "liff.referrer", "invite", "session", "nonce", "access_token", "refresh_token", "other"]) {
    url.searchParams.append(key, "first-fixture");
    url.searchParams.append(key, "second-fixture");
  }
  url.hash = "fragment-fixture";
  assert.equal(safeFinalUrl(url.href), "https://local.test/liff[query redacted]");
  assert.equal(safeFinalUrl("https://local.test/t#fragment-fixture"), "https://local.test/t");
  assert.equal(safeFinalUrl("https://local.test/accept/fixture"), "https://local.test/accept/[redacted]");
});

test("PLT59 runner waits for child shutdown and cleans up on SIGINT and SIGTERM", async () => {
  const { EventEmitter } = await import("node:events");
  const ts = await import("typescript");
  const { createRequire } = await import("node:module");
  const requireHere = createRequire(import.meta.url);
  const source = readFileSync(new URL("scripts/run-plt59-line-e2e.ts", root), "utf8");
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  for (const [signal, exitCode] of [["SIGINT", 130], ["SIGTERM", 143]]) {
    const events = [];
    const proc = Object.assign(new EventEmitter(), { env: {}, argv: [], execPath: process.execPath, exitCode: 0 });
    const fd = "/fixture/tls";
    let finish;
    const done = new Promise(resolve => { finish = resolve; });
    const mocks = {
      "../e2e/plt59-local-only.mjs": { assertLocalHarness() {}, TEST_CHANNEL: "test", TEST_ORIGIN: "https://localhost", TEST_SECRET_REF: "test" },
      "../src/server/test-database-clone": { cloneTestDatabase: async () => ({
        url: "postgres://localhost:5432/fixture",
        cleanup: async () => { events.push("clone cleanup"); },
      }) },
      "node:fs": { existsSync: () => false, mkdtempSync: () => fd, rmSync: path => {
        assert.equal(path, fd);
        events.push("TLS cleanup");
        finish();
      } },
      "node:child_process": { spawn: command => {
        const child = new EventEmitter();
        if (command === "/usr/bin/openssl") queueMicrotask(() => child.emit("close", 0, null));
        else {
          child.kill = forwarded => {
            assert.equal(forwarded, "SIGINT");
            events.push("signal forwarded");
            queueMicrotask(() => { events.push("child closed"); child.emit("close", null, forwarded); });
          };
          queueMicrotask(() => proc.emit(signal));
        }
        return child;
      } },
    };
    new Function("require", "exports", "process", code)(name => mocks[name] ?? requireHere(name), {}, proc);
    await done;
    assert.deepEqual(events, ["signal forwarded", "child closed", "clone cleanup", "TLS cleanup"]);
    assert.equal(proc.exitCode, exitCode);
    assert.equal(proc.listenerCount("SIGINT") + proc.listenerCount("SIGTERM"), 0);
  }
});
