// The log line on the first request each copy of the Worker answers, and the warm-up. No database, no network.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { Client } from "pg";
import { coldStart, WARM_UP_CRON } from "../../cold-start.mjs";
import { staleForms } from "../../stale-form.mjs";

type Env = Record<string, unknown>;
type Worker = {
  fetch: (request: Request, env: Env, ctx: { waitUntil: (work: Promise<unknown>) => void }) => Promise<Response>;
  scheduled: (controller: { cron: string }, env: Env, ctx: { waitUntil: (work: Promise<unknown>) => void }) => Promise<unknown>;
};

/** A new copy of the deployed entry: its real source, around an app that answers with `app`. */
function copy(app: (request: Request) => Promise<Response>, wrap: (worker: Worker) => Worker = coldStart) {
  const source = readFileSync("custom-worker.mjs", "utf8").replace(/^import .*;$/gm, "").replace("export default worker;", "worker;");
  const worker = runInNewContext(source, { handler: { fetch: app }, cjkFont: null, latinFont: null, coldStart: wrap, staleForms, Request, console }) as Worker;
  const work: Promise<unknown>[] = [];
  const ctx = { waitUntil: (promise: Promise<unknown>) => { work.push(promise); } };
  const settle = async () => { while (work.length) await work.shift(); };
  return {
    async fetch(request: Request, env: Env = {}) {
      try { return await worker.fetch(request, env, ctx); } finally { await settle(); }
    },
    async tick(cron: string, env: Env = {}) { await worker.scheduled({ cron }, env, ctx); await settle(); },
  };
}
function logged(t: TestContext) {
  const lines: string[] = [];
  t.mock.method(console, "log", (...parts: unknown[]) => { lines.push(parts.join(" ")); });
  return lines;
}
const visit = (url = "https://app.example.invalid/login", init: RequestInit & { cf?: unknown } = {}) => {
  const { cf, ...rest } = init;
  return Object.assign(new Request(url, rest), cf ? { cf } : {});
};

test("the first request of a copy writes one line, and later requests write none", async t => {
  const lines = logged(t);
  const answers: Response[] = [];
  const one = copy(async () => { await new Promise(done => setTimeout(done, 30)); const answer = new Response("ok"); answers.push(answer); return answer; });
  const before = Date.now();
  assert.equal(await one.fetch(visit(undefined, { cf: { colo: "TPE" } })), answers[0], "the app's own answer goes back as it is");
  assert.equal(lines.length, 1);
  const line = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(line), ["event", "at", "colo", "ms", "wokenBy"]);
  assert.equal(line.event, "cold-first-request");
  assert.equal(line.colo, "TPE");
  assert.equal(line.wokenBy, "visitor");
  assert.ok(line.ms >= 25 && line.ms <= Date.now() - before, `ms ${line.ms}`);
  assert.ok(Date.parse(line.at) >= before && Date.parse(line.at) <= Date.now());
  await one.fetch(visit()); await one.fetch(visit());
  assert.equal(lines.length, 1);
  await copy(async () => new Response("ok")).fetch(visit());
  assert.equal(lines.length, 2, "a new copy counts again");
  assert.equal(JSON.parse(lines[1]).colo, "unknown");
});

test("two requests at once on a new copy write one line", async t => {
  const lines = logged(t);
  const one = copy(async () => { await new Promise(done => setTimeout(done, 5)); return new Response("ok"); });
  await Promise.all([one.fetch(visit()), one.fetch(visit())]);
  assert.equal(lines.length, 1);
});

test("the line carries nothing about the visitor", async t => {
  const lines = logged(t);
  const secrets = ["PATHID", "QUERY", "COOKIE", "BROWSER", "203.0.113.9", "REFERER", "CITY", "HOSTNAME", "BODY"];
  await copy(async () => new Response("BODY", { headers: { "set-cookie": "condola_org=COOKIE" } })).fetch(visit("https://HOSTNAME.invalid/t/leases/PATHID?token=QUERY", {
    headers: { cookie: "condola_session=COOKIE", "user-agent": "BROWSER", "cf-connecting-ip": "203.0.113.9", referer: "https://REFERER.invalid/" },
    cf: { colo: "NRT", city: "CITY" },
  }));
  assert.equal(lines.length, 1);
  for (const secret of secrets) assert.equal(lines[0].toLowerCase().includes(secret.toLowerCase()), false, secret);
});

test("a first request that fails still fails, and is still counted", async t => {
  const lines = logged(t);
  await assert.rejects(copy(async () => { throw new Error("app down"); }).fetch(visit()), /app down/);
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /app down/);
});

test("counting that cannot start does not replace the answer", async t => {
  logged(t);
  const answer = new Response("ok");
  const worker = coldStart({ fetch: async () => answer, scheduled: async () => undefined } as Worker) as Worker;
  assert.equal(await worker.fetch(visit(), {}, { waitUntil: () => { throw new Error("closed"); } }), answer);
  // Its line still comes one turn later; wait for it here, so it cannot reach the next test.
  await new Promise(done => setTimeout(done, 5));
});

test("a copy a scheduled job has already used is not counted as cold", async t => {
  const lines = logged(t);
  const one = copy(async () => Response.json({ disabled: true }));
  await one.tick("0 1 * * *", { CRON_SECRET: "synthetic" });
  await one.fetch(visit());
  assert.deepEqual(lines.filter(line => line.includes("cold-first-request")), []);
});

// The warm-up. Built and switched off, and without a schedule in wrangler.jsonc.

/** Everything one tick makes the entry do: calls into the app, calls through the binding, lines written. */
async function tick(t: TestContext, cron: string, env: Env, wrap?: (worker: Worker) => Worker) {
  const did: unknown[] = [];
  for (const level of ["log", "warn", "error"] as const) t.mock.method(console, level, (...parts: unknown[]) => { did.push([level, ...parts]); });
  const outside = t.mock.method(globalThis, "fetch", async () => { throw new Error("no request to the outside"); });
  const seen = (kind: string, request: Request) => did.push([kind, request.method, request.url, [...request.headers]]);
  const one = copy(async request => { seen("app", request); return Response.json({ disabled: true, eligible: 3, blocked: 1, disposed: 2, expiredLeases: 4 }); }, wrap);
  await one.tick(cron, { ...env, WORKER_SELF_REFERENCE: { fetch: async (request: Request) => { seen("binding", request); return Response.json({}); } } });
  assert.equal(outside.mock.callCount(), 0);
  t.mock.restoreAll();
  return did;
}

test("each existing schedule does exactly what it does without the wrapper, with the warm-up off and on", async t => {
  const bare = (worker: Worker) => worker;
  for (const cron of ["0 1 * * *", "0 19 * * *", "0 2 * * *"]) {
    for (const secret of [{ CRON_SECRET: "synthetic" }, {}]) {
      const before = await tick(t, cron, secret, bare);
      if (cron !== "0 2 * * *") assert.ok(before.length > 0);
      for (const setting of [{}, { COLD_START_WARM_UP: "on" }]) {
        assert.deepEqual(await tick(t, cron, { ...secret, ...setting }), before, `${cron} ${JSON.stringify(setting)}`);
      }
    }
  }
});

test("off is the default: anything but exactly \"on\" makes the new schedule do nothing at all", async t => {
  for (const value of [undefined, "", "off", "ON", "On", " on", "on ", "true", "1", true, 1, null, ["on"]]) {
    const env = value === undefined ? {} : { COLD_START_WARM_UP: value };
    assert.deepEqual(await tick(t, WARM_UP_CRON, { CRON_SECRET: "synthetic", ...env }), [], JSON.stringify(value));
  }
});

test("on, the new schedule sends one plain GET through the Worker's own binding, and no scheduled job starts", async t => {
  assert.deepEqual(await tick(t, WARM_UP_CRON, { CRON_SECRET: "synthetic", COLD_START_WARM_UP: "on" }),
    [["binding", "GET", "https://warm-up.invalid/api/version", []]]);
});

test("a warm-up that fails writes a short line and fails nothing else", async t => {
  const errors: unknown[][] = [];
  t.mock.method(console, "error", (...parts: unknown[]) => { errors.push(parts); });
  const one = copy(async () => new Response("ok"));
  const on = (fetch: () => Promise<Response>) => ({ COLD_START_WARM_UP: "on", WORKER_SELF_REFERENCE: { fetch } });
  await one.tick(WARM_UP_CRON, on(async () => { throw new Error("DETAIL"); }));
  await one.tick(WARM_UP_CRON, on(async () => new Response("DETAIL", { status: 503 })));
  await one.tick(WARM_UP_CRON, { COLD_START_WARM_UP: "on" });
  assert.deepEqual(errors, [["warm-up failed"], ["warm-up failed", { status: 503 }], ["warm-up failed"]]);
});

test("the line tells a copy the warm-up woke from one a visitor woke, and no header can pretend", async t => {
  const lines = logged(t);
  const woken = async (first: "warm-up" | Request) => {
    const one = copy(async () => new Response("ok"));
    const env = { COLD_START_WARM_UP: "on", WORKER_SELF_REFERENCE: { fetch: (request: Request) => one.fetch(request) } };
    if (first === "warm-up") await one.tick(WARM_UP_CRON, env); else await one.fetch(first);
    await one.fetch(visit());
    const line = JSON.parse(lines.pop()!);
    assert.equal(lines.length, 0, "one line per copy");
    return line.wokenBy;
  };
  assert.equal(await woken("warm-up"), "warm-up");
  assert.equal(await woken(visit()), "visitor");
  assert.equal(await woken(visit("https://app.example.invalid/api/version?x=warm-up.invalid", { headers: { "x-forwarded-host": "warm-up.invalid", "x-warm-up": "1" } })), "visitor");
});

test("a tick while off leaves the copy cold, so the next visitor is counted", async t => {
  const lines = logged(t);
  const one = copy(async () => new Response("ok"));
  await one.tick(WARM_UP_CRON);
  await one.fetch(visit());
  assert.equal(lines.length, 1);
});

test("the address the warm-up asks for needs only the build number: no database, no cookie, no request", async t => {
  const connect = t.mock.method(Client.prototype, "connect", async () => { throw new Error("no database"); });
  const outside = t.mock.method(globalThis, "fetch", async () => { throw new Error("no request"); });
  const route = await import("../app/api/version/route");
  const answer = route.GET();
  assert.equal(answer.status, 200);
  assert.deepEqual(Object.keys(await answer.json()), ["sha", "commit"]);
  assert.equal(answer.headers.has("set-cookie"), false);
  assert.equal(connect.mock.callCount() + outside.mock.callCount(), 0);
  assert.deepEqual(readFileSync("src/app/api/version/route.ts", "utf8").match(/from "[^"]+"/g), ['from "@/build-info"']);
});

test("nothing starts the warm-up yet: no section of wrangler.jsonc has its schedule or its setting", () => {
  const config = JSON.parse(readFileSync("wrangler.jsonc", "utf8").replace(/^\s*\/\/.*$/gm, ""));
  // Spec-Change (PLT-55): the third schedule is the run for waiting LINE messages, not a warm-up.
  for (const name of ["staging", "production"]) assert.deepEqual(config.env[name].triggers.crons, ["0 1 * * *", "0 19 * * *", "7,22,37,52 * * * *"]);
  assert.equal(config.triggers, undefined);
  for (const section of [config, config.env.staging, config.env.production]) assert.equal("COLD_START_WARM_UP" in section.vars, false);
});
