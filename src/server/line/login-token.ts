import { handoffReturnPath } from "./handoff-return";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const lineHash = (value: string) => createHash("sha256").update(value).digest("hex");
export class LineError extends Error {
  constructor(public status: number, public code: string) { super(code); }
}
export function rejectLine(status: number, code: string): never { throw new LineError(status, code); }
export function equalHash(value: string, expected: string | null) {
  const actual = Buffer.from(lineHash(value), "hex");
  return typeof expected === "string" && /^[a-f0-9]{64}$/.test(expected)
    && timingSafeEqual(actual, Buffer.from(expected, "hex"));
}
type LineJwk = JsonWebKey & { kid?: string };
type JwksCache = { keys: LineJwk[]; expires: number };
type JwksState = { cache?: JwksCache; pending?: Promise<JwksCache>; lastUnknownRefresh?: number; lastFetchAttempt?: number };
// The production fetch shares a module cache; isolated injected fetches share only their own cache.
const jwksStates = new WeakMap<typeof fetch, JwksState>();
const jwksUrl = "https://api.line.me/oauth2/v2.1/certs";

async function fetchJwks(fetcher: typeof fetch): Promise<JwksCache> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        const response = await fetcher(jwksUrl, { signal: controller.signal, redirect: "error", cache: "no-store" });
        if (response.status !== 200) throw new Error();
        const body: unknown = await response.json();
        if (!body || typeof body !== "object" || !("keys" in body) || !Array.isArray(body.keys)) throw new Error();
        const keys = body.keys.filter((key): key is LineJwk => !!key && typeof key === "object" && !Array.isArray(key));
        const maxAge = response.headers.get("cache-control")?.match(/(?:^|,)\s*max-age\s*=\s*"?([0-9]+)"?\s*(?:,|$)/i);
        const ttl = Math.min(86400, Math.max(60, maxAge ? Number(maxAge[1]) : 3600));
        return { keys, expires: Date.now() + ttl * 1000 };
      })(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error()); }, 3000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function refreshJwks(state: JwksState, fetcher: typeof fetch) {
  // Coalesce concurrent refreshes; a failed refresh never extends the previous cache.
  if (!state.pending) {
    state.lastFetchAttempt = Date.now();
    state.pending = fetchJwks(fetcher).then(cache => {
      state.cache = cache;
      return cache;
    }).finally(() => { state.pending = undefined; });
  }
  return state.pending;
}

async function lineSigningKey(kid: string, fetcher: typeof fetch) {
  let state = jwksStates.get(fetcher);
  if (!state) { state = {}; jwksStates.set(fetcher, state); }
  const findKey = (cache: JwksCache) => {
    const matches = cache.keys.filter(key => key.kid === kid);
    if (matches.length !== 1) return undefined;
    const key = matches[0];
    return key.kty === "EC" && key.crv === "P-256" && key.d === undefined
      && (key.alg === undefined || key.alg === "ES256") && (key.use === undefined || key.use === "sig") ? key : undefined;
  };
  // Fail closed on expiry: no stale-key fallback even when LINE is unavailable.
  if (!state.cache || state.cache.expires <= Date.now()) {
    // Also throttle retries after a failed cold/expired-cache refresh.
    if (!state.pending && state.lastFetchAttempt !== undefined && Date.now() - state.lastFetchAttempt < 60_000) return undefined;
    const cache = await refreshJwks(state, fetcher);
    const key = findKey(cache);
    if (!key) state.lastUnknownRefresh = Date.now();
    return key;
  }
  const key = findKey(state.cache);
  if (key) return key;
  if (state.pending) return findKey(await state.pending);
  const now = Date.now();
  if (state.lastUnknownRefresh !== undefined && now - state.lastUnknownRefresh < 60_000) return undefined;
  state.lastUnknownRefresh = now;
  return findKey(await refreshJwks(state, fetcher));
}

/** HS256 uses only the channel secret; ES256 uses only LINE's pinned JWKS endpoint. */
export async function verifyLoginClaims(token: string, secret: string, channelId: string, nonceHash?: string, now = Date.now(), fetcher: typeof fetch = fetch) {
  try {
    if (typeof token !== "string" || token.length > 8192) throw new Error();
    const parts = token.split(".");
    if (parts.length !== 3 || parts.some(p => !/^[A-Za-z0-9_-]+$/.test(p))) throw new Error();
    const [head, payload, signature] = parts;
    const header = JSON.parse(Buffer.from(head, "base64url").toString("utf8"));
    if (!header || header.crit !== undefined || header.b64 !== undefined) throw new Error();
    const supplied = Buffer.from(signature, "base64url");
    if (supplied.toString("base64url") !== signature) throw new Error();
    if (header.alg === "HS256") {
      const expected = createHmac("sha256", secret).update(`${head}.${payload}`).digest();
      if (supplied.length !== expected.length || !timingSafeEqual(expected, supplied)) throw new Error();
    } else if (header.alg === "ES256") {
      if (typeof header.kid !== "string" || !header.kid || supplied.length !== 64) throw new Error();
      const jwk = await lineSigningKey(header.kid, fetcher);
      if (!jwk) throw new Error();
      const key = await crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
      if (!await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, Uint8Array.from(supplied),
        new TextEncoder().encode(`${head}.${payload}`))) throw new Error();
    } else throw new Error();
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    const seconds = Math.floor(now / 1000), skew = 30;
    if (!claims || claims.iss !== "https://access.line.me" || claims.aud !== channelId
      || !Number.isSafeInteger(claims.exp) || !Number.isSafeInteger(claims.iat)
      || claims.exp <= seconds - skew || claims.iat > seconds + skew || claims.iat >= claims.exp
      || (claims.nbf !== undefined && (!Number.isSafeInteger(claims.nbf) || claims.nbf > seconds + skew))
      || typeof claims.sub !== "string" || !/^U[0-9a-f]{32}$/.test(claims.sub)
      || (nonceHash !== undefined && (typeof claims.nonce !== "string" || !equalHash(claims.nonce, nonceHash)))) throw new Error();
    return { sub: claims.sub as string, iat: claims.iat as number, authTime: claims.auth_time as unknown };
  } catch { return rejectLine(401, "invalid_line_token"); }
}
/** Preserve the B-033 subject-only result (now asynchronous). */
export async function verifyLoginToken(token: string, secret: string, channelId: string, nonceHash?: string, now = Date.now(), fetcher: typeof fetch = fetch) {
  return (await verifyLoginClaims(token, secret, channelId, nonceHash, now, fetcher)).sub;
}
export async function verifyFreshLoginToken(token: string, secret: string, channelId: string, nonceHash: string, startedAt: number, now = Date.now(), fetcher: typeof fetch = fetch) {
  const claims = await verifyLoginClaims(token, secret, channelId, nonceHash, now, fetcher);
  const auth = claims.authTime;
  if (typeof auth !== "number" || !Number.isSafeInteger(auth) || !Number.isFinite(startedAt)
    || auth * 1000 < startedAt - 30_000 || auth * 1000 > now + 30_000
    || now - auth * 1000 > 300_000 || auth > claims.iat + 30) rejectLine(401, "invalid_line_token");
  return { sub: claims.sub, iat: claims.iat, authTime: auth };
}
export type LinePersona = "tenant" | "vendor" | "owner";
export const portalPath = (persona: LinePersona) => persona === "tenant" ? "/t" : persona === "vendor" ? "/vendor-account" : "/o/statements";
export const liffPath = (persona: LinePersona) => `/${persona === "tenant" ? "t" : persona === "vendor" ? "v" : "o"}/liff`;
export function returnPath(persona: LinePersona, value?: string) {
  const allowed = [portalPath(persona), liffPath(persona)];
  if (value !== undefined && !allowed.includes(value) && !handoffReturnPath(persona, value)) rejectLine(400, "invalid_request");
  return value ?? portalPath(persona);
}
