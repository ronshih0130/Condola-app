import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { inspect } from "node:util";
import { lineHash, returnPath, verifyLoginClaims, verifyLoginToken } from "./login-token";
const secret = "local-jwt-secret";
const now = 1800000000000;
const noFetch: typeof fetch = async () => { throw new Error("unexpected JWKS fetch"); };
const claims = { iss: "https://access.line.me", aud: "login-channel", sub: `U${"a".repeat(32)}`, iat: now / 1000 - 5, exp: now / 1000 + 300, nonce: "nonce" };
function token(payload: Record<string, unknown>, header = { alg: "HS256", typ: "JWT" }, key = secret) {
 const raw = [header, payload].map(v => Buffer.from(JSON.stringify(v)).toString("base64url")).join(".");
 return `${raw}.${createHmac("sha256", key).update(raw).digest("base64url")}`;
}
test("local HS256 accepts the verified subject and checks OAuth nonce", async () => {
 assert.equal(await verifyLoginToken(token(claims), secret, claims.aud, lineHash("nonce"), now, noFetch), claims.sub);
});
for (const [name, patch] of Object.entries({ audience: { aud: "other" }, issuer: { iss: "https://evil.test" }, expiry: { exp: now / 1000 - 31 },
 future: { iat: now / 1000 + 31 }, nonce: { nonce: "other" }, subject: { sub: "arbitrary" }, missingExpiry: { exp: null },
 backwards: { iat: now / 1000 + 20, exp: now / 1000 }, arrayAudience: { aud: ["login-channel"] }, nbf: { nbf: now / 1000 + 60 } })) {
 test(`local JWT rejects ${name}`, async () => assert.rejects(() => verifyLoginToken(token({ ...claims, ...patch }), secret, claims.aud, lineHash("nonce"), now, noFetch), /invalid_line_token/));
}
test("JWT rejects algorithm confusion, signature tampering and malformed input", async () => {
 for (const value of [token(claims, { alg: "none", typ: "JWT" }), token(claims, undefined, "wrong"), "bad", token(claims) + "="]) {
  await assert.rejects(() => verifyLoginToken(value, secret, claims.aud, undefined, now, noFetch), /invalid_line_token/);
 }
});
test("PLT-55 a token that carries name, picture and Email gives only the account; a refusal says none of it", async t => {
 const lines = (["log", "warn", "error"] as const).map(name => t.mock.method(console, name, () => {}));
 const personal = { name: "王小美", picture: "https://profile.example.invalid/p.jpg", email: "someone@example.invalid" };
 assert.deepEqual(await verifyLoginClaims(token({ ...claims, ...personal }), secret, claims.aud, lineHash("nonce"), now, noFetch),
  { sub: claims.sub, iat: claims.iat, authTime: undefined });
 for (const wrong of [token({ ...claims, ...personal, nonce: "other" }), token({ ...claims, ...personal, sub: "arbitrary" }), token({ ...claims, ...personal }, undefined, "wrong")]) {
  const error = await verifyLoginToken(wrong, secret, claims.aud, lineHash("nonce"), now, noFetch).then(() => assert.fail(), e => e as Error);
  assert.equal(error.message, "invalid_line_token");
  assert.doesNotMatch(inspect(error, { depth: null, showHidden: true }), /王小美|profile\.example|someone@/);
 }
 assert.deepEqual(lines.map(line => line.mock.callCount()), [0, 0, 0]);
});
test("return paths are exact portal allowlists", () => {
 assert.equal(returnPath("vendor"), "/vendor-account");
 assert.equal(returnPath("vendor", "/vendor-account"), "/vendor-account");
 assert.throws(() => returnPath("vendor", "/v"));
 assert.equal(returnPath("tenant"), "/t"); assert.equal(returnPath("owner"), "/o/statements");
 for (const path of ["https://evil.test", "//evil.test", "/t/../m", "/t?next=https://evil.test", "/v", "/t\\evil"]) assert.throws(() => returnPath("tenant", path));
});
