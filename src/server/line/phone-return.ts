import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { cookieName, LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE, LINE_FLOW_COOKIE, LINE_JOIN_RECOVERY_COOKIE, LINE_PKCE_COOKIE } from "@/lib/cookie-names";
import { lineHash, rejectLine } from "./login-token";

export const phoneState = /^p75_[\w-]{43}$/;
export const phoneAlias = /^line-([a-f0-9]{24})$/;
export const phoneSlot = (state: string) => lineHash(state).slice(0, 24);
export const phoneReturnFallback = "/accept/line-return";
export const phoneLoginFailure = "/login?error=line-incomplete";
export const phoneReturnSeconds = 1800;
export const phoneReturnPrefix = () => cookieName(LINE_JOIN_RECOVERY_COOKIE) + "_";
export const phoneCsrfPrefix = () => cookieName(LINE_CSRF_COOKIE) + "_";

export function phoneCookieNames(slot: string) {
 if (!/^[a-f0-9]{24}$/.test(slot)) rejectLine(400, "invalid_request");
 return {
  flow: cookieName(LINE_FLOW_COOKIE) + "_" + slot, pkce: cookieName(LINE_PKCE_COOKIE) + "_" + slot,
  browser: cookieName(LINE_BROWSER_COOKIE) + "_" + slot, csrf: phoneCsrfPrefix() + slot,
  recovery: phoneReturnPrefix() + slot,
 };
}

// A recovery cookie authorizes only reopening the original invitation. No verifier,
// proof or login authority. Separate purpose and request binding from the PLT-59 HMAC.
type Purpose = "cookie" | "attempt";
function returnKey(slot: string, purpose: Purpose) {
 const secret = process.env.ESIGN_EMAIL_SECRET ?? "";
 if (Buffer.byteLength(secret) < 32) rejectLine(503, "line_unavailable");
 const prefix = purpose === "cookie" ? "plt75-invite-return-v1:" : "plt75-invite-attempt-v1:";
 return createHmac("sha256", secret).update(prefix + phoneCookieNames(slot).recovery).digest();
}
function seal(slot: string, purpose: Purpose, token: string, created: number, again = false) {
 const iv = randomBytes(12);
 const cipher = createCipheriv("aes-256-gcm", returnKey(slot, purpose), iv);
 const ttl = purpose === "attempt" ? 900 : phoneReturnSeconds;
 const payload = [token, Date.now() + ttl * 1000, created];
 const data = cipher.update(JSON.stringify(again ? [...payload, true] : payload), "utf8");
 return Buffer.concat([iv, data, cipher.final(), cipher.getAuthTag()]).toString("base64url");
}
function open(slot: string, purpose: Purpose, value?: string): { token: string; created: number; again: boolean } | null {
 if (!value || !/^[\w-]{80,160}$/.test(value)) return null;
 try {
  const bytes = Buffer.from(value, "base64url");
  const cipher = createDecipheriv("aes-256-gcm", returnKey(slot, purpose), bytes.subarray(0, 12));
  cipher.setAuthTag(bytes.subarray(-16));
  const [token, until, created = until - phoneReturnSeconds * 1000, again] = JSON.parse(Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString());
  return typeof token === "string" && /^[\w-]{43}$/.test(token) && Number.isSafeInteger(until) && until > Date.now()
  && Number.isSafeInteger(created) ? { token, created, again: again === true } : null;
 } catch { return null; }
}

// The marker distinguishes a double load from an ordinary tab that lost its flow cookie.
export function sealPhoneReturn(slot: string, token: string, created = Date.now(), again = false) {
 return seal(slot, "cookie", token, created, again);
}
export function openPhoneReturn(slot: string, value?: string) {
 return open(slot, "cookie", value);
}
export function sealPhoneAttempt(slot: string, token: string) {
 return seal(slot, "attempt", token, Date.now());
}
export function openPhoneAttempt(slot: string, value: string) {
 return open(slot, "attempt", value)?.token ?? null;
}
