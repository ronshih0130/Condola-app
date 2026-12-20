import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { SESSION_COOKIE } from "./auth";
import { ORG_COOKIE } from "./org-scope";
import { PORTAL_ROLE_COOKIE } from "./portal-role";
import { cookieFrom } from "./vendor-workbench";
import { readSessionOn, sessionTokenHash } from "./session";
import { consentCoversCurrent } from "./consent";
import { brandV3EnabledForOrg } from "./brand-v3";
import { centerSessionAdmission } from "./notification-center";
import { vendorNotificationAccess } from "./vendor-notification-access";
import { svc, withClient } from "./db";
import { readCappedJson } from "./read-capped-json";

export type NotificationPreferences = { handoffAction: boolean; handoffResult: boolean };
export type PreferencePatch = Partial<NotificationPreferences>;
type Identity = { hash: string; orgId: string; persona: "tenant" | "owner" | "vendor" };

export function parsePreferencePatch(value: unknown): PreferencePatch | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entries = Object.entries(value);
  if (!entries.length || entries.some(([key, v]) =>
    !["handoffAction", "handoffResult"].includes(key) || typeof v !== "boolean")) return null;
  return Object.fromEntries(entries);
}

async function readPortalSessionOn(client: Client) {
  const loaded = await readSessionOn(client, { touch: false });
  return loaded.session?.kind === "staff" ? { session: null, seedSample: false } : loaded;
}

export async function admitNotificationPreferences(request: Request): Promise<Identity | null> {
  const credential = cookieFrom(request, SESSION_COOKIE);
  if (!credential || credential.length > 512) return null;
  const selectedVendor = cookieFrom(request, PORTAL_ROLE_COOKIE) === "vendor";
  const session = selectedVendor ? null : (await withClient(readPortalSessionOn)).session;
  if (session) {
    if (session.kind !== "tenant" && session.kind !== "owner") return null;
    if (!consentCoversCurrent(session.consent ?? null)) return null;
    if (!(await brandV3EnabledForOrg(session.orgId))) return null;
    if (await centerSessionAdmission(session) !== "enabled") return null;
    return { hash: sessionTokenHash(credential), orgId: session.orgId, persona: session.kind };
  }
  const vendor = await vendorNotificationAccess(credential, cookieFrom(request, ORG_COOKIE));
  if (vendor.state !== "on") return null;
  return { hash: sessionTokenHash(credential), orgId: vendor.scope.orgId, persona: "vendor" };
}

/** Page context is a consistency check on the cookie-selected identity. */
export function matchesNotificationPage(request: Request, identity: Identity): boolean {
  const persona = request.headers.get("x-notification-persona");
  const org = request.headers.get("x-notification-org");
  // Preserve the PR 1 account-cookie API for callers without page context.
  return (persona === null && org === null) || (persona === identity.persona && org === identity.orgId);
}

async function read(identity: Identity): Promise<NotificationPreferences> {
  return svc(null, async c => (await c.query<{ prefs: NotificationPreferences }>(
    "SELECT app.b120_self_preferences_read($1,$2,$3) AS prefs",
    [identity.hash, identity.orgId, identity.persona])).rows[0].prefs);
}

async function patch(identity: Identity, changes: PreferencePatch): Promise<NotificationPreferences> {
  return svc(null, async c => (await c.query<{ prefs: NotificationPreferences }>(
    "SELECT app.b120_self_preferences_patch($1,$2,$3,$4,$5,$6) AS prefs",
    [identity.hash, identity.orgId, identity.persona, changes.handoffAction ?? null,
      changes.handoffResult ?? null, randomUUID()])).rows[0].prefs);
}

const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };
const empty = (status: number) => new Response(null, { status, headers });

/** PLT-55-AC9/13. The same account-cookie admission is used for both operations. */
export async function notificationPreferenceRequest(request: Request, method: "GET" | "PATCH",
  deps = { admit: admitNotificationPreferences, read, patch }): Promise<Response> {
  if (method === "PATCH" && request.headers.get("origin") !== new URL(request.url).origin) return empty(404);
  try {
    const identity = await deps.admit(request).catch(() => null);
    if (!identity) return empty(404);
    if (!matchesNotificationPage(request, identity)) return empty(404);
    if (method === "GET") return Response.json(await deps.read(identity), { headers });
    if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") return empty(415);
    const body = await readCappedJson(request);
    if (!body.ok) return empty(body.status);
    const changes = parsePreferencePatch(body.value);
    if (!changes) return empty(400);
    return Response.json(await deps.patch(identity, changes), { headers });
  } catch (error) {
    const e = error as { code?: string; cause?: { code?: string }; message?: string };
    return empty(e.code === "42501" || e.cause?.code === "42501" || e.message === "errors.forbidden" ? 404 : 500);
  }
}
