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

const enabled = { B137_LINE_PUSH_ENABLED: "true", LINE_PLATFORM_ENABLED: "true", LINE_PUSH_QUOTA_GUARD: "true", LINE_LIVE_TRANSPORT: "true" };
const ready = { ...enabled, LINE_PUSH_MONTHLY_LIMIT: "50" };
// Spec-Change: RD-08 / OPR-AC1–AC6, the sixth lane has the same outer gates.
const order = ["legacyRent", "v3Rent", "repair", "dispatch", "handoff", "ownerPaymentReminder"];

test("B137_RUNNER_PLATFORM_OFF / B137_RUNNER_GUARD_NOT_READY: every runner skipped before any DB access or HTTP", async t => {
  const spies = Object.keys(linePushRunners).map(key =>
    t.mock.method(linePushRunners, key as keyof typeof linePushRunners, async () => {
      throw new Error("unexpected runner invocation");
    }));
  const connect = t.mock.method(Client.prototype, "connect", async () => { throw new Error("unexpected DB access"); });
  const http = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected HTTP"); });
  const transport = createCapturedLineTransport({ mode: "accepted" });
  const cases: [Record<string, string | undefined>, string][] = [
    [{}, "platform_off"],
    [{ ...ready, LINE_PLATFORM_ENABLED: "false" }, "platform_off"],
    [enabled, "guard_not_ready"], // no explicit LINE_PUSH_MONTHLY_LIMIT
    [{ ...ready, LINE_PUSH_QUOTA_GUARD: undefined }, "guard_not_ready"],
    [{ ...ready, LINE_PUSH_QUOTA_GUARD: "false" }, "guard_not_ready"],
    [{ ...ready, LINE_PUSH_MONTHLY_LIMIT: "0" }, "guard_not_ready"],
    [{ ...ready, LINE_PUSH_MONTHLY_LIMIT: "181" }, "guard_not_ready"],
    [{ ...ready, LINE_LIVE_TRANSPORT: undefined }, "guard_not_ready"],
    [{ ...ready, B137_LINE_PUSH_ENABLED: undefined }, "guard_not_ready"],
    [{ ...ready, B137_LINE_PUSH_ENABLED: "false" }, "guard_not_ready"],
  ];
  for (const [env, skipped] of cases) {
    for (const injected of [transport, undefined]) {
      const result = await runLinePushes({ env, transport: injected, resolver: async () => ({ to: "U" + "0".repeat(32), identityPepper: "x" }),
        origin: "https://example.invalid", limits: { maxClaimsPerRunner: 5, wallClockMs: 1000 } });
      assert.deepEqual(result, {
        claimed: 0, processed: 0, sent: 0, noRecipient: 0,
        runners: order.map(runner => ({ runner, skipped })),
      }, `${skipped} ${JSON.stringify(env)}`);
    }
  }
  assert.equal(transport.calls.length, 0, "B137_RUNNER_GUARD_NOT_READY zero sends");
  assert.equal(connect.mock.callCount(), 0, "B137_RUNNER_GUARD_NOT_READY zero DB");
  assert.equal(http.mock.callCount(), 0, "B137_RUNNER_GUARD_NOT_READY zero HTTP");
  for (const spy of spies) assert.equal(spy.mock.callCount(), 0);
});

test("B-137 phase 0: explicit null test resolver returns null", async () => {
  assert.equal(await noRecipientResolver({ orgId: "", channelId: "", linkId: "", contactId: "" }), null);
});

test("F14 / OPR-AC1,2,5: handoffs use the bound policy before isolated OPR discovery and admission", async t => {
  const org = "10000000-0000-4000-8000-000000000001";
  const events: string[] = [];
  const policyBound = new WeakSet<Client>();
  t.mock.method(Client.prototype, "connect", async () => {});
  t.mock.method(Client.prototype, "end", async () => {});
  t.mock.method(Client.prototype, "query", async function(this: Client, sql: string, args: unknown[]) {
    if (sql.includes("allowed_contact_ids")) return { rows: [{ ids: [org] }] };
    if (sql.includes("set_config('app.f14_line_events'")) {
      policyBound.add(this);
      events.push("bind");
    }
    if (sql.includes("app.b136_pending_line")) {
      assert.ok(policyBound.has(this));
      events.push("shared");
      return { rows: [{ org_id: org }] };
    }
    if (sql.includes("owner_payment_reminder_line_due")) {
      if (policyBound.has(this)) events.push("shared OPR query");
      if (sql.includes("unnest")) {
        events.push("OPR discovery");
        return { rows: [{ org_id: org }] };
      }
      return { rows: [{ id: "hold" }, { id: "reported" }, { id: "day3" }] };
    }
    if (sql.includes("owner_payment_reminder_line_reconcile")) {
      events.push(`reconcile ${args[1]}`);
      return { rows: [{ done: args[1] === "hold" }] };
    }
    if (sql.includes("owner_payment_reminder_claim")) {
      return { rows: [{ stage_id: args[1], claim_id: "claim", stage: args[1], payment_id: "payment", owner_contact_id: "owner" }] };
    }
    if (sql.includes("owner_payment_reminder_finish")) {
      events.push(`${args[1]} ${args[3]}`);
      return { rows: [{ ok: true }] };
    }
    if (sql.includes("owner_payment_reminder_line_context")) {
      events.push(`context ${args[1]}`);
      return { rows: [{ context: { status: "suppressed" } }] };
    }
    if (sql.includes("owner_payment_reminder_line_reserve")) events.push("unexpected reserve");
    return { rows: [] };
  });
  // Spec-Change: PLT-55 / G4: this lane is the same run as every 15 minutes (line-now.ts). It isn't asked by company: the
  // database knows which messages are open and checks company, kind and person of each one.
  t.mock.method(linePushRunners, "handoff", async (deps: Parameters<typeof linePushRunners.handoff>[0] = {}) => {
    events.push("handoff");
    assert.equal(deps.env, ready);
    assert.equal(deps.transport, transport);
    assert.ok(deps.deadline! > Date.now(), "the run's own time limit holds here too");
    return { due: true, closed: 0, asked: 0, outcomes: {} };
  });
  const transport = createCapturedLineTransport({ mode: "accepted" });
  const result = await runLinePushes({ env: ready, origin: "https://staging.condola.app", transport,
    resolver: async () => { events.push("resolver"); return null; } });
  assert.deepEqual(events, ["bind", "shared", "handoff", "OPR discovery", "reconcile hold",
    "reconcile reported", "context reported", "reported suppressed", "reconcile day3", "context day3", "day3 suppressed"]);
  assert.equal(result.claimed, 2);
  assert.equal(result.sent, 0);
  assert.equal(transport.calls.length, 0);
});

for (const failure of ["discovery", "per-org"] as const) {
  test(`OPR-AC5: ${failure} due query failure leaves other LINE lanes running`, async t => {
    const org = "10000000-0000-4000-8000-000000000001";
    const contact = "10000000-0000-4000-8000-000000000002";
    const warn = t.mock.method(console, "warn", () => {});
    t.mock.method(Client.prototype, "connect", async () => {});
    t.mock.method(Client.prototype, "end", async () => {});
    t.mock.method(Client.prototype, "query", async (sql: string) => {
      if (sql.includes("owner_payment_reminder_line_due") &&
          (failure === "discovery" || sql.includes(" AS id"))) throw new Error("synthetic due query failure");
      if (sql.includes("allowed_contact_ids")) return { rows: [{ ids: [contact] }] };
      if (sql.includes("SELECT o.id::text AS org_id")) return { rows: [{
        org_id: org, legacyRent: true, v3Rent: false, repair: false, dispatch: false, ownerPaymentReminder: true,
      }] };
      if (sql.includes("owner_payment_reminder_line_due")) return { rows: [{ org_id: org }] };
      if (sql.includes("app.line_now_due(")) return { rows: [{ due: false }] };
      return { rows: [] };
    });
    const legacy = t.mock.method(linePushRunners, "legacyRent", async () => ({ claimed: 1,
      results: [{ claimId: "synthetic", outcome: "sent" as const }] }));
    const transport = createCapturedLineTransport({ mode: "accepted" });
    await assert.doesNotReject(async () => {
      const result = await runLinePushes({ env: ready, transport, resolver: noRecipientResolver, origin: "https://staging.condola.app" });
      assert.equal(result.sent, 1);
      assert.equal(legacy.mock.callCount(), 1);
      assert.equal(transport.calls.length, 0);
      assert.equal(warn.mock.callCount(), 1);
    }, "OPR_LANE_ISOLATION: due query failure must not abort other lanes");
  });
}

test("B137_CRON_ROUTE: auth rejects missing/wrong headers; guard not ready runs nothing; response has counts only", async t => {
  const keys = ["CRON_SECRET", "DEMO_MODE", "LINE_PLATFORM_ENABLED", "LINE_LIVE_TRANSPORT", "LINE_PUSH_QUOTA_GUARD", "LINE_PUSH_MONTHLY_LIMIT", "B137_LINE_PUSH_ENABLED"] as const;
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
  delete process.env.LINE_PUSH_MONTHLY_LIMIT; // guard not ready
  const request = (header?: string) => new Request("https://example.invalid/api/cron/line-push?task=line-push", {
    method: "POST", headers: header !== undefined ? { "x-cron-secret": header } : {},
  });
  const connect = t.mock.method(Client.prototype, "connect", async () => { throw new Error("unexpected DB access"); });
  const http = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected HTTP"); });
  assert.equal((await POST(request())).status, 401);
  assert.equal((await POST(request(randomBytes(32).toString("hex")))).status, 401);
  const configured = process.env.CRON_SECRET;
  delete process.env.CRON_SECRET; // unset server secret: no header and an empty header both fail closed
  assert.equal((await POST(request())).status, 401);
  assert.equal((await POST(request(""))).status, 401);
  process.env.CRON_SECRET = configured;
  process.env.DEMO_MODE = "true";
  assert.equal((await POST(request("demo-cron"))).status, 401);
  process.env.DEMO_MODE = "false";
  const response = await POST(request(process.env.CRON_SECRET));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { claimed: 0, processed: 0, sent: 0, noRecipient: 0, runnersSkipped: 6, runnersRun: 0 });
  Object.assign(process.env, ready);
  for (const activation of [undefined, "false", "ON"]) {
    if (activation === undefined) delete process.env.B137_LINE_PUSH_ENABLED;
    else process.env.B137_LINE_PUSH_ENABLED = activation;
    const off = await POST(request(process.env.CRON_SECRET));
    assert.equal(off.status, 200);
    assert.deepEqual(await off.json(), { claimed: 0, processed: 0, sent: 0, noRecipient: 0, runnersSkipped: 6, runnersRun: 0 });
  }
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
  const sql = readFileSync("supabase/migrations/20261231180000_b137_line_recipient.sql", "utf8");
  assert.equal(/\bline_user_id\b/i.test(sql), false, "B137 migration does not read legacy destination");
  const cron = readFileSync(paths[3], "utf8");
  // The route injects neither a transport nor a resolver: production defaults (selectLineTransport and the
  // B-137 resolver) apply behind every gate in runLinePushes.
  assert.match(cron, /runLinePushes\(\{ env: process\.env, origin: new URL\(request\.url\)\.origin \}\)/, "B137 cron uses production defaults");
  assert.equal(/\b(transport|resolver)\s*:/.test(cron), false, "B137 cron injects no transport or resolver");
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

test("OPR-AC6: a closed Worker gate prevents both registration and task-entry SQL", async t => {
  const { runOwnerReportKick } = await import("./push-runner");
  const { scheduleOwnerReportKick } = await import("./owner-report-kick");
  const orgId = "10000000-0000-4000-8000-000000000001";
  const session = { orgId, liveOrgId: orgId, environment: "live", kind: "tenant", userId: orgId, sessionId: orgId,
    email: "", name: "", locale: "en", role: null, calendar: "gregorian", leaseId: null } as const;
  const key = Symbol.for("__cloudflare-context__");
  const globals = globalThis as Record<symbol, unknown>;
  const prior = globals[key], env = process.env;
  t.after(() => {
    process.env = env;
    if (prior === undefined) delete globals[key]; else globals[key] = prior;
  });
  const work: Promise<unknown>[] = [];
  globals[key] = { ctx: { waitUntil: (p: Promise<unknown>) => work.push(p) } };
  const connect = t.mock.method(Client.prototype, "connect", async () => { throw new Error("unexpected SQL"); });
  const http = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected HTTP"); });
  for (const gate of Object.keys(ready)) {
    for (const value of [undefined, "false", "invalid", "0", "181"]) {
      process.env = { ...env, ...ready, CONDOLA_ENV: "staging", [gate]: value };
      scheduleOwnerReportKick(session, orgId);
      await runOwnerReportKick(orgId, orgId, Date.now() + 8000);
    }
  }
  await Promise.all(work);
  assert.equal(work.length, 0);
  assert.equal(connect.mock.callCount(), 0);
  assert.equal(http.mock.callCount(), 0);
});

test("OPR-AC1/3/5: target selection and claim share a transaction, mismatches roll back before context", async t => {
  const { runOwnerPaymentReminderPushes } = await import("./owner-payment-reminder-pushes");
  const org = "10000000-0000-4000-8000-000000000001";
  const reportId = "20000000-0000-4000-8000-000000000001";
  const events: string[] = [];
  const transport = createCapturedLineTransport({ mode: "accepted" });
  let now = Date.now(), scenario = "";
  const selected = new WeakSet<Client>();
  t.mock.method(Date, "now", () => now);
  t.mock.method(Client.prototype, "connect", async () => { events.push("connect"); });
  t.mock.method(Client.prototype, "end", async () => {});
  t.mock.method(Client.prototype, "query", async function(this: Client, sql: string, args: unknown[]) {
    if (sql === "COMMIT" || sql === "ROLLBACK") events.push(sql);
    if (sql.includes("owner_payment_reminder_reported_due")) {
      selected.add(this);
      events.push("lookup", ...args as string[]);
      if (scenario === "expired") now += 8000;
      return { rows: scenario === "miss" ? [] : [{ id: "first" }] };
    }
    if (sql.includes("owner_payment_reminder_claim")) {
      events.push(selected.has(this) ? "claim" : "wrong client", ...args as string[]);
      return { rows: [{ stage_id: scenario === "id" ? "other" : "first", payment_id: scenario === "edit" ? org : reportId,
        stage: scenario === "stage" ? "day3" : "reported", claim_id: "token" }] };
    }
    if (sql.includes("owner_payment_reminder")) events.push("unexpected gateway");
    return { rows: [] };
  });
  const options = { env: ready, transport, resolveRecipient: noRecipientResolver, origin: "https://staging.condola.app", deadline: now + 8000 };
  for (const invalid of [{}, { reportId: undefined }, { reportId: "" }, { reportId, limit: 1 }, { reportId: "invalid" }]) {
    await runOwnerPaymentReminderPushes(org, { ...options, ...invalid } as Parameters<typeof runOwnerPaymentReminderPushes>[1]);
  }
  assert.deepEqual(events, []);
  for (scenario of ["id", "stage", "edit", "miss", "expired"]) {
    events.length = 0;
    const result = await runOwnerPaymentReminderPushes(org, { ...options, reportId });
    assert.equal(result.claimed, 0);
    assert.deepEqual(result.results, [], `OPR target mismatch or miss must be silent: ${scenario}`);
    assert.deepEqual(events, ["connect", "lookup", org, reportId, ...(scenario === "miss" || scenario === "expired"
      ? ["COMMIT"] : ["claim", org, "first", "ROLLBACK"])]);
  }
  assert.equal(transport.calls.length, 0);
});
