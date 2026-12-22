"use client";
import { defaultCsrfCookieName } from "@/lib/cookie-names";
import { useState } from "react";
import { lineTenantCopy } from "@/i18n/line-tenant";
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
 if (!response.ok || !validHandoffUrl(result.handoffUrl)) throw new Error("unavailable");
 return result.handoffUrl;
}

export type HandoffAnchorState = { href: string | null; failed: boolean; needsRefresh?: true };
const refreshAge = 12 * 60 * 1000;
const expiryAge = 15 * 60 * 1000;

/** One load mint, then single-flight foreground/visible-return refreshes. Survives React effect replay. */
export function createInviteHandoff(mint: () => Promise<string>, now = Date.now,
 monotonicNow = () => typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : now()) {
 type ClockStamp = { wall: number; monotonic: number };
 const stamp = (): ClockStamp => ({ wall: now(), monotonic: monotonicNow() });
 // Wall time accounts for sleep; monotonic time cannot be rolled back by a wall correction.
 const elapsed = (since: ClockStamp) => Math.max(0, now() - since.wall, monotonicNow() - since.monotonic);
 let state: HandoffAnchorState = { href: null, failed: false };
 let mintedAt: ClockStamp | undefined;
 let started = false, pending = false;
 let publish: ((state: HandoffAnchorState) => void) | undefined;
 let reconcile: (() => void) | undefined;
 function update(next: HandoffAnchorState) { state = next; publish?.(state); }
 const expired = () => mintedAt !== undefined && elapsed(mintedAt) >= expiryAge;
 function drop() { update({ href: null, failed: state.failed, needsRefresh: true }); }
 async function refresh() {
  if (pending) return;
  pending = true;
  const requestedAt = stamp();
  const wasRetryable = state.needsRefresh;
  // The server may void the previous code before this request's response arrives.
  update({ href: null, failed: false });
  try {
   const href = await mint();
   if (!validHandoffUrl(href) || elapsed(requestedAt) >= expiryAge) throw new Error("unavailable");
   mintedAt = requestedAt;
   update({ href, failed: false });
  } catch { update({ href: null, failed: true, ...(wasRetryable ? { needsRefresh: true } : {}) }); }
  finally { pending = false; reconcile?.(); }
 }
 return {
  // Check the controller, not just the rendered href: React may not have committed the
  // busy state yet. The caller cancels stale clicks; only a current, fresh link may navigate.
  activate(href: string | null): boolean {
   if (pending) return false;
   if (href && href === state.href) {
    if (!expired()) return true;
    drop();
   }
   if (state.needsRefresh) void refresh();
   return false;
  },
  connect(doc: Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">, listener: (state: HandoffAnchorState) => void) {
   publish = listener;
   let timer: ReturnType<typeof setTimeout> | undefined;
   const clearTimer = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined; };
   const visible = () => {
    clearTimer();
    if (reconcile !== visible || doc.visibilityState !== "visible" || pending || state.needsRefresh || mintedAt === undefined) return;
    // Once the old code expires, only an explicit tap starts another mint. A failed
    // background refresh retains the fallback, and becomes retryable at that deadline.
    if (expired()) { drop(); return; }
    const remaining = (state.href ? refreshAge : expiryAge) - elapsed(mintedAt);
    if (state.href && remaining <= 0) void refresh();
    else timer = setTimeout(visible, Math.min(refreshAge, Math.max(0, remaining)));
   };
   reconcile = visible;
   doc.addEventListener("visibilitychange", visible);
   if (!started) { started = true; void refresh(); }
   else { visible(); listener(state); }
   return () => {
    clearTimer();
    doc.removeEventListener("visibilitychange", visible);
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
  body: JSON.stringify({ purpose: "invite", inviteToken: token, csrf, ...(persona === "tenant" ? { handoff: "true" } : {}) }) });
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
