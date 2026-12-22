import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { verifyLoginClaims } from "./line/login-token";

const channel = "1234567890", subject = "U" + "a".repeat(32);
function lineToken() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const now = Math.floor(Date.now() / 1000), encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const input = `${encode({ alg: "ES256", kid: "fixture" })}.${encode({ iss: "https://access.line.me", aud: channel, sub: subject, iat: now, exp: now + 600 })}`;
  const signature = sign("sha256", Buffer.from(input), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
  return { token: `${input}.${signature}`, keys: [{ ...publicKey.export({ format: "jwk" }), kid: "fixture", alg: "ES256", use: "sig" }] };
}
/** The Workers runtime implements only these two values and throws on any other. Node accepts "error" too. */
function workersFetch(respond: () => Response): typeof fetch {
  return async (_url, init) => {
    if (init?.redirect !== undefined && !["follow", "manual"].includes(init.redirect)) throw new TypeError("Invalid redirect value");
    return respond();
  };
}

test("PLT-59: a LINE sign-in token signed with LINE's public keys verifies under Workers fetch rules", async () => {
  const { token, keys } = lineToken();
  const claims = await verifyLoginClaims(token, "unused", channel, undefined, Date.now(), workersFetch(() => Response.json({ keys })));
  assert.equal(claims.sub, subject);
});

test("PLT-59: a redirected key request is still refused", async () => {
  const { token, keys } = lineToken();
  const redirected = workersFetch(() => new Response(JSON.stringify({ keys }), { status: 302, headers: { location: "https://example.invalid/certs" } }));
  await assert.rejects(verifyLoginClaims(token, "unused", channel, undefined, Date.now(), redirected), { code: "invalid_line_token" });
});

test("server code never passes fetch a redirect value that Workers refuse", () => {
  const files = readdirSync("src", { recursive: true, encoding: "utf8" })
    .filter(file => /\.(ts|tsx)$/.test(file) && !/\.test\.tsx?$/.test(file)).map(file => "src/" + file)
    .filter(file => !/^\s*["']use client["']/.test(readFileSync(file, "utf8")));
  assert.ok(files.includes("src/server/line/login-token.ts"));
  assert.deepEqual(files.filter(file => /\bredirect\s*:\s*["'`]error["'`]/.test(readFileSync(file, "utf8"))), []);
});
