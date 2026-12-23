import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { cookieName, LINE_BROWSER_COOKIE, LINE_CSRF_COOKIE, LINE_FLOW_COOKIE, LINE_JOIN_RECOVERY_COOKIE, LINE_PKCE_COOKIE, LINE_SUBJECT_COOKIE, LINE_TICKS_COOKIE } from "@/lib/cookie-names";
import { PRIVACY_VERSION, TERMS_VERSION } from "../legal-versions";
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
  recovery: phoneReturnPrefix() + slot, ticks: cookieName(LINE_TICKS_COOKIE) + "_" + slot,
  subject: cookieName(LINE_SUBJECT_COOKIE) + "_" + slot,
 };
}

// A recovery cookie authorizes only reopening the original invitation. No verifier,
// proof or login authority. Separate purpose and request binding from the PLT-59 HMAC.
type Purpose = "cookie" | "attempt" | "ticks";
const purposes = { cookie: "plt75-invite-return-v1:", attempt: "plt75-invite-attempt-v1:", ticks: "plt76-invite-ticks-v1:" };
/** PLT-76-AC11. 0: the attempt's own window. 1: LINE returned here instead, and the invitation continues in this window.
 * 2: an attempt started from that window's one card. */
export type PhoneTrip = 0 | 1 | 2;
function returnKey(slot: string, purpose: Purpose) {
 const secret = process.env.ESIGN_EMAIL_SECRET ?? "";
 if (Buffer.byteLength(secret) < 32) rejectLine(503, "line_unavailable");
 return createHmac("sha256", secret).update(purposes[purpose] + phoneCookieNames(slot).recovery).digest();
}
function encrypt(slot: string, purpose: Purpose, payload: unknown[]) {
 const iv = randomBytes(12);
 const cipher = createCipheriv("aes-256-gcm", returnKey(slot, purpose), iv);
 const data = cipher.update(JSON.stringify(payload), "utf8");
 return Buffer.concat([iv, data, cipher.final(), cipher.getAuthTag()]).toString("base64url");
}
function decrypt(slot: string, purpose: Purpose, value: string) {
 const bytes = Buffer.from(value, "base64url");
 const cipher = createDecipheriv("aes-256-gcm", returnKey(slot, purpose), bytes.subarray(0, 12));
 cipher.setAuthTag(bytes.subarray(-16));
 return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString());
}
function seal(slot: string, purpose: "cookie" | "attempt", token: string, created: number, trip: PhoneTrip = 0) {
 const payload = [token, Date.now() + (purpose === "attempt" ? 900 : phoneReturnSeconds) * 1000, created];
 return encrypt(slot, purpose, trip ? [...payload, trip] : payload);
}
function open(slot: string, purpose: "cookie" | "attempt", value?: string): { token: string; created: number; trip: PhoneTrip } | null {
 if (!value || !/^[\w-]{80,160}$/.test(value)) return null;
 try {
  const [token, until, created = until - phoneReturnSeconds * 1000, trip] = decrypt(slot, purpose, value);
  return typeof token === "string" && /^[\w-]{43}$/.test(token) && Number.isSafeInteger(until) && until > Date.now()
  && Number.isSafeInteger(created) // Cookies sealed before PLT-76 say true for 1.
   ? { token, created, trip: trip === 2 ? 2 : trip ? 1 : 0 } : null;
 } catch { return null; }
}

// The marker distinguishes a double load from an ordinary tab that lost its flow cookie.
export function sealPhoneReturn(slot: string, token: string, created = Date.now(), trip: PhoneTrip = 0) {
 return seal(slot, "cookie", token, created, trip);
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

/** PLT-76-AC11. The two boxes, ticked in this window for this attempt, with the documents that were shown. It is no
 * consent record: that is written with the join, once LINE has confirmed who joins. */
export type PhoneTicks = { invite: string; at: number };
export const phoneTicksSeconds = 900;
export function sealPhoneTicks(slot: string, token: string) {
 return encrypt(slot, "ticks", [lineHash(token), TERMS_VERSION, PRIVACY_VERSION, Date.now()]);
}
export function openPhoneTicks(slot: string, value?: string): PhoneTicks | null {
 if (!value || !/^[\w-]{80,300}$/.test(value)) return null;
 try {
  const [invite, terms, privacy, at] = decrypt(slot, "ticks", value);
  return typeof invite === "string" && terms === TERMS_VERSION && privacy === PRIVACY_VERSION && Number.isSafeInteger(at)
   && at <= Date.now() && at > Date.now() - phoneTicksSeconds * 1000 ? { invite, at } : null;
 } catch { return null; }
}
