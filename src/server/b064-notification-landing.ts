import { cookieName, NOTICE_COOKIE, LEASE_COOKIE, ORG_COOKIE } from "@/lib/cookie-names";
import { appCookieOptions, orgCookieOptions } from "./public-origin";
import { moneyHref } from "./money-page";
import { contextParams } from "../lib/notification-context";
import type { CenterOpened } from "./notification-center";
import type { Session } from "./types";

/**
 * B-064 (r5 design note §5.2): where an opened row goes. Every redirect, own page or parent, carries the same
 * context (`via=n`, `nk`, `nt`, `nz`) plus the scope (tenant `lease`, owner `property`, staff `bill`+`month`) and
 * the item. The open route reads nothing beyond the gateway (and, for staff money, one keyset positioning query and an edited report's bill month);
 * the landing page re-validates scope and item on its own GET (PLT-43-AC2, AC8).
 */
export type Landing = { location: string; leaseCookie?: string; /** No lease chosen. */ noLease?: boolean; orgCookie?: string; noticeCookie?: boolean };
export type LandingDeps = { billCursor: (month: string, leaseId: string) => Promise<{ found: boolean; cursor?: string }>;
  /** The lease and bill month of an edited report as it stands now (moneyReportBill); null keeps the gateway's month. */
  reportBill?: (reportId: string) => Promise<{ lease: string; month: string } | null> };

const list = (portal: "t" | "o" | "m", query: string) => `/${portal}/notifications?${query}`;
function withContext(path: string, opened: CenterOpened, extra: Record<string, string | null | undefined>) {
  const params = contextParams(opened.item.kind, opened.item.occurred_at, opened.item.org_timezone);
  for (const [key, value] of Object.entries(extra)) if (value) params.set(key, value);
  return `${path}${path.includes("?") ? "&" : "?"}${params.toString()}`;
}

export async function sessionLanding(session: Session, opened: CenterOpened | null, deps: LandingDeps): Promise<Landing> {
  const portal = session.kind === "tenant" ? "t" : session.kind === "owner" ? "o" : "m";
  const dest = opened?.destination;
  if (!opened || !dest) return { location: list(portal, "denied=1"), noticeCookie: portal === "m" };
  if (session.kind === "tenant") {
    if (dest.kind === "report") return { location: list("t", "denied=1") };
    if (!dest.lease) return { location: list("t", "denied=1") };
    // TEN-50-AC6: another lease than the selected one → switch it (the picker's cookie) and say so on the landing.
    const lease = { leaseCookie: dest.lease };
    const switched = session.leaseId && session.leaseId !== dest.lease ? "1" : null;
    // B001-S3-bell: the tenant's lease page, which carries that lease's signing section.
    if (dest.kind === "esign" || dest.kind === "lease") return { ...lease, location: withContext("/t/lease", opened, { lease: dest.lease, switched }) };
    if (dest.kind === "handover_in" || dest.kind === "handover_out") return { ...lease, location: withContext(`/t/handover/${encodeURIComponent(dest.lease)}`, opened,
      { phase: dest.kind === "handover_in" ? "move_in" : "move_out", version: dest.ref, switched }) };
    if (dest.kind === "repair") return { ...lease, location: withContext("/t/repair", opened, { id: dest.ref, lease: dest.lease, switched }) };
    if (dest.kind === "payment") return { ...lease, location: withContext("/t/pay", opened, { lease: dest.lease, payment: dest.ref, month: dest.month, switched }) };
    return { ...lease, location: withContext("/t/pay", opened, { lease: dest.lease, invoice: dest.ref, month: dest.month, switched }) };
  }
  if (session.kind === "owner") {
    if (dest.kind === "payee") return { location: "/o/payee" };
    // PLT-55: the owner's page for a payment that waits; a finished report has nothing to confirm there.
    if (dest.kind === "payment") return { location: `/o?payment=${encodeURIComponent(dest.ref)}` };
    if (dest.kind === "home") return { location: "/o" };
    // MGT-201-AC6: the owner's page for the unit whose lease was corrected.
    if (dest.kind === "lease") return dest.unit ? { location: withContext(`/o/units/${encodeURIComponent(dest.unit)}`, opened, { room: dest.room }) } : { location: list("o", "denied=1") };
    if (dest.kind === "report") return dest.month && /^\d{4}-(?:0[1-9]|1[0-2])$/.test(dest.month)
      ? { location: withContext(`/o/statements?month=${dest.month}`, opened, {}) }
      : { location: list("o", "denied=1") };
    // B001-S3-bell: the owner's signing page for that lease.
    if (dest.kind === "esign") return dest.lease ? { location: withContext(`/o/leases/${encodeURIComponent(dest.lease)}/esign`, opened, {}) } : { location: list("o", "denied=1") };
    if (dest.kind !== "repair" || !dest.property) return { location: list("o", "denied=1") };
    return { location: withContext("/o", opened, { property: dest.property, ticket: dest.ref, unit: dest.unit, room: dest.room }) };
  }
  if (dest.kind === "report") return { location: list("m", "denied=1"), noticeCookie: true };
  // VEN-33-AC7: from the bell the vendor's page leads back to the repairs, not to one repair.
  if (dest.kind === "vendor") return { location: withContext(`/m/vendors/${encodeURIComponent(dest.ref)}`, opened, {}), noticeCookie: true };
  if (dest.kind === "tenant") return { location: withContext(`/m/tenants/${encodeURIComponent(dest.ref)}`, opened, {}), noticeCookie: true };
  // PLT-74-AC7: the owner who has joined.
  if (dest.kind === "owner") return { location: withContext(`/m/owners/${encodeURIComponent(dest.ref)}`, opened, {}), noticeCookie: true };
  // Staff: the notice cookie lets a route-permission loss on the landing render the 3.0 B1-NOPERM (CEO 11/21).
  if (dest.kind === "repair") return { location: withContext(`/m/tickets/${encodeURIComponent(dest.ref)}`, opened, {}), noticeCookie: true };
  // B001-S3-bell: the lease page, whose 簽約 card shows the signing. MGT-158-AC20: the company signer's own row opens
  // their steps; that page sends anything no longer waiting for them on to the same lease page.
  if (dest.kind === "esign") return dest.lease ? { location: withContext(`/m/leases/${encodeURIComponent(dest.lease)}${opened.item.kind === "esign_signer_assigned" ? "/esign" : ""}`, opened, {}), noticeCookie: true }
    : { location: list("m", "denied=1"), noticeCookie: true };
  if (!dest.month || !/^\d{4}-\d{2}$/.test(dest.month)) return { location: list("m", "denied=1"), noticeCookie: true };
  // A pending report has no allocation yet, so the gateway only knows the day it was paid; the bill may be another month's.
  const bill = opened.item.kind === "payment_report_edited" ? await deps.reportBill?.(dest.ref).catch(() => null) : null;
  const { month, lease } = bill ?? { month: dest.month, lease: dest.lease };
  const position = lease ? await deps.billCursor(month, lease).catch(() => ({ found: false })) : { found: false };
  const base = moneyHref(month, "all", position.found ? (position as { cursor?: string }).cursor : undefined);
  return { location: withContext(base, opened, { bill: position.found ? lease : null }), noticeCookie: true };
}

export function vendorLanding(opened: CenterOpened | null): Landing {
  const dest = opened?.destination;
  if (!opened || !dest || dest.kind !== "repair") return { location: "/vendor-account/notifications?denied=1" };
  return { location: withContext(`/vendor-account/jobs/${encodeURIComponent(dest.ref)}`, opened, {}) };
}

/** Max-Age of the staff notice cookie: long enough for the redirect chain, never a standing state. */
export { NOTICE_COOKIE };
export function landingResponse(landing: Landing, headers: Record<string, string>) {
  const out = new Headers({ ...headers, Location: landing.location });
  const cookie = (name: string, value: string, maxAge: number | null, path = "/") => {
    const o = appCookieOptions({ httpOnly: true, path });
    out.append("Set-Cookie", [`${name}=${encodeURIComponent(value)}`, `Path=${o.path}`, "SameSite=Lax", o.httpOnly ? "HttpOnly" : "",
      o.secure ? "Secure" : "", o.domain ? `Domain=${o.domain}` : "", maxAge === null ? "" : `Max-Age=${maxAge}`].filter(Boolean).join("; "));
  };
  // The picker's own cookie (actionPickLease sets it with httpOnly false and no Max-Age; keep that shape).
  if (landing.leaseCookie || landing.noLease) {
    const o = appCookieOptions({ httpOnly: false });
    out.append("Set-Cookie", [`${cookieName(LEASE_COOKIE)}=${encodeURIComponent(landing.leaseCookie ?? "")}`, `Path=${o.path}`, "SameSite=Lax",
      o.secure ? "Secure" : "", o.domain ? `Domain=${o.domain}` : "", landing.leaseCookie ? "" : "Max-Age=0"].filter(Boolean).join("; "));
  }
  // OWN-37-AC1: the owner's portal has no lease picker; the remembered company decides what it opens. TEN-64-AC7: also for a tenant without a chosen lease.
  if (landing.orgCookie) {
    const o = orgCookieOptions();
    out.append("Set-Cookie", [`${cookieName(ORG_COOKIE)}=${encodeURIComponent(landing.orgCookie)}`, `Path=${o.path}`, "SameSite=Lax", "HttpOnly",
      o.secure ? "Secure" : ""].filter(Boolean).join("; "));
  }
  if (landing.noticeCookie) cookie(cookieName(NOTICE_COOKIE), "1", 120, "/m");
  return new Response(null, { status: 303, headers: out });
}

/** `recipientId=<uuid>` only, form-encoded, ≤ 1 KiB, read only after the gate admitted the request. */
export async function readOpenForm(request: Request): Promise<string | null> {
  const type = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") return null;
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (!Number.isFinite(declared) || declared > 1024) return null;
  const reader = request.body?.getReader();
  if (!reader) return null;
  let bytes = 0, text = ""; const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 1024) { void reader.cancel().catch(() => {}); return null; }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } catch { return null; } finally { reader.releaseLock(); }
  const form = new URLSearchParams(text);
  const keys = [...form.keys()];
  const id = form.get("recipientId");
  return keys.length === 1 && keys[0] === "recipientId" && id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ? id.toLowerCase() : null;
}
