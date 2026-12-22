import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { benchmark } from "./hyperdrive-bench.mjs";

const env = {
  BASE_URL: "https://staging.example.invalid",
  DEMO_MANAGER_EMAIL: randomUUID(),
  DEMO_TENANT_EMAIL: randomUUID(),
  DEMO_PASSWORD: randomUUID(),
};

test("benchmark refuses non-staging targets and invalid labels before login", async () => {
  let calls = 0;
  const send = () => { calls++; };
  for (const BASE_URL of [undefined, "https://app.example.invalid/staging", "https://staging@app.example.invalid", "http://staging.example.invalid"]) {
    await assert.rejects(benchmark("off", { ...env, BASE_URL }, send), /BASE_URL/);
  }
  await assert.rejects(benchmark("enable", env, send), /mode/);
  assert.equal(calls, 0);
});

test("benchmark measures 50 sequential samples per route using separate persona cookies and same-value writes", async () => {
  const sessions = new Map();
  let active = 0, maxActive = 0, writes = 0;
  const requests = [];
  const report = await benchmark("on", env, async (url, options) => {
    maxActive = Math.max(maxActive, ++active);
    await Promise.resolve();
    active--;
    const { origin, pathname } = new URL(url);
    assert.equal(origin, env.BASE_URL);
    assert.equal(options.redirect, "manual");
    if (pathname === "/login") {
      if (!options.body) return new Response('<form><input name="$ACTION_ID_f01"/><input data-testid="login-email"/></form>');
      assert.ok(options.body.has("$ACTION_ID_f01"));
      assert.ok(options.body.get("password") === env.DEMO_PASSWORD);
      const staging = options.body.get("email") === env.DEMO_MANAGER_EMAIL;
      const cookie = (staging ? "staging_condola_session=" : "condola_session=") + randomUUID();
      sessions.set(options.body.get("email"), cookie);
      const headers = new Headers();
      if (staging) headers.append("set-cookie", "condola_session=foreign; HttpOnly");
      headers.append("set-cookie", cookie + "; HttpOnly");
      return new Response(null, { status: 303, headers });
    }
    assert.ok(options.headers.cookie === sessions.get(pathname === "/t" ? env.DEMO_TENANT_EMAIL : env.DEMO_MANAGER_EMAIL));
    requests.push(pathname);
    switch (pathname) {
      case "/m/tenants": return new Response('<section data-testid="v3-tenant-list">');
      case "/t": return new Response('<section data-testid="tenant-home-v3">');
      case "/m/payments": return new Response('<div data-testid="money-v3">');
      case "/m/notify": return new Response('<button data-block="me" data-field="leaseExpiry" aria-checked="false">');
      case "/api/notify-settings":
        assert.equal(options.method, "POST");
        assert.equal(options.headers.origin, env.BASE_URL);
        assert.deepEqual(JSON.parse(options.body), { block: "me", field: "leaseExpiry", value: false });
        writes++;
        return Response.json({ block: "me", toggles: { leaseExpiry: false } });
      default: assert.fail("unexpected route");
    }
  });
  assert.equal(maxActive, 1);
  assert.equal(writes, 50);
  assert.equal(sessions.size, 2);
  assert.equal(report.results.length, 5);
  assert.deepEqual(requests, report.results.flatMap(row => Array(50).fill(row.route.split(" ")[1])));
  assert.ok(report.results.every(row => row.n === 50 && row.p95_ms >= row.p50_ms && row.p50_ms >= 0));
  assert.match(report.skipped[0].reason, /signing secret/);
  for (const value of [...Object.values(env), ...sessions.values()]) assert.ok(!JSON.stringify(report).includes(value));
});

test("benchmark does not follow a redirect or echo transport details", async () => {
  await assert.rejects(benchmark("off", env, async () => new Response(null, { status: 302 })), /HTTP 302/);
  await assert.rejects(benchmark("off", env, async () => { throw new Error(env.DEMO_PASSWORD); }),
    error => error.message === "Request failed for /login.");
});
