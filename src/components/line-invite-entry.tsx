"use client";
import { useState } from "react";
import { lineTenantCopy } from "@/i18n/line-tenant";
import type { Locale } from "@/i18n";

/** The invitation credential travels only in the same-origin POST body, never in a new URL.
 * The bootstrap fetch sets the browser/CSRF proof cookies; the WEB OAuth redirect to
 * /api/line/login/start reads them on the legacy path. The flagged tenant path
 * instead navigates to the single-use LIFF handoff URL returned by the server.
 * B-005 S1: the network steps are shared with the 3.0 「用 LINE 加入」 button. It throws on any
 * failure and touches no component state; each caller owns its own busy/failed state. */
export async function startLineInvite(
 { token, orgId, persona = "tenant" }: { token: string; orgId: string; persona?: "tenant" | "owner" },
): Promise<void> {
 const liff = persona === "owner" ? "/o/liff" : "/t/liff";
 const bootstrap = await fetch(`${liff}?org=${encodeURIComponent(orgId)}`, { credentials: "same-origin", cache: "no-store" });
 if (!bootstrap.ok) throw new Error("unavailable");
 const readCsrf = () => document.cookie.split(";").map(v => v.trim()).find(v => v.startsWith("condola_line_csrf="))?.split("=")[1];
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
 const response = await fetch("/api/line/flows", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ purpose: "invite", inviteToken: token, csrf, ...(persona === "tenant" ? { handoff: "true" } : {}) }) });
 const result = await response.json();
 if (response.ok && typeof result.handoffUrl === "string") {
  if (!/^https:\/\/liff\.line\.me\/\d{6,20}-[A-Za-z0-9_-]{1,64}\?handoff=[A-Za-z0-9_-]{43}$/.test(result.handoffUrl)) throw new Error("unavailable");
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
