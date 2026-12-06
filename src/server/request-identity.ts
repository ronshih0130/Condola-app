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

export async function resolveRequestIdentity(userId: string, ctx: IdentityResolveCtx, client?: Parameters<typeof resolveIdentityOn>[0]): Promise<IdentityResolution | null> {
  if (ctx.explicitPortal === undefined && (ctx.path === "/login" || ctx.path === "/liff")) {
    try {
      const h = await headers();
      ctx = { ...ctx, explicitPortal: h.get("x-condola-tenant-request"), entryMode: ctx.path === "/liff" ? "manage" : null };
    } catch (error) {
      if (error && typeof error === "object" && "digest" in error) throw error;
    }
  }
  const lookup = () => client ? resolveIdentityOn(client, userId, ctx) : withClient(c => resolveIdentityOn(c, userId, ctx));
  if (!tenantPersonaRequested(ctx.path, ctx.explicitPortal, ctx.entryMode)) return lookup();
  const key = JSON.stringify([userId, ctx.preferredOrg, ctx.envCookie, ctx.path, ctx.portalCookie,
    ctx.leaseId, ctx.path === "/t" || ctx.path.startsWith("/t/") ? null : ctx.explicitPortal ?? null,
    ctx.path === "/liff" ? ctx.entryMode ?? null : null]);
  const request = decisions();
  let resolved = request.get(key);
  if (!resolved) { resolved = lookup(); request.set(key, resolved); }
  return resolved;
}

/** Add transaction metadata at the caller boundary; session.ts remains the pinned legacy loader. */
export async function withTenantPersona<T extends Session>(session: T): Promise<T> {
  if (session.kind !== "tenant" || session.tenantPersonaContactId) return session;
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
  const mode = path === "/liff" ? "manage" : null;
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
