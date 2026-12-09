import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { Client } from "pg";
import { POST } from "@/app/api/cron/line-push/route";
import { linePushRunners, noRecipientResolver, runLinePushes } from "./push-runner";
import { createCapturedLineTransport } from "./transport";
import { createLineRecipientResolver, rememberVerifiedRecipientOn } from "./recipient";
import { decryptRecipient } from "./recipient-crypto";
import { providerUserHash } from "./identity-hash";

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
      runners: order.map(runner => ({ runner, skipped: env === enabled ? "activation_pending" : "platform_off" })),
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

test("B-137 phase 0: explicit null test resolver returns null", async () => {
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

test("B137 resolver source never uses the legacy destination or logs raw IDs", async () => {
  const { readFileSync, readdirSync } = await import("node:fs");
  const paths = [
    "src/server/line/recipient.ts", "src/server/line/identity-hash.ts",
    "src/server/line/push-runner.ts", "src/app/api/cron/line-push/route.ts",
    "src/server/line/login-link.ts", "src/server/line/webhook.ts", "src/server/line/invite-handoff.ts", "src/server/line/entry.ts",
  ];
  const production = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = `${dir}/${entry.name}`;
    return entry.isDirectory() ? production(path) : /\.[jt]sx?$/.test(path) && !/\.test\./.test(path) ? [path] : [];
  });
  for (const path of production("src")) {
    const src = readFileSync(path, "utf8");
    if (paths.includes(path) || /b137_recipient_(?:save|get)|from ["'][^"']*\/recipient["']/.test(src)) {
      assert.equal(/\bline_user_id\b/i.test(src), false, `B137 legacy destination forbidden: ${path}`);
    }
  }
  const resolver = readFileSync(paths[0], "utf8");
  assert.equal(/\b(console|logger|logServerError|audit_log)\b/.test(resolver), false, "B137 recipient module has no logging path");
  const cipher = readFileSync("src/server/line/recipient-crypto.ts", "utf8");
  assert.equal(/\b(console|logger|logServerError|audit_log)\b/.test(cipher), false, "B137 cipher has no logging path");
  const sql = readFileSync("supabase/migrations/20261224090000_b137_line_recipient.sql", "utf8");
  assert.equal(/\bline_user_id\b/i.test(sql), false, "B137 migration does not read legacy destination");
  const cron = readFileSync(paths[3], "utf8");
  assert.match(cron, /resolver: noRecipientResolver/, "B137 cron remains disconnected from recipient lookup");
  assert.equal(/\bRAISE\b|\baudit_log\b/i.test(sql), false, "B137 SQL has no raw-ID audit or raised diagnostics");
});

test("B137 real resolver OFF is null without DB, secrets or captured sends", async t => {
  const connect = t.mock.method(Client.prototype, "connect", async () => { throw new Error("unexpected database"); });
  const secrets = t.mock.fn(async () => null);
  const resolver = createLineRecipientResolver({}, secrets);
  assert.equal(await resolver({ orgId: "", channelId: "", linkId: "", contactId: "" }), null, "B137 OFF resolver null");
  const transport = createCapturedLineTransport({ mode: "accepted" });
  await runLinePushes({ env: {}, transport, resolver });
  assert.equal(connect.mock.callCount(), 0, "B137 OFF zero database access");
  assert.equal(secrets.mock.callCount(), 0, "B137 OFF zero secret reads");
  assert.equal(transport.calls.length, 0, "B137 OFF zero captured sends");
});

test("B137 verified writer derives B033 hash and sanitizes database failure", async t => {
  const subject = "U" + randomBytes(16).toString("hex"), identityPepper = randomBytes(32).toString("hex");
  const input = { subject, identityPepper, orgId: "synthetic", channelId: "synthetic", providerId: "synthetic" };
  const env = { LINE_RECIPIENT_ENCRYPTION_KEY: randomBytes(32).toString("base64") };
  const client = new Client();
  const statements: string[] = [];
  let saveArgs: unknown[] | undefined;
  const mock = t.mock.method(client, "query", async (sql: unknown, args: unknown[]) => {
    if (typeof sql === "string") statements.push(sql);
    if (typeof sql === "string" && /SAVEPOINT/.test(sql)) return { rows: [] };
    if (typeof sql === "string" && sql.includes("app.b137_recipient_save")) saveArgs = args;
    return { rows: [{ n: 0 }] };
  });
  assert.equal(await rememberVerifiedRecipientOn(client, input, {}), 0, "B137 missing key skips capture");
  assert.equal(mock.mock.callCount(), 0, "B137 missing key makes no SQL calls");
  assert.equal(await rememberVerifiedRecipientOn(client, input, env), 0, "B137 gateway mismatch result remains zero");
  assert.ok(saveArgs !== undefined, "B137 writer uses scoped gateway");
  assert.equal(saveArgs[4] === providerUserHash(input.providerId, subject, identityPepper), true, "B137 writer derives existing hash");
  // Spec-Change: CoS N-4 12/09, encryption before SQL.
  assert.equal(saveArgs.includes(subject), false, "B137 SQL binds no raw subject");
  assert.equal(await decryptRecipient(String(saveArgs[5]), { providerId: input.providerId, providerUserHash: String(saveArgs[4]) }, env) === subject, true, "B137 writer supplies encrypted verified subject");
  mock.mock.mockImplementation(async (sql: unknown) => {
    if (typeof sql === "string") statements.push(sql);
    if (typeof sql === "string" && /SAVEPOINT/.test(sql)) return { rows: [] };
    throw new Error("synthetic database diagnostic");
  });
  // Spec-Change: fix round 1 finding 3, capture is best effort within ingress.
  assert.equal(await rememberVerifiedRecipientOn(client, input, env), 0, "B137 writer never propagates raw database errors");
  assert.deepEqual(statements.slice(-2), ["ROLLBACK TO SAVEPOINT b137_recipient_capture", "RELEASE SAVEPOINT b137_recipient_capture"],
    "B137 capture failure rolls back only its savepoint");
});
