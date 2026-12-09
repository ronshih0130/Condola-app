import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { POST } from "@/app/api/cron/line-push/route";
import { linePushRunners, noRecipientResolver, runLinePushes } from "./push-runner";
import { createCapturedLineTransport } from "./transport";

const enabled = { LINE_PLATFORM_ENABLED: "true", LINE_PUSH_QUOTA_GUARD: "true", LINE_LIVE_TRANSPORT: "true" };
const order = ["legacyRent", "v3Rent", "repair", "dispatch", "handoff"];

test("B-137 phase 0: platform OFF and ON both skip every runner before any claims", async t => {
  const spies = Object.keys(linePushRunners).map(key =>
    t.mock.method(linePushRunners, key as keyof typeof linePushRunners, async () => {
      throw new Error("unexpected runner invocation");
    }));
  const connect = t.mock.method(Client.prototype, "connect", async () => { throw new Error("unexpected DB access"); });
  const http = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected HTTP"); });
  const transport = createCapturedLineTransport({ mode: "accepted" });
  for (const env of [{}, enabled]) {
    const result = await runLinePushes({ env, transport, resolver: noRecipientResolver, limits: { maxClaimsPerRunner: 5, wallClockMs: 1000 } });
    assert.deepEqual(result, {
      claimed: 0, processed: 0,
      runners: order.map(runner => ({ runner, skipped: env === enabled ? "no_recipient_resolver" : "platform_off" })),
    });
  }
  // An injected resolver cannot opt into delivery in phase 0 either.
  const resolver = t.mock.fn(noRecipientResolver);
  await runLinePushes({ env: enabled, transport, resolver });
  assert.equal(resolver.mock.callCount(), 0);
  assert.equal(transport.calls.length, 0);
  assert.equal(connect.mock.callCount(), 0);
  assert.equal(http.mock.callCount(), 0);
  for (const spy of spies) assert.equal(spy.mock.callCount(), 0);
});

test("B-137 phase 0: recipient resolution always returns null", async () => {
  assert.equal(await noRecipientResolver({ orgId: "", channelId: "", linkId: "", contactId: "" }), null);
});

test("B-137 phase 0: cron auth rejects missing/wrong headers; response has counts only", async t => {
  const keys = ["CRON_SECRET", "DEMO_MODE", "LINE_PLATFORM_ENABLED", "LINE_LIVE_TRANSPORT", "LINE_PUSH_QUOTA_GUARD"] as const;
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  process.env.CRON_SECRET = randomBytes(32).toString("hex");
  process.env.DEMO_MODE = "false";
  Object.assign(process.env, enabled);
  const request = (header?: string) => new Request("https://example.invalid/api/cron/line-push", {
    method: "POST", headers: header ? { "x-cron-secret": header } : {},
  });
  const connect = t.mock.method(Client.prototype, "connect", async () => { throw new Error("unexpected DB access"); });
  const http = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected HTTP"); });
  assert.equal((await POST(request())).status, 401);
  assert.equal((await POST(request(randomBytes(32).toString("hex")))).status, 401);
  const response = await POST(request(process.env.CRON_SECRET));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { claimed: 0, processed: 0, runnersSkipped: 5, runnersRun: 0 });
  assert.equal(connect.mock.callCount(), 0);
  assert.equal(http.mock.callCount(), 0);
});
