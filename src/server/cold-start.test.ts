// The log line on the first request each copy of the Worker answers. No database, no network.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { coldStart } from "../../cold-start.mjs";

type Env = Record<string, unknown>;
type Worker = {
  fetch: (request: Request, env: Env, ctx: { waitUntil: (work: Promise<unknown>) => void }) => Promise<Response>;
  scheduled: (controller: { cron: string }, env: Env, ctx: { waitUntil: (work: Promise<unknown>) => void }) => Promise<unknown>;
};

/** A new copy of the deployed entry: its real source, around an app that answers with `app`. */
function copy(app: (request: Request) => Promise<Response>, wrap: (worker: Worker) => Worker = coldStart) {
  const source = readFileSync("custom-worker.mjs", "utf8").replace(/^import .*;$/gm, "").replace("export default worker;", "worker;");
  const worker = runInNewContext(source, { handler: { fetch: app }, cjkFont: null, latinFont: null, coldStart: wrap, Request, console }) as Worker;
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

test("a copy a scheduled job has already used is not counted as cold", async t => {
  const lines = logged(t);
  const one = copy(async () => Response.json({ disabled: true }));
  await one.tick("0 1 * * *", { CRON_SECRET: "synthetic" });
  await one.fetch(visit());
  assert.deepEqual(lines.filter(line => line.includes("cold-first-request")), []);
});
