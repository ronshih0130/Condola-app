import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { coldStart } from "../../cold-start.mjs";
import { staleForms } from "../../stale-form.mjs";

// Execute the real entry's scheduled handler with only its generated Worker and
// font imports stubbed. No OpenNext build, database or network is required.
function workerWithFetch(fetch: (request: Request) => Promise<Response>) {
  const source = readFileSync(new URL("../../custom-worker.mjs", import.meta.url), "utf8")
    .replace(/^import .*;$/gm, "")
    .replace("export default worker;", "worker;");
  return runInNewContext(source, {
    handler: { fetch }, cjkFont: new ArrayBuffer(0), latinFont: new ArrayBuffer(0), coldStart, staleForms, Request, console,
  }) as { scheduled: (controller: { cron: string }, env: Record<string, string>, ctx: { waitUntil: (promise: Promise<unknown>) => void }) => Promise<void> };
}

test("B137_SCHEDULED_TICK: existing reminder tick posts LINE task with cron auth; purge and unknown ticks retain their dispatch", async () => {
  const calls: { path: string; method: string; auth: string | null }[] = [];
  const worker = workerWithFetch(async request => {
    const url = new URL(request.url);
    calls.push({ path: url.pathname + url.search, method: request.method, auth: request.headers.get("x-cron-secret") });
    return Response.json({ disabled: true });
  });
  const secret = "synthetic-cron-test";
  const env = { CONDOLA_SITE_URL: "https://example.invalid", CRON_SECRET: secret, B137_LINE_PUSH_ENABLED: "false" };
  async function tick(cron: string, bindings = env) {
    calls.length = 0;
    const work: Promise<unknown>[] = [];
    await worker.scheduled({ cron }, bindings, { waitUntil: promise => work.push(promise) });
    await Promise.all(work);
    return calls.slice();
  }
  const post = (path: string) => ({ path, method: "POST", auth: secret });
  assert.deepEqual(await tick("0 1 * * *"), [post("/api/cron/reminders"), post("/api/cron/line-push?task=line-push")]);
  assert.deepEqual(await tick("0 19 * * *"), [post("/api/cron/purge-id-documents?task=esign-disposal"), post("/api/cron/purge-id-documents?maintenance=1")]);
  // PLT-55: the waiting LINE messages, every 15 minutes, and nothing else at that time.
  assert.deepEqual(await tick("7,22,37,52 * * * *"), [post("/api/cron/line-now")]);
  assert.deepEqual(await tick("7,22,37,52 * * * *", { ...env, CRON_SECRET: "" }), []);
  assert.deepEqual(await tick("0 2 * * *"), []);
  assert.deepEqual(await tick("0 1 * * *", { ...env, CRON_SECRET: "" }), []);
  assert.deepEqual(await tick("0 19 * * *", { ...env, CRON_SECRET: "" }), []);
});

test("B137_SCHEDULED_ORDER: reminders finish before the LINE push starts, and a failing LINE push or reminder never blocks the other", async () => {
  const events: string[] = [];
  let lineFails = false;
  let remindersFail = false;
  const worker = workerWithFetch(async request => {
    const path = new URL(request.url).pathname;
    events.push(`start ${path}`);
    await new Promise(resolve => setTimeout(resolve, 5));
    events.push(`end ${path}`);
    if (path === "/api/cron/reminders" && remindersFail) throw new Error("reminders down");
    if (path === "/api/cron/line-push" && lineFails) return new Response("", { status: 500 });
    return Response.json({ disabled: true });
  });
  const env = { CONDOLA_SITE_URL: "https://example.invalid", CRON_SECRET: "synthetic-cron-test", B137_LINE_PUSH_ENABLED: "false" };
  async function tick() {
    events.length = 0;
    const work: Promise<unknown>[] = [];
    await worker.scheduled({ cron: "0 1 * * *" }, env, { waitUntil: promise => work.push(promise) });
    const settled = await Promise.allSettled(work);
    return { events: events.slice(), rejected: settled.filter(result => result.status === "rejected").length };
  }
  const order = ["start /api/cron/reminders", "end /api/cron/reminders", "start /api/cron/line-push", "end /api/cron/line-push"];
  assert.deepEqual(await tick(), { events: order, rejected: 0 });
  lineFails = true;
  assert.deepEqual(await tick(), { events: order, rejected: 0 });
  lineFails = false;
  remindersFail = true;
  const failed = await tick();
  assert.deepEqual(failed.events, order);
});
