import assert from "node:assert/strict";
import test from "node:test";
import type { LineEnv } from "./config";
import { createLiveLineTransport, liveLineTransportReady, selectLineTransport } from "./live-transport";
import { resolveLineAccessToken } from "./secrets";
import type { LineMessage, LineTransport, PushRequest } from "./transport";

const channelId = "test-channel";
const token = "fake.token.not.real";
const to = "U" + "a".repeat(32);
const messages: readonly LineMessage[] = [{ type: "text", text: "fake-private-message" }];
const retryKey = "test-retry-key";
const replyToken = "test-reply-token";
const push: PushRequest = { channelId, to, messages, headers: { "X-Line-Retry-Key": retryKey } };
const enabled = { B137_LINE_PUSH_ENABLED: "true", LINE_LIVE_TRANSPORT: "true", LINE_PLATFORM_ENABLED: "true", LINE_PUSH_QUOTA_GUARD: "true", LINE_PUSH_MONTHLY_LIMIT: "50" };

async function both(transport: LineTransport) {
  return [await transport.push(push), await transport.reply(replyToken, messages)];
}

function live(fetchImpl: typeof fetch, extra: Partial<Parameters<typeof createLiveLineTransport>[0]> = {}) {
  return createLiveLineTransport({
    env: enabled,
    fetchImpl,
    resolveAccessToken: id => {
      assert.equal(id, channelId);
      return token;
    },
    replyChannelId: channelId,
    ...extra,
  });
}

test("B-137: selector gates every combination and exact switch values; off means zero injected and global fetch calls", async t => {
  const globalFetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected global fetch"); });
  const fetchImpl = t.mock.fn(async () => new Response(null, { status: 200 }));
  const resolveAccessToken = t.mock.fn(() => token);
  for (const live of [false, true]) {
    for (const platform of [false, true]) {
      for (const guard of [false, true]) {
        const transport = selectLineTransport({
          B137_LINE_PUSH_ENABLED: "true",
          LINE_LIVE_TRANSPORT: String(live),
          LINE_PLATFORM_ENABLED: String(platform),
          LINE_PUSH_QUOTA_GUARD: String(guard),
          LINE_PUSH_MONTHLY_LIMIT: "50",
        }, { fetchImpl, resolveAccessToken, replyChannelId: channelId });
        if (live && platform && guard) continue;
        assert.deepEqual(await both(transport), [{ status: "failed" }, { status: "failed" }]);
      }
    }
  }
  for (const env of [
    {},
    ...[undefined, "false", "TRUE", "1"].map(value => ({ ...enabled, B137_LINE_PUSH_ENABLED: value })),
    ...[undefined, "TRUE", "ON", "1", " true ", ""].map(value => ({ ...enabled, LINE_LIVE_TRANSPORT: value })),
    { ...enabled, LINE_PUSH_MONTHLY_LIMIT: "181" },
  ]) {
    assert.deepEqual(await both(selectLineTransport(env, { fetchImpl, resolveAccessToken, replyChannelId: channelId })),
      [{ status: "failed" }, { status: "failed" }]);
    await both(selectLineTransport(env)); // Also exercise the real defaults while OFF.
  }
  assert.equal(fetchImpl.mock.callCount(), 0);
  assert.equal(resolveAccessToken.mock.callCount(), 0);
  assert.equal(globalFetch.mock.callCount(), 0);
  for (const guard of ["true", "ON"]) {
    const transport = selectLineTransport({ ...enabled, LINE_PUSH_QUOTA_GUARD: guard },
      { fetchImpl, resolveAccessToken, replyChannelId: channelId });
    assert.deepEqual(await both(transport), [{ status: "accepted" }, { status: "accepted" }]);
  }
  assert.equal(fetchImpl.mock.callCount(), 4);
  assert.equal(globalFetch.mock.callCount(), 0);
});

test("B137_TRANSPORT_REFUSES_WITHOUT_GUARD: the live adapter itself makes zero token lookups and zero fetch calls unless the guard is ready", async t => {
  const globalFetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected global fetch"); });
  const fetchImpl = t.mock.fn(async () => new Response(null, { status: 200 }));
  const resolveAccessToken = t.mock.fn(() => token);
  const closed: Record<string, string | undefined>[] = [
    {},
    { ...enabled, B137_LINE_PUSH_ENABLED: undefined },
    { ...enabled, B137_LINE_PUSH_ENABLED: "false" },
    { ...enabled, LINE_PUSH_QUOTA_GUARD: undefined },
    { ...enabled, LINE_PUSH_QUOTA_GUARD: "false" },
    { ...enabled, LINE_PUSH_QUOTA_GUARD: "" },
    // The config's implicit 180 default is not a configured quota.
    { ...enabled, LINE_PUSH_MONTHLY_LIMIT: undefined },
    ...["0", "181", "-1", "5O", " 50", ""].map(limit => ({ ...enabled, LINE_PUSH_MONTHLY_LIMIT: limit })),
    { ...enabled, LINE_PLATFORM_ENABLED: "false" },
    { ...enabled, LINE_PLATFORM_ENABLED: undefined },
    { ...enabled, LINE_LIVE_TRANSPORT: "false" },
    { ...enabled, LINE_LIVE_TRANSPORT: undefined },
  ];
  for (const env of closed) {
    assert.equal(liveLineTransportReady(env), false, JSON.stringify(env));
    // Built directly, bypassing selectLineTransport: the adapter must still refuse.
    const transport = createLiveLineTransport({ env, fetchImpl, resolveAccessToken, replyChannelId: channelId });
    assert.deepEqual(await both(transport), [{ status: "failed" }, { status: "failed" }]);
  }
  // The gate is read at call time: closing it after construction also refuses.
  const env: Record<string, string | undefined> = { ...enabled };
  const transport = createLiveLineTransport({ env, fetchImpl, resolveAccessToken, replyChannelId: channelId });
  env.LINE_PUSH_QUOTA_GUARD = "false";
  assert.deepEqual(await both(transport), [{ status: "failed" }, { status: "failed" }]);
  assert.equal(fetchImpl.mock.callCount(), 0, "B137_TRANSPORT_REFUSES_WITHOUT_GUARD zero injected fetch");
  assert.equal(globalFetch.mock.callCount(), 0, "B137_TRANSPORT_REFUSES_WITHOUT_GUARD zero global fetch");
  assert.equal(resolveAccessToken.mock.callCount(), 0, "B137_TRANSPORT_REFUSES_WITHOUT_GUARD zero token lookups");
  // Positive control: the same adapter sends once the guard is ready again.
  env.LINE_PUSH_QUOTA_GUARD = "true";
  assert.equal(liveLineTransportReady(env), true);
  assert.deepEqual(await both(transport), [{ status: "accepted" }, { status: "accepted" }]);
  assert.equal(fetchImpl.mock.callCount(), 2);
  assert.equal(globalFetch.mock.callCount(), 0);
});

for (const via of ["direct", "selector"]) {
  test(`B-137: ${via} checks the explicit monthly limit with a single read`, async t => {
    let reads = 0;
    const env = {
      ...enabled,
      get LINE_PUSH_MONTHLY_LIMIT() { return ++reads === 1 ? undefined : "0"; },
    };
    const fetchImpl = t.mock.fn(async () => new Response(null, { status: 200 }));
    const resolveAccessToken = t.mock.fn(() => token);
    const deps = { fetchImpl, resolveAccessToken, replyChannelId: channelId };
    const transport = via === "direct" ? createLiveLineTransport({ env, ...deps }) : selectLineTransport(env, deps);
    assert.deepEqual(await transport.reply(replyToken, messages), { status: "failed" });
    assert.equal(reads, 1);
    assert.equal(resolveAccessToken.mock.callCount(), 0);
    assert.equal(fetchImpl.mock.callCount(), 0);
  });

  for (const method of ["push", "reply"]) {
    for (const gate of Object.keys(enabled)) {
      test(`B137_TRANSPORT_REFUSES_IN_FLIGHT: ${via} ${method} when ${gate} closes during token resolution`, async t => {
        const env: LineEnv = { ...enabled };
        const globalFetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected global fetch"); });
        const fetchImpl = t.mock.fn(async () => new Response(null, { status: 200 }));
        const resolveAccessToken = t.mock.fn(async () => {
          await Promise.resolve();
          delete env[gate];
          return token;
        });
        const deps = { fetchImpl, resolveAccessToken, replyChannelId: channelId };
        const transport = via === "direct" ? createLiveLineTransport({ env, ...deps }) : selectLineTransport(env, deps);
        const result = method === "push" ? await transport.push(push) : await transport.reply(replyToken, messages);
        assert.equal(resolveAccessToken.mock.callCount(), 1);
        assert.equal(fetchImpl.mock.callCount(), 0);
        assert.equal(globalFetch.mock.callCount(), 0);
        assert.deepEqual(result, { status: "failed" });
      });
    }
  }

  for (const gate of Object.keys(enabled)) {
    for (const timing of ["during token resolution", "between prepare and submit"]) {
      test(`B137_TRANSPORT_REFUSES_IN_FLIGHT: ${via} prepared push when ${gate} closes ${timing}`, async t => {
        const env: LineEnv = { ...enabled };
        const globalFetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected global fetch"); });
        const fetchImpl = t.mock.fn(async () => new Response(null, { status: 200 }));
        const resolveAccessToken = t.mock.fn(async () => {
          await Promise.resolve();
          if (timing === "during token resolution") delete env[gate];
          return token;
        });
        const deps = { fetchImpl, resolveAccessToken };
        const transport = via === "direct" ? createLiveLineTransport({ env, ...deps }) : selectLineTransport(env, deps);
        assert.ok(transport.preparePush);
        const prepared = await transport.preparePush(push);
        if (timing === "during token resolution") {
          assert.deepEqual(prepared, { status: "suppressed" });
        } else {
          assert.equal(prepared.status, "ready");
          // OPR-AC5: authorization and reservation happen in this interval.
          env[gate] = gate === "LINE_PUSH_MONTHLY_LIMIT" ? "0" : "false";
          assert.deepEqual(await prepared.submit(), { status: "failed" });
        }
        assert.equal(resolveAccessToken.mock.callCount(), 1);
        assert.equal(fetchImpl.mock.callCount(), 0);
        assert.equal(globalFetch.mock.callCount(), 0);
      });
    }
  }
}

test("B137_TRANSPORT_REFUSES_IN_FLIGHT: prepared submit rechecks readiness after serializing the body", async t => {
  const env = { ...enabled };
  const globalFetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected global fetch"); });
  const fetchImpl = t.mock.fn(async () => new Response(null, { status: 200 }));
  const transport = live(fetchImpl, { env });
  // Close the gate after submit's entry check, during JSON.stringify.
  const message: LineMessage = {
    type: "text",
    get text() {
      env.LINE_PUSH_QUOTA_GUARD = "false";
      return messages[0].text;
    },
  };
  const prepared = await transport.preparePush!({ ...push, messages: [message] });
  assert.equal(prepared.status, "ready");
  assert.equal(env.LINE_PUSH_QUOTA_GUARD, "true");
  assert.deepEqual(await prepared.submit(), { status: "failed" });
  assert.equal(env.LINE_PUSH_QUOTA_GUARD, "false");
  assert.equal(fetchImpl.mock.callCount(), 0);
  assert.equal(globalFetch.mock.callCount(), 0);
});

test("B-137: readiness validates the explicit limit without reading it again", () => {
  let reads = 0;
  const env = { ...enabled, get LINE_PUSH_MONTHLY_LIMIT() { return ++reads === 1 ? "180" : undefined; } };
  assert.equal(liveLineTransportReady(env), true);
  assert.equal(reads, 1);
});

test("live push/reply use correct endpoint, channel token, exact payload and retry header", async t => {
  const fetchImpl = t.mock.fn<typeof fetch>(async () => new Response(null, { status: 200 }));
  const resolveAccessToken = t.mock.fn((id: string) => id === channelId ? token : "fake.reply.bearer.not.real");
  const transport = live(fetchImpl, { resolveAccessToken, replyChannelId: "test-webhook-channel" });
  assert.deepEqual(await both(transport), [{ status: "accepted" }, { status: "accepted" }]);
  // The adapter itself does not create a new idempotency key on subsequent attempts.
  assert.deepEqual(await transport.push(push), { status: "accepted" });
  assert.deepEqual(resolveAccessToken.mock.calls.map(call => call.arguments), [[channelId], ["test-webhook-channel"], [channelId]]);
  assert.equal(fetchImpl.mock.callCount(), 3);
  for (const [index, call] of fetchImpl.mock.calls.entries()) {
    const [url, init] = call.arguments;
    const isPush = index !== 1;
    assert.equal(url, `https://api.line.me/v2/bot/message/${isPush ? "push" : "reply"}`);
    assert.equal(init?.method, "POST");
    assert.equal(init?.redirect, "manual");
    assert.ok(init?.signal instanceof AbortSignal);
    assert.deepEqual(init?.headers, {
      Authorization: `Bearer ${isPush ? token : "fake.reply.bearer.not.real"}`,
      "Content-Type": "application/json",
      ...(isPush ? { "X-Line-Retry-Key": retryKey } : {}),
    });
    assert.deepEqual(JSON.parse(String(init?.body)), isPush ? { to, messages } : { replyToken, messages });
  }
});

for (const [code, pushStatus, replyStatus] of [
  [200, "accepted", "accepted"], [201, "accepted", "accepted"], [204, "accepted", "accepted"], [299, "accepted", "accepted"],
  [409, "duplicateAccepted", "failed"],
  [400, "failed", "failed"], [401, "failed", "failed"], [403, "failed", "failed"], [404, "failed", "failed"],
  [429, "retryable", "timeout"], [500, "retryable", "timeout"], [502, "retryable", "timeout"], [503, "retryable", "timeout"], [599, "retryable", "timeout"],
  [302, "timeout", "failed"], [418, "timeout", "failed"],
] as const) {
  test(`HTTP ${code}: push ${pushStatus}, reply ${replyStatus}`, async () => {
    const transport = live(async () => new Response(null, { status: code }));
    assert.deepEqual(await both(transport), [{ status: pushStatus }, { status: replyStatus }], "OPR_HTTP_CLASSIFICATION: unexpected provider outcome");
  });
}

test("network rejection and abort rejection are timeout", async () => {
  for (const error of [new Error("fake network failure"), new DOMException("fake abort", "AbortError")]) {
    assert.deepEqual(await both(live(async () => { throw error; })), [{ status: "timeout" }, { status: "timeout" }]);
  }
});

test("deadline aborts both requests even if fetch ignores its signal", async () => {
  const signals: AbortSignal[] = [];
  const transport = live(async (_url, init) => {
    signals.push(init!.signal!);
    return new Promise<Response>(() => {});
  }, { timeoutMs: 5 });
  assert.deepEqual(await both(transport), [{ status: "timeout" }, { status: "timeout" }]);
  assert.equal(signals.length, 2);
  assert.ok(signals.every(signal => signal.aborted));
});

test("resolver timeout cannot initiate a late HTTP request", async t => {
  const pending: ((value: string) => void)[] = [];
  const fetchImpl = t.mock.fn(async () => new Response(null, { status: 200 }));
  const transport = live(fetchImpl, { timeoutMs: 5, resolveAccessToken: () => new Promise(resolve => pending.push(resolve)) });
  assert.deepEqual(await both(transport), [{ status: "timeout" }, { status: "timeout" }]);
  assert.equal(pending.length, 2);
  pending.forEach(resolve => resolve(token));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(fetchImpl.mock.callCount(), 0);
});

test("B137_CREDENTIAL_GATE: live switch revoked during access-token lookup prevents HTTP", async t => {
  const env = { ...enabled };
  const fetchImpl = t.mock.fn(async () => new Response(null, { status: 200 }));
  const transport = live(fetchImpl, { env, resolveAccessToken: async () => {
    env.LINE_LIVE_TRANSPORT = "false";
    return token;
  } });
  assert.deepEqual(await transport.push(push), { status: "failed" }, "B137_CREDENTIAL_GATE: revoked live switch still admitted a push");
  assert.equal(fetchImpl.mock.callCount(), 0);
});

test("B-137 prepared push resolves credentials before caller authorization and starts HTTP without another lookup", async () => {
  const events: string[] = [];
  const transport = live(async () => {
    events.push("http");
    return new Response(null, { status: 200 });
  }, { resolveAccessToken: async id => {
    assert.equal(id, channelId);
    events.push("credentials");
    return token;
  } });
  assert.ok(transport.preparePush);
  const prepared = await transport.preparePush(push);
  assert.ok(prepared?.status === "ready", "OPR_PREPARE_RESULT: expected a prepared request");
  assert.deepEqual(events, ["credentials"]);
  events.push("authorized");
  const outcome = prepared.submit();
  assert.deepEqual(events, ["credentials", "authorized", "http"], "HTTP starts synchronously after final authorization");
  assert.deepEqual(await outcome, { status: "accepted" });
});

test("B-137 prepared push is closed by a later live switch change, invalid credentials or a lookup deadline", async t => {
  const env = { ...enabled };
  const fetchImpl = t.mock.fn(async () => new Response(null, { status: 200 }));
  const transport = live(fetchImpl, { env });
  assert.ok(transport.preparePush);
  const prepared = await transport.preparePush(push);
  assert.ok(prepared?.status === "ready", "OPR_PREPARE_RESULT: expected a prepared request");
  env.LINE_LIVE_TRANSPORT = "false";
  assert.deepEqual(await prepared.submit(), { status: "failed" });
  assert.deepEqual(await transport.preparePush(push), { status: "suppressed" }, "OPR_PREPARE_RESULT: switch off must suppress");
  const invalid = live(fetchImpl, { resolveAccessToken: () => "invalid header\n" });
  assert.deepEqual(await invalid.preparePush!(push), { status: "pre_send_failure" }, "OPR_PREPARE_RESULT: invalid credentials must retry");
  let resolveLate: ((value: string) => void) | undefined;
  const timedOut = live(fetchImpl, { timeoutMs: 5, resolveAccessToken: () => new Promise(resolve => { resolveLate = resolve; }) });
  assert.deepEqual(await timedOut.preparePush!(push), { status: "pre_send_failure" }, "OPR_PREPARE_RESULT: credential deadline must retry");
  resolveLate!(token);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(fetchImpl.mock.callCount(), 0);
});

test("OPR-AC5: credential failure remains distinguishable from a closed live gate", async t => {
  const env = { ...enabled };
  const fetchImpl = t.mock.fn(async () => new Response(null, { status: 200 }));
  let lookups = 0;
  const transport = live(fetchImpl, { env, resolveAccessToken: async () => {
    if (++lookups === 1) throw new Error("synthetic transient credential failure");
    return token;
  } });
  assert.deepEqual(await transport.preparePush!(push), { status: "pre_send_failure" }, "OPR_PREPARE_RESULT: credential exception must retry");
  assert.equal(fetchImpl.mock.callCount(), 0);
  const prepared = await transport.preparePush!(push);
  assert.ok(prepared?.status === "ready");
  assert.deepEqual(await prepared.submit(), { status: "accepted" });
  assert.equal(fetchImpl.mock.callCount(), 1);
  env.LINE_LIVE_TRANSPORT = "false";
  assert.deepEqual(await transport.preparePush!(push), { status: "suppressed" });
  assert.equal(lookups, 2);
});

test("missing/empty token or resolver error returns failed with no fetch; unbound reply also fails", async t => {
  const fetchImpl = t.mock.fn(async () => new Response(null, { status: 200 }));
  for (const resolveAccessToken of [() => null, () => "", () => " ", () => { throw new Error("fake lookup error"); }]) {
    assert.deepEqual(await both(live(fetchImpl, { resolveAccessToken })), [{ status: "failed" }, { status: "failed" }]);
  }
  assert.deepEqual(await live(fetchImpl, { replyChannelId: undefined }).reply(replyToken, messages), { status: "failed" });
  assert.equal(fetchImpl.mock.callCount(), 0);
});

test("private values never surface from transport or resolver failure, including echoed provider data; no console calls", async t => {
  const spies = Object.keys(console)
    .filter(key => typeof console[key as keyof Console] === "function" && key !== "Console")
    .map(key => t.mock.method(console, key as "log", () => {}));
  const sensitive = [token, to, messages[0].text, replyToken];
  const echo = sensitive.join(" ");
  for (const transport of [
    live(async () => { throw new Error(echo); }),
    live(async () => new Response(echo, { status: 500 })),
    live(async () => new Response(echo, { status: 400 })),
    live(async () => new Response(echo, { status: 200 })),
    live(async () => { throw new Error(echo); }, { resolveAccessToken: () => { throw new Error(echo); } }),
  ]) {
    // Any thrown exception fails this test, even if its message is sanitized.
    const serialized = JSON.stringify(await both(transport));
    for (const value of sensitive) assert.ok(!serialized.includes(value));
  }
  assert.equal(await resolveLineAccessToken(channelId, {
    env: { LINE_MESSAGING_TOKENS: JSON.stringify({ ref: token }) },
    lookupRef: () => { throw new Error(echo); },
  }), null);
  for (const spy of spies) assert.equal(spy.mock.callCount(), 0);
});

test("token resolution selects only the channel ref's own nonempty string", async t => {
  const lookupRef = t.mock.fn((id: string) => id === channelId ? "token-ref" : null);
  const env = { LINE_MESSAGING_TOKENS: JSON.stringify({ "token-ref": token, other: "test-other-token-not-real" }) };
  assert.equal(await resolveLineAccessToken(channelId, { env, lookupRef }), token);
  assert.equal(await resolveLineAccessToken("missing-channel", { env, lookupRef }), null);
  assert.equal(await resolveLineAccessToken(channelId, { env, lookupRef: () => "missing-ref" }), null);
  assert.equal(await resolveLineAccessToken(channelId, { env, lookupRef: () => "toString" }), null);
  assert.deepEqual(lookupRef.mock.calls.map(call => call.arguments), [[channelId], ["missing-channel"]]);
  for (const raw of [undefined, "{", "null", "[]", '"string"', "123", "true",
    '{"token-ref":""}', '{"token-ref":"  "}', '{"token-ref":null}', '{"token-ref":123}', '{"token-ref":{}}']) {
    assert.equal(await resolveLineAccessToken(channelId, { env: { LINE_MESSAGING_TOKENS: raw }, lookupRef }), null);
  }
});

test("malformed token or retry key fails closed with zero fetch calls (never misread as uncertain)", async t => {
  const fetchImpl = t.mock.fn(async () => new Response(null, { status: 200 }));
  for (const bad of [token + "\n", " " + token, "tok en", "tok\u0000en"]) {
    const transport = live(fetchImpl as unknown as typeof fetch, { resolveAccessToken: () => bad });
    assert.deepEqual(await transport.push(push), { status: "failed" });
    assert.deepEqual(await transport.reply(replyToken, messages), { status: "failed" });
  }
  for (const key of ["", " ", "bad key", "k\n"]) {
    const transport = live(fetchImpl as unknown as typeof fetch);
    assert.deepEqual(await transport.push({ ...push, headers: { "X-Line-Retry-Key": key } }), { status: "failed" });
  }
  assert.equal(fetchImpl.mock.callCount(), 0);
  assert.equal(await resolveLineAccessToken(channelId, { env: { LINE_MESSAGING_TOKENS: JSON.stringify({ ref: token + "\n" }) }, lookupRef: () => "ref" }), null);
});

test("response body is released unread", async t => {
  let cancelled = 0;
  const fetchImpl = t.mock.fn(async () => {
    const body = new ReadableStream({ cancel() { cancelled++; } });
    return new Response(body, { status: 200 });
  });
  const transport = live(fetchImpl as unknown as typeof fetch);
  assert.deepEqual(await transport.push(push), { status: "accepted" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cancelled, 1);
});

test("a fetch that rejects after the deadline causes no unhandled rejection", async t => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));
  const fetchImpl = t.mock.fn((_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
    init.signal?.addEventListener("abort", () => setTimeout(() => reject(new Error("aborted late")), 5));
  }));
  const transport = live(fetchImpl as unknown as typeof fetch, { timeoutMs: 10 });
  assert.deepEqual(await transport.push(push), { status: "timeout" });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(unhandled, []);
});
