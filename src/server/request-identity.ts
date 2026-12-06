import { cache } from "react";
import { cookies, headers } from "next/headers";
import { withClient } from "./db";
import { resolveIdentityOn, type IdentityResolution, type IdentityResolveCtx } from "./identity";
import type { Session } from "./types";
import { FlowError } from "./errors";
import { tenantPersonaRequested } from "./dual-role-tenant-persona";

// One immutable decision per React request, shared by the pinned session loader and tx/svc.
// Retain the caller's connection for the first lookup; SQL revalidates the bearer/flag in each transaction.
const decisions = cache(() => new Map<string, Promise<IdentityResolution | null>>());
// Next returns the request-owned headers object in Route Handlers too, where
// React.cache has no dispatcher. Weak keys cannot retain or mix bearer requests.
const headerDecisions = new WeakMap<object, Map<string, Promise<IdentityResolution | null>>>();

export async function resolveRequestIdentity(userId: string, ctx: IdentityResolveCtx, client?: Parameters<typeof resolveIdentityOn>[0]): Promise<IdentityResolution | null> {
  if (ctx.explicitPortal === undefined && (ctx.path === "/login" || ctx.path === "/liff" || ctx.path.startsWith("/api/"))) {
    try {
      const h = await headers();
      ctx = { ...ctx, explicitPortal: h.get("x-condola-tenant-request"), entryMode: h.get("x-condola-entry-mode") };
    } catch (error) {
      if (error && typeof error === "object" && "digest" in error) throw error;
    }
  }
  const lookup = () => client ? resolveIdentityOn(client, userId, ctx) : withClient(c => resolveIdentityOn(c, userId, ctx));
  if (!tenantPersonaRequested(ctx.path, ctx.explicitPortal, ctx.entryMode)) return lookup();
  const key = JSON.stringify([userId, ctx.preferredOrg, ctx.envCookie, ctx.path, ctx.portalCookie,
    ctx.leaseId ?? null, ctx.path === "/t" || ctx.path.startsWith("/t/") ? null : ctx.explicitPortal ?? null,
    ctx.path === "/liff" ? ctx.entryMode ?? null : null]);
  const request = decisions();
  let transport: Map<string, Promise<IdentityResolution | null>> | undefined;
  try {
    const h = await headers();
    transport = headerDecisions.get(h);
    if (!transport) { transport = new Map(); headerDecisions.set(h, transport); }
  } catch (error) {
    if (error && typeof error === "object" && "digest" in error) throw error;
  }
  let resolved = request.get(key) ?? transport?.get(key);
  if (!resolved) resolved = lookup();
  request.set(key, resolved); transport?.set(key, resolved);
  return resolved;
}

/** Add transaction metadata at the caller boundary; session.ts remains the pinned legacy loader. */
export async function withTenantPersona<T extends Session>(session: T): Promise<T> {
  if (session.kind !== "tenant") {
    // Intent alone never denies. Only an inconsistent decision (this request resolved the same user as the
    // dual-role tenant persona, yet the Session says staff/owner) is refused.
    if (await requestTenantIntent() && (await requestTenantIdentity(session.userId))?.tenantPersonaContactId) throw new FlowError("errors.forbidden");
    return session;
  }
  if (session.tenantPersonaContactId) return session;
  const tenant = await requestTenantIdentity(session.userId);
  if (!tenant) return session;
  if (session.orgId !== tenant.orgId || session.environment !== tenant.environment) throw new FlowError("errors.forbidden");
  return { ...session, tenantPersonaContactId: tenant.tenantPersonaContactId };
}

export async function requestTenantIdentity(userId: string) {
  let h: Headers;
  try { h = await headers(); }
  catch (error) {
    if (error && typeof error === "object" && "digest" in error) throw error;
    return null; // Non-request cron/seed/tests retain the legacy context.
  }
  const path = h.get("x-pathname") ?? "";
  const portal = h.get("x-condola-tenant-request");
  const mode = h.get("x-condola-entry-mode");
  if (!tenantPersonaRequested(path, portal, mode)) return null;
  const jar = await cookies();
  const env = jar.get("condola_env")?.value;
  const identity = await resolveRequestIdentity(userId, { path, explicitPortal: portal, entryMode: mode,
    preferredOrg: jar.get("condola_org")?.value ?? null,
    envCookie: env === "sandbox" || env === "live" ? env : null,
    portalCookie: jar.get("condola_portal_role")?.value ?? null,
    leaseId: jar.get("condola_lease")?.value ?? null });
  return identity?.kind === "tenant" && identity.tenantPersonaContactId ? identity : null;
}

/** Trusted middleware intent is independent of whether identity resolution succeeded. */
export async function requestTenantIntent(): Promise<boolean> {
  try {
    const h = await headers();
    return tenantPersonaRequested(h.get("x-pathname") ?? "", h.get("x-condola-tenant-request"), h.get("x-condola-entry-mode"));
  } catch (error) {
    if (error && typeof error === "object" && "digest" in error) throw error;
    return false;
  }
}
