import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { lineHash, verifyFreshLoginToken, verifyLoginClaims, verifyLoginToken } from "./login-token";

const now = 1_800_000_000_000;
const secret = "synthetic-channel-secret";
const claims = { iss: "https://access.line.me", aud: "channel", sub: "U" + "a".repeat(32),
  exp: now / 1000 + 300, iat: now / 1000, auth_time: now / 1000, nonce: "nonce" };
const header = { alg: "ES256", kid: "fixture-key" };
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const pair = crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
async function key() {
  return { ...await crypto.subtle.exportKey("jwk", (await pair).publicKey), ...header, use: "sig" };
}
async function token(payload = claims, protectedHeader: Record<string, unknown> = header) {
  const input = encode(protectedHeader) + "." + encode(payload);
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, (await pair).privateKey, new TextEncoder().encode(input));
  return input + "." + Buffer.from(sig).toString("base64url");
}
function jwks(keys: unknown[], cacheControl = "max-age=3600") {
  return new Response(JSON.stringify({ keys }), { headers: { "Content-Type": "application/json", "Cache-Control": cacheControl } });
}
function verify(value: string, fetcher: typeof fetch) {
  return verifyLoginToken(value, secret, claims.aud, lineHash(claims.nonce), now, fetcher);
}
const invalid = { status: 401, code: "invalid_line_token" };

test("ES256 verifies claims and fresh identity; cache hit avoids refetch", async () => {
  const publicKey = await key();
  let calls = 0;
  const fetcher: typeof fetch = async (url, options) => {
    calls++;
    assert.equal(url, "https://api.line.me/oauth2/v2.1/certs");
    assert.ok(options?.signal);
    assert.equal(options?.redirect, "manual");
    assert.equal(options?.cache, undefined);
    return jwks([publicKey]);
  };
  const signed = await token();
  assert.equal(await verify(signed, fetcher), claims.sub);
  assert.deepEqual(await verifyLoginClaims(signed, secret, claims.aud, lineHash(claims.nonce), now, fetcher),
    { sub: claims.sub, iat: claims.iat, authTime: claims.auth_time });
  assert.deepEqual(await verifyFreshLoginToken(signed, secret, claims.aud, lineHash(claims.nonce), now, now, fetcher),
    { sub: claims.sub, iat: claims.iat, authTime: claims.auth_time });
  assert.equal(calls, 1);
});

test("ES256 rejects missing or unknown kid and incompatible JWKS metadata", async () => {
  const publicKey = await key();
  const signed = await token();
  for (const patch of [{ kid: "other" }, { kty: "RSA" }, { crv: "P-384" }, { alg: "RS256" }, { use: "enc" }]) {
    await assert.rejects(verify(signed, async () => jwks([{ ...publicKey, ...patch }])), invalid);
  }
  await assert.rejects(verify(await token(claims, { alg: "ES256" }), async () => { throw new Error("unexpected fetch"); }), invalid);
});

test("ES256 rejects bad signature lengths and altered signed header or claims", async () => {
  const publicKey = await key();
  const fetcher: typeof fetch = async () => jwks([publicKey]);
  const [h, p, s] = (await token()).split(".");
  for (const bad of [
    h + "." + p + "." + Buffer.alloc(63).toString("base64url"),
    h + "." + p + "." + Buffer.alloc(65).toString("base64url"),
    encode({ ...header, typ: "JWT" }) + "." + p + "." + s,
    h + "." + encode({ ...claims, sub: "U" + "b".repeat(32) }) + "." + s,
  ]) await assert.rejects(verify(bad, fetcher), invalid);
});

test("ES256 rejects duplicate signing key IDs", async () => {
  const publicKey = await key();
  await assert.rejects(verify(await token(), async () => jwks([publicKey, publicKey])), invalid);
});

test("ES256 requires canonical base64url signature encoding", async () => {
  const signed = await token();
  const publicKey = await key();
  const fetcher: typeof fetch = async () => jwks([publicKey]);
  const [h, p, s] = signed.split(".");
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const noncanonical = s.slice(0, -1) + alphabet[alphabet.indexOf(s.at(-1)!) + 1];
  assert.match(noncanonical, /^[A-Za-z0-9_-]+$/);
  assert.notEqual(noncanonical, s);
  assert.deepEqual(Buffer.from(noncanonical, "base64url"), Buffer.from(s, "base64url"));
  assert.equal(await verify(signed, fetcher), claims.sub);
  await assert.rejects(verify(`${h}.${p}.${noncanonical}`, fetcher), invalid);
});

test("ES256 retains all claim and protected-header rejection checks", async () => {
  const publicKey = await key();
  const fetcher: typeof fetch = async () => jwks([publicKey]);
  for (const patch of [
    { exp: now / 1000 - 31 }, { aud: "other" }, { iss: "other" }, { nonce: "other" },
    { iat: now / 1000 + 31 }, { nbf: now / 1000 + 31 }, { sub: "invalid" },
    { exp: null }, { exp: now / 1000 }, { aud: ["channel"] },
  ]) await assert.rejects(verify(await token({ ...claims, ...patch } as typeof claims), fetcher), invalid);
  for (const patch of [{ crit: ["future"] }, { b64: true }]) {
    await assert.rejects(verify(await token(claims, { ...header, ...patch }), fetcher), invalid);
  }
  const staleAuth = await token({ ...claims, auth_time: now / 1000 - 301 });
  await assert.rejects(verifyFreshLoginToken(staleAuth, secret, claims.aud, lineHash(claims.nonce), now - 400_000, now, fetcher), invalid);
});

test("unsupported algorithms and incorrect HS256 credentials never load JWKS", async () => {
  const publicKey = await key();
  let calls = 0;
  const fetcher: typeof fetch = async () => { calls++; return jwks([publicKey]); };
  for (const alg of ["none", "RS256", "es256"]) {
    await assert.rejects(verify(await token(claims, { ...header, alg }), fetcher), invalid);
  }
  const input = encode({ alg: "HS256", kid: header.kid }) + "." + encode(claims);
  const incorrectHmac = createHmac("sha256", JSON.stringify(publicKey)).update(input).digest("base64url");
  await assert.rejects(verify(input + "." + incorrectHmac, fetcher), invalid);
  const correctHmac = createHmac("sha256", secret).update(input).digest("base64url");
  assert.equal(await verify(input + "." + correctHmac, fetcher), claims.sub);
  const lowerCaseInput = encode({ alg: "hs256", kid: header.kid }) + "." + encode(claims);
  const lowerCaseHmac = createHmac("sha256", secret).update(lowerCaseInput).digest("base64url");
  await assert.rejects(verify(lowerCaseInput + "." + lowerCaseHmac, fetcher), invalid);
  assert.equal(calls, 0);
});

test("ES256 accepts its own channel but rejects another channel with the same signing key", async () => {
  const publicKey = await key();
  const fetcher: typeof fetch = async () => jwks([publicKey]);
  const signed = await token();
  assert.equal(await verify(signed, fetcher), claims.sub);
  await assert.rejects(verifyLoginToken(signed, secret, "another-channel", lineHash(claims.nonce), now, fetcher), invalid);
});

test("JWKS HTTP and JSON failures fail closed", async () => {
  const signed = await token();
  for (const response of [new Response("error", { status: 500 }), new Response("not JSON"),
    new Response("{}"), new Response(JSON.stringify({ keys: null }))]) {
    await assert.rejects(verify(signed, async () => response), invalid);
  }
});

test("JWKS fetch and parse errors log exactly one generic server error per failure", async t => {
  const log = t.mock.method(console, "error", () => {});
  const signed = await token();
  for (const fetcher of [
    async () => { throw new Error("fixture fetch error"); },
    async () => new Response("not JSON"),
    async () => new Response("{}"),
    async () => new Response("", { status: 500 }),
  ]) {
    log.mock.resetCalls();
    await assert.rejects(verify(signed, fetcher), invalid);
    assert.deepEqual(log.mock.calls.map(call => call.arguments), [["line_jwks_fetch_failed"]]);
  }
});

test("JWKS timeout aborts and rejects even if injected fetch never settles", async () => {
  const signed = await token();
  let signal: AbortSignal | null | undefined;
  const start = performance.now();
  await assert.rejects(verify(signed, async (_url, opts) => {
    signal = opts?.signal;
    return new Promise<Response>(() => {});
  }), invalid);
  assert.equal(signal?.aborted, true);
  assert.ok(performance.now() - start < 3500);
});

test("concurrent ES256 verifications own separate fetches and abort signals", async () => {
  const publicKey = await key();
  const signed = await token();
  const signals: AbortSignal[] = [];
  const fetcher: typeof fetch = async (_url, opts) => {
    const signal = opts?.signal;
    assert.ok(signal);
    signals.push(signal);
    if (signals.length === 1) {
      return new Promise<Response>((_, reject) => {
        signal.addEventListener("abort", () => reject(new Error("fixture request aborted")), { once: true });
      });
    }
    return jwks([publicKey]);
  };
  const first = assert.rejects(verify(signed, fetcher), invalid);
  const second = verify(signed, fetcher);
  const [, result] = await Promise.all([first, second]);
  assert.equal(result, claims.sub);
  assert.equal(signals.length, 2);
  assert.notEqual(signals[0], signals[1]);
  assert.equal(signals[0].aborted, true);
  assert.equal(signals[1].aborted, false);
  assert.equal(await verify(signed, fetcher), claims.sub);
  assert.equal(signals.length, 2);
});

test("unknown-kid refresh is rate-limited even across repeated misses", async t => {
  let clock = now;
  t.mock.method(Date, "now", () => clock);
  const publicKey = await key();
  let calls = 0;
  const fetcher: typeof fetch = async () => { calls++; return jwks([publicKey]); };
  assert.equal(await verify(await token(), fetcher), claims.sub);
  const unknown = await token(claims, { ...header, kid: "rotated" });
  await assert.rejects(verify(unknown, fetcher), invalid);
  assert.equal(calls, 2);
  await assert.rejects(verify(unknown, fetcher), invalid);
  assert.equal(calls, 2);
  const distinctUnknown = await token(claims, { ...header, kid: "rotated-2" });
  clock += 59_999;
  await assert.rejects(verify(distinctUnknown, fetcher), invalid);
  assert.equal(calls, 2);
  clock++;
  await assert.rejects(verify(unknown, fetcher), invalid);
  assert.equal(calls, 3);
});

test("cold cache retries immediately after a failed fetch", async () => {
  const publicKey = await key();
  const signed = await token();
  let calls = 0;
  const fetcher: typeof fetch = async () => ++calls === 1 ? new Response("", { status: 500 }) : jwks([publicKey]);
  await assert.rejects(verify(signed, fetcher), invalid);
  assert.equal(await verify(signed, fetcher), claims.sub);
  assert.equal(calls, 2);
});

test("expired cache refreshes on demand despite a recent failed unknown-kid refresh", async t => {
  let clock = now;
  t.mock.method(Date, "now", () => clock);
  const publicKey = await key();
  const signed = await token();
  let calls = 0;
  const fetcher: typeof fetch = async () => {
    calls++;
    return calls === 2 || calls === 3 ? new Response("", { status: 500 }) : jwks([publicKey], "max-age=60");
  };
  assert.equal(await verify(signed, fetcher), claims.sub);
  clock += 59_000;
  await assert.rejects(verify(await token(claims, { ...header, kid: "unknown-1" }), fetcher), invalid);
  await assert.rejects(verify(await token(claims, { ...header, kid: "unknown-2" }), fetcher), invalid);
  assert.equal(calls, 2);
  assert.equal(await verify(signed, fetcher), claims.sub);
  clock += 1_000;
  await assert.rejects(verify(signed, fetcher), invalid);
  assert.equal(calls, 3);
  assert.equal(await verify(signed, fetcher), claims.sub);
  assert.equal(calls, 4);
});

test("optional JWKS alg/use metadata may be absent; rotated kid can refresh the cache", async () => {
  const publicKey = { ...await key(), alg: undefined, use: undefined };
  let calls = 0;
  const fetcher: typeof fetch = async () => {
    calls++;
    return jwks([calls === 1 ? publicKey : { ...publicKey, kid: "rotated" }]);
  };
  assert.equal(await verify(await token(), fetcher), claims.sub);
  assert.equal(await verify(await token(claims, { ...header, kid: "rotated" }), fetcher), claims.sub);
  assert.equal(calls, 2);
});

test("JWKS TTL honors max-age, default and bounds; expired cache fails closed", async t => {
  let clock = now;
  t.mock.method(Date, "now", () => clock);
  const signed = await token();
  const publicKey = await key();
  for (const [cacheControl, ttl] of [
    ["public, max-age=120", 120], ["max-age=1", 60], ["max-age=999999", 86400], ["public", 3600],
  ] as const) {
    clock = now;
    let calls = 0;
    const fetcher: typeof fetch = async () => ++calls === 1 ? jwks([publicKey], cacheControl) : new Response("", { status: 500 });
    assert.equal(await verify(signed, fetcher), claims.sub);
    clock += ttl * 1000 - 1;
    assert.equal(await verify(signed, fetcher), claims.sub);
    assert.equal(calls, 1);
    clock++;
    await assert.rejects(verify(signed, fetcher), invalid);
    await assert.rejects(verify(signed, fetcher), invalid);
    // Spec-Change: 20-build/specs/B-033-design.md — expired refreshes never observe the unknown-kid cooldown.
    assert.equal(calls, 3);
  }
});
