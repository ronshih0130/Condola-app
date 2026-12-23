import assert from "node:assert/strict";
import test from "node:test";
import { createLineFriendCheck } from "./friend-check";

const subject = "U" + "a1".repeat(16), token = "fixture-token";
const checked = (respond: (url: string, init: RequestInit) => Promise<Response>, resolveAccessToken: () => string | null = () => token) =>
  createLineFriendCheck({ fetch: respond as unknown as typeof fetch, resolveAccessToken, timeoutMs: 20 })("channel", subject);

test("PLT-55 one GET with the channel's own token; only the same person's profile is a yes", async () => {
  let calls = 0;
  assert.equal(await checked(async (url, init) => {
    calls += 1;
    assert.equal(url, `https://api.line.me/v2/bot/profile/${subject}`);
    assert.equal(init.method, undefined); assert.equal(init.body, undefined); assert.equal(init.redirect, "manual");
    assert.deepEqual(init.headers, { Authorization: `Bearer ${token}` });
    return Response.json({ userId: subject, displayName: "Fixture" });
  }), true);
  assert.equal(calls, 1);
  for (const response of [Response.json({ userId: subject }, { status: 404 }), Response.json({ userId: subject }, { status: 201 }), Response.json({}), Response.json(null), new Response("no")])
    assert.equal(await checked(async () => response), false);
});

test("PLT-55 no token, a wrong address or a slow answer: no yes, no error, no log", async t => {
  const lines = (["log", "warn", "error"] as const).map(name => t.mock.method(console, name, () => {}));
  assert.equal(await checked(async () => assert.fail("not asked"), () => null), false);
  assert.equal(await createLineFriendCheck({ fetch: (async () => assert.fail("not asked")) as never, resolveAccessToken: () => token })("channel", "U1/../../message"), false);
  assert.equal(await checked((_, init) => new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)))), false);
  assert.deepEqual(lines.map(line => line.mock.callCount()), [0, 0, 0]);
});
