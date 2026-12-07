// PLT59_LOCAL_ONLY_FAKE_PROVIDER_V1 — intentionally absent from the application bundle.
import { createHmac, timingSafeEqual } from "node:crypto";
import { assertLocalHarness, localTestSecret, TEST_CHANNEL } from "./plt59-local-only.mjs";

assertLocalHarness();
const secret = localTestSecret();
const originalFetch = globalThis.fetch;
const endpoint = "https://api.line.me/oauth2/v2.1/token";
const evidenceHeader = { "x-condola-e2e": "PLT59_LOCAL_ONLY_FAKE_PROVIDER_V1" };
const bad = () => Response.json({ error: "invalid_grant" }, { status: 400, headers: evidenceHeader });

// Only the synthetic channel in the disposable dev process is eligible.
globalThis.fetch = async function (input, init) {
  const url = input instanceof Request ? input.url : String(input);
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  if (url !== endpoint || method !== "POST") return originalFetch(input, init);
  assertLocalHarness();
  try {
    const request = new Request(input, init);
    if (!request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")) return bad();
    const form = new URLSearchParams(await request.text());
    if (form.getAll("code").length !== 1 || form.getAll("client_id").length !== 1 ||
        form.getAll("client_secret").length !== 1 || form.get("grant_type") !== "authorization_code" ||
        form.get("client_id") !== TEST_CHANNEL) return bad();
    const supplied = Buffer.from(form.get("client_secret") ?? "");
    const expected = Buffer.from(secret);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return bad();
    const code = form.get("code") ?? "";
    if (!/^[A-Za-z0-9_-]{1,256}$/.test(code)) return bad();
    const decoded = Buffer.from(code, "base64url");
    if (decoded.toString("base64url") !== code) return bad();
    const claims = JSON.parse(decoded.toString("utf8"));
    if (!claims || typeof claims !== "object" || Array.isArray(claims) ||
        Object.keys(claims).sort().join(",") !== "nonce,sub" ||
        typeof claims.sub !== "string" || !/^U[0-9a-f]{32}$/.test(claims.sub) ||
        typeof claims.nonce !== "string" || !/^[\w-]{43}$/.test(claims.nonce) ||
        JSON.stringify({ sub: claims.sub, nonce: claims.nonce }) !== decoded.toString("utf8")) return bad();
    const now = Math.floor(Date.now() / 1000);
    const payload = [{ alg: "HS256", typ: "JWT" }, {
      iss: "https://access.line.me", aud: TEST_CHANNEL, sub: claims.sub, nonce: claims.nonce,
      iat: now - 1, exp: now + 300,
    }].map(part => Buffer.from(JSON.stringify(part)).toString("base64url")).join(".");
    return Response.json({ id_token: payload + "." + createHmac("sha256", secret).update(payload).digest("base64url") }, { headers: evidenceHeader });
  } catch { return bad(); }
};
