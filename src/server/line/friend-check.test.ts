import assert from "node:assert/strict";
import test from "node:test";
import { linePermissions } from "../../lib/line-permissions";
import { createLineFriendship } from "./friend-check";
import { pageAnswerAge } from "./login-link";
import { lineAuthorizationUrl } from "./oauth-authorize";

const token = "fixture-token";
const asked = (respond: (url: string, init: RequestInit) => Promise<Response>, accessToken = token) =>
  createLineFriendship({ fetch: respond as unknown as typeof fetch, timeoutMs: 20 })(accessToken);

test("PLT-55 one GET with this sign-in's own token; LINE's yes and no are the only answers", async () => {
  let calls = 0;
  for (const friendFlag of [true, false]) assert.equal(await asked(async (url, init) => {
    calls += 1;
    assert.equal(url, "https://api.line.me/friendship/v1/status");
    assert.equal(init.method, undefined); assert.equal(init.body, undefined); assert.equal(init.redirect, "manual");
    assert.deepEqual(init.headers, { Authorization: `Bearer ${token}` });
    return Response.json({ friendFlag });
  }), friendFlag);
  assert.equal(calls, 2);
  for (const response of [Response.json({ friendFlag: true }, { status: 201 }), Response.json({ message: "no permission" }, { status: 403 }), Response.json({ friendFlag: "true" }),
    Response.json({}), Response.json(null), new Response("no")]) assert.equal(await asked(async () => response), null);
});

test("PLT-55 a wrong token, a slow answer or no network: no answer, no error, no log", async t => {
  const lines = (["log", "warn", "error"] as const).map(name => t.mock.method(console, name, () => {}));
  // AbortSignal.timeout alone doesn't keep Node running.
  const alive = setTimeout(() => {}, 5000);
  t.after(() => clearTimeout(alive));
  for (const wrong of ["", "two words", "line\nbreak", "x".repeat(4097)]) assert.equal(await asked(async () => assert.fail("not asked"), wrong), null);
  assert.equal(await asked((_, init) => new Promise((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason)))), null);
  assert.equal(await asked(async () => { throw new Error("private"); }), null);
  assert.deepEqual(lines.map(line => line.mock.callCount()), [0, 0, 0]);
});

test("PLT-55 `profile` is asked for only with the switch, and the Email address never", () => {
  for (const person of ["tenant", "vendor", "owner"] as const) {
    assert.equal(linePermissions(person, true), "openid profile");
    assert.equal(linePermissions(person, false), "openid");
  }
  const input = { channelId: "1", redirectUri: "https://app.condola.app/x", state: "s", nonce: "n", verifier: "v" };
  assert.equal(new URL(lineAuthorizationUrl(input)).searchParams.get("scope"), "openid", "signing a contract asks for no more than before");
  assert.equal(new URL(lineAuthorizationUrl({ ...input, permissions: linePermissions("tenant", true) })).searchParams.get("scope"), "openid profile");
});

test("PLT-55 a page's answer needs its age: whole milliseconds, ten seconds at most", () => {
  assert.deepEqual(["0", "1", "10000"].map(pageAnswerAge), [0, 1, 10_000]);
  for (const age of [undefined, null, 0, 5, "", "-1", "+1", "1.5", "1e3", " 1", "0x1", "NaN", "Infinity", "10001", "9".repeat(20)]) assert.equal(pageAnswerAge(age), null, String(age));
});
