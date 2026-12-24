"use client";
import { defaultCsrfCookieName } from "@/lib/cookie-names";
import { knownPermissionsHeader, linePermissions } from "@/lib/line-permissions";
import { useState } from "react";
import { lineTenantCopy } from "@/i18n/line-tenant";
import { SHOWN_TERMS_FIELD, type TermsChange } from "../lib/shown-terms";
export { phoneOutsideLine } from "../lib/line-phone";
import type { Locale } from "@/i18n";

/** Establish browser/CSRF proof only. Neither request carries an invite token or mints a handoff. */
export async function bootstrapLineInvite({ orgId, persona = "tenant" }: { orgId: string; persona?: "tenant" | "owner" }): Promise<string> {
 const liff = persona === "owner" ? "/o/liff" : "/t/liff";
 const bootstrap = await fetch(`${liff}?org=${encodeURIComponent(orgId)}`, { credentials: "same-origin", cache: "no-store" });
 if (!bootstrap.ok) throw new Error("unavailable");
 // The Worker supplies the staging name. Browser bundles have no CONDOLA_ENV binding.
 const csrfCookie = document.body?.dataset.lineCsrfCookie ?? defaultCsrfCookieName;
 const readCsrf = () => document.cookie.split(";").map(v => v.trim()).find(v => v.startsWith(`${csrfCookie}=`))?.split("=")[1];
 let csrf = readCsrf();
 // The neutral GET never replaces lost flow proof. A fresh invite has no flow yet, so
 // establish its proof explicitly; fetching the HTML cannot execute LIFF initialization.
 if (!csrf && bootstrap.url && new URL(bootstrap.url).pathname === "/liff") {
  const entry = await fetch("/api/line/entry", { method: "POST", credentials: "same-origin", cache: "no-store", headers: { "Content-Type": "application/json" },
   body: JSON.stringify({ query: new URLSearchParams({ portal: persona, org: orgId }).toString(), csrf: "" }) });
  if (!entry.ok) throw new Error("unavailable");
  csrf = readCsrf();
 }
 if (!csrf) throw new Error("unavailable");
 return csrf;
}

const handoffUrlPattern = /^https:\/\/liff\.line\.me\/\d{6,20}-[A-Za-z0-9_-]{1,64}\?handoff=[A-Za-z0-9_-]{43}$/;

function validHandoffUrl(value: unknown): value is string {
 return typeof value === "string" && value === value.trim() && handoffUrlPattern.test(value);
}

export async function mintLineInvite({ token, orgId }: { token: string; orgId: string }): Promise<string> {
 const csrf = await bootstrapLineInvite({ orgId });
 const response = await fetch("/api/line/flows", { method: "POST", credentials: "same-origin", cache: "no-store",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ purpose: "invite", inviteToken: token, csrf, handoff: "true" }) });
 const result = await response.json();
 if (response.status === 429 && result.error === "line_paused") throw new LinePausedError();
 if (!response.ok || !validHandoffUrl(result.handoffUrl)) throw new Error("unavailable");
 return result.handoffUrl;
}

type PhoneInvite = { url: string; expiresIn: number };
function validPhoneUrl(value: unknown): value is string {
 if (typeof value !== "string" || !value.startsWith("https://access.line.me/oauth2/v2.1/authorize?") || value.includes("#")) return false;
 const params = new URL(value).searchParams;
 const required: Record<string, string> = {
  response_type: "code", redirect_uri: location.origin + "/api/line/login/callback", code_challenge_method: "S256",
 };
 if (Object.entries(required).some(([key, expected]) => params.get(key) !== expected)) return false;
 // Only a tenant's or an owner's invitation has this page. The short list comes while the company's switch is off, or from an older server.
 if (![linePermissions("tenant", true), linePermissions("owner", true), linePermissions("tenant", false)].includes(params.get("scope") ?? "")) return false;
 if (!/^[\w-]+$/.test(params.get("client_id") ?? "") || !/^p75_[\w-]{43}$/.test(params.get("state") ?? "")
  || !["code_challenge", "nonce"].every(key => /^[\w-]{43}$/.test(params.get(key) ?? ""))) return false;
 return [...params].length === 8 + (params.get("disable_auto_login") === "true" ? 1 : 0) + (params.get("bot_prompt") === "normal" ? 1 : 0);
}

function postPhoneInvite(fields: Record<string, string>) {
 const name = document.body?.dataset.lineCsrfCookie ?? defaultCsrfCookieName;
 const csrf = document.cookie.split(";").map(v => v.trim()).find(v => v.startsWith(name + "="))?.split("=")[1] ?? "";
 return fetch("/api/line/flows", { method: "POST", credentials: "same-origin", cache: "no-store",
  // Suppress the entire Referer, but retain the Origin required by the same-origin CSRF check.
  referrer: "", referrerPolicy: "origin", redirect: "error",
  headers: { "Content-Type": "application/json", [knownPermissionsHeader]: "profile" },
  body: JSON.stringify({ purpose: "invite", csrf, ...fields }) });
}

/** A single same-origin POST, including on first visit. The click itself performs no fetch or redirect.
 * `again` is this page's own private address when it shows the one card (PLT-76-AC11). */
export async function preparePhoneInvite(token: string, retry: boolean, again?: string): Promise<PhoneInvite> {
 const response = await postPhoneInvite({ inviteToken: token, handoff: "authorize", ...(retry ? { retry: "true" } : {}), ...(again ? { again } : {}) });
 const result = await response.json();
 if (response.status === 429 && result.error === "line_paused") throw new LinePausedError();
 if (!response.ok || !validPhoneUrl(result.url) || result.url.includes(token)
  || new URL(result.url).searchParams.has("disable_auto_login") !== retry
  || !Number.isSafeInteger(result.expiresIn) || result.expiresIn <= 0) throw new Error("unavailable");
 return { url: result.url, expiresIn: result.expiresIn };
}

/** `shown`: the checksums of the current texts. */
export type OtherTerms = { change: TermsChange | "unknown"; shown: string };
/** PLT-76-AC11. Keep the two ticks with the attempt this link leads to. The server records consent only with the join.
 * An answer means that nothing was kept: the texts are other ones than `shown` names. */
export async function agreePhoneInvite(url: string, agreed: boolean, shown: string): Promise<OtherTerms | null> {
 const state = new URL(url).searchParams.get("state") ?? "";
 const response = await postPhoneInvite({ handoff: "agree", state, agreed: String(agreed), [SHOWN_TERMS_FIELD]: shown });
 if (response.ok) return null;
 const terms = response.status === 409 ? (await response.json().catch(() => null))?.terms : null;
 if (typeof terms?.shown !== "string" || !["terms", "privacy", "both", "unknown"].includes(terms.change)) throw new Error("unavailable");
 return terms;
}

/** Too many LINE attempts for this invitation within the hour. It opens again by itself. */
class LinePausedError extends Error {}
export type HandoffAnchorState = { href: string | null; failed: boolean; needsRefresh?: true; paused?: true };
const refreshAge = 12 * 60 * 1000;
const expiryAge = 15 * 60 * 1000;

/** One load mint, then single-flight foreground/visible-return refreshes. Survives React effect replay. */
export function createInviteHandoff(mint: () => Promise<string | PhoneInvite>, now = Date.now,
 monotonicNow = () => typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : now()) {
 type ClockStamp = { wall: number; monotonic: number };
 const stamp = (): ClockStamp => ({ wall: now(), monotonic: monotonicNow() });
 // Wall time accounts for sleep; monotonic time cannot be rolled back by a wall correction.
 const elapsed = (since: ClockStamp) => Math.max(0, now() - since.wall, monotonicNow() - since.monotonic);
 let state: HandoffAnchorState = { href: null, failed: false };
 let mintedAt: ClockStamp | undefined;
 let started = false, pending = false, phone = false, used = false;
 let lifetime = expiryAge;
 let publish: ((state: HandoffAnchorState) => void) | undefined;
 let reconcile: (() => void) | undefined;
 function update(next: HandoffAnchorState) { state = next; publish?.(state); }
 const expired = () => mintedAt !== undefined && elapsed(mintedAt) >= lifetime;
 function drop() { update({ href: null, failed: state.failed, needsRefresh: true }); }
 async function refresh() {
  if (pending) return;
  pending = true;
  const requestedAt = stamp();
  const wasRetryable = state.needsRefresh;
  // The server may void the previous code before this request's response arrives.
  update({ href: null, failed: false });
  try {
   const result = await mint();
   const href = typeof result === "string" ? result : result.url;
   const ttl = typeof result === "string" ? expiryAge : Math.min(expiryAge, result.expiresIn * 1000);
   if (!(typeof result === "string" ? validHandoffUrl(href) : validPhoneUrl(href)) || !(elapsed(requestedAt) < ttl)) throw new Error("unavailable");
   phone = typeof result !== "string";
   lifetime = ttl;
   used = false;
   mintedAt = requestedAt;
   update({ href, failed: false });
  } catch (error) {
   update({ href: null, failed: true, ...(error instanceof LinePausedError ? { paused: true } : wasRetryable ? { needsRefresh: true } : {}) });
  }
  finally { pending = false; reconcile?.(); }
 }
 return {
  // Check the controller, not just the rendered href: React may not have committed the
  // busy state yet. The caller cancels stale clicks; only a current, fresh link may navigate.
  activate(href: string | null): boolean {
   if (pending) return false;
   if (href && href === state.href) {
    // Keep the DOM href intact for this native navigation, but reject a second click immediately.
    if (!used && !expired()) { used = phone; return true; }
    drop();
   }
   if (state.needsRefresh) void refresh();
   return false;
  },
  connect(doc: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">, listener: (state: HandoffAnchorState) => void,
   page: Pick<Window, "addEventListener" | "removeEventListener"> | undefined = typeof window === "undefined" ? undefined : window) {
   publish = listener;
   let timer: ReturnType<typeof setTimeout> | undefined;
   const clearTimer = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined; };
   const visible = () => {
    clearTimer();
    if (reconcile !== visible || doc.visibilityState !== "visible" || pending || state.needsRefresh || state.paused || mintedAt === undefined) return;
    if (phone && state.href && (used || expired())) { drop(); void refresh(); return; }
    // A failed background refresh becomes retryable at the deadline.
    if (expired()) { drop(); return; }
    const remaining = (state.href ? Math.min(refreshAge, lifetime) : lifetime) - elapsed(mintedAt);
    if (state.href && remaining <= 0) void refresh();
    else timer = setTimeout(visible, Math.min(refreshAge, Math.max(0, remaining)));
   };
   reconcile = visible;
   // While paused only a person coming back asks again. A refused attempt does not count towards the limit.
   const returned = () => { if (state.paused && doc.visibilityState === "visible") void refresh(); else visible(); };
   doc.addEventListener("visibilitychange", returned);
   const restored = () => { if (phone) visible(); };
   page?.addEventListener?.("pageshow", restored);
   if (!started) { started = true; void refresh(); }
   else { visible(); listener(state); }
   return () => {
    clearTimer();
    doc.removeEventListener("visibilitychange", returned);
    page?.removeEventListener?.("pageshow", restored);
    if (reconcile === visible) { reconcile = undefined; publish = undefined; }
   };
  },
 };
}

/** Legacy JSON callers retain their original navigation contract. */
export async function startLineInvite(
 { token, orgId, persona = "tenant" }: { token: string; orgId: string; persona?: "tenant" | "owner" },
): Promise<void> {
 const csrf = await bootstrapLineInvite({ orgId, persona });
 const response = await fetch("/api/line/flows", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ purpose: "invite", inviteToken: token, csrf, handoff: "true" }) });
 const result = await response.json();
 if (response.ok && typeof result.handoffUrl === "string") {
  if (!handoffUrlPattern.test(result.handoffUrl)) throw new Error("unavailable");
  window.location.assign(result.handoffUrl);
  return;
 }
 if (!response.ok || !/^[\w-]{43}$/.test(result.flow)) throw new Error("unavailable");
 window.location.assign(`/api/line/login/start?flow=${encodeURIComponent(result.flow)}`);
}

/** The busy/failed transitions both buttons use: busy and no failure while starting; on any failure, failed and
 * no longer busy (retry allowed); on success the page navigates away and the button stays busy. */
export async function runLineInvite(
 start: () => Promise<void>, setBusy: (busy: boolean) => void, setFailed: (failed: boolean) => void,
): Promise<void> {
 setBusy(true); setFailed(false);
 try {
  await start();
 } catch { setFailed(true); setBusy(false); }
}

export function LineInviteEntry(
 { token, orgId, locale, persona = "tenant" }:
 { token: string; orgId: string; locale: Locale; persona?: "tenant" | "owner" },
) {
 const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
 const copy = lineTenantCopy(locale);
 async function begin() {
  await runLineInvite(() => startLineInvite({ token, orgId, persona }), setBusy, setFailed);
 }
 return <div><button className="btn block" type="button" disabled={busy} onClick={begin}>{copy.bind}</button>{failed ? <p role="status">{copy.unavailable}</p> : null}</div>;
}
