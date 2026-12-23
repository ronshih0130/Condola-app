import { cookieName, LEASE_COOKIE } from "@/lib/cookie-names";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import type { Client } from "pg";
import { SESSION_COOKIE, sessionCookie } from "./auth";
import { CONTEXT_ROLES, type ContextRole } from "./b041-session-context";
import { consentCoversCurrent, type StoredConsent } from "./consent";
import { consentRequiredResponse } from "./consent-gate";
import { withClient } from "./db";
import { logServerError } from "./errors";
import { FLAG_GATE } from "./flag-gate";
import { ENV_COOKIE, ORG_COOKIE } from "./org-scope";
import { connectionLost, lockPersonOn, SIGN_IN_LOCK_WAIT } from "./person-lock";
import { PORTAL_ROLE_COOKIE } from "./portal-role";
import { appCookieOptions, orgCookieOptions } from "./public-origin";
import { readCappedJson } from "./read-capped-json";
import { ipLiteralOrNull } from "./sms/guards";

// B-041 S-a2.4 (PLT-34; DESIGN-r3 §5 "Switcher endpoints", "Audit contract"; §6 OFF behaviour; §10).
// GET /api/account/contexts and POST /api/account/context behind multi_login_context (default OFF).
// Gate, in order, before any request input or business read: the bearer session (read only: no
// last_active touch, no persona or sandbox provisioning), current consent, the flag, then same-origin (POST). Flag OFF, a malformed setting or a failed lookup is a 404 with no body read, write or audit row.
// SHADOW MODE: the switch rotates the session into a new protected context, but no authorization helper
// consults the context yet, so it changes no authorization result.

export const MULTI_LOGIN_CONTEXT_FLAG = "multi_login_context";
const HEADERS = { "Cache-Control": "private, no-store", Vary: "Cookie" } as const;
/** Allowlisted destinations only; the client never supplies a redirect. */
export const CONTEXT_DESTINATION: Record<ContextRole, "/m" | "/t" | "/o" | "/v"> = { staff: "/m", tenant: "/t", owner: "/o", vendor: "/v" };
export const SWITCH_BODY_LIMIT = 512;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ROLE_ORDER: Record<ContextRole, number> = { staff: 0, tenant: 1, owner: 2, vendor: 3 };
const RETRYABLE = new Set(["55P03", "57014", "40P01", "40001"]);

type Sql = Pick<Client, "query">;
export type AccountContextDeps = {
  db: <T>(fn: (client: Sql) => Promise<T>) => Promise<T>;
  log: (tag: string, error: unknown) => void;
  requestId: () => string;
  newToken: () => string;
};
const defaults: AccountContextDeps = {
  db: fn => withClient(client => fn(client)),
  log: logServerError,
  requestId: () => randomUUID(),
  newToken: () => randomBytes(32).toString("base64url"),
};

type Bearer = { sessionId: string; userId: string; tokenHash: string };
type Admitted = { ok: true; bearer: Bearer; allowed: string[] } | { ok: false; response: Response };
export type ContextChoice = { role: ContextRole; orgId: string };
export type AccountContextView = {
  current: string | null;
  revision: number;
  contexts: { id: string; role: ContextRole; orgId: string; orgName: string; environment: "live" | "sandbox"; staffRole: string | null; current: boolean }[];
};

const empty = (status: number) => new Response(null, { status, headers: HEADERS });
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
export const contextId = (choice: ContextChoice) => `${choice.role}:${choice.orgId}`;

function cookieValue(request: Request, name: string) {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return null;
}

/** Strict multi_login_context: enabled === true and an array of org UUID strings; anything else is OFF (null). */
export function allowedOrgs(value: unknown): string[] | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as { enabled?: unknown; allowed_org_ids?: unknown };
  if (record.enabled !== true || !Array.isArray(record.allowed_org_ids)) return null;
  const ids = record.allowed_org_ids;
  if (!ids.every(id => typeof id === "string" && UUID.test(id))) return null;
  return ids as string[];
}

async function readAllowlist(c: Sql) {
  const row = (await c.query<{ value: unknown }>("SELECT value FROM public.platform_settings WHERE key=$1", [MULTI_LOGIN_CONTEXT_FLAG])).rows[0];
  return allowedOrgs(row?.value);
}

/** Valid grants of the principal, limited to flag-allowlisted companies. */
async function grantsOn(c: Sql, userId: string, allowed: string[], only?: ContextChoice) {
  return (await c.query<{ active_role: ContextRole; org_id: string; environment: "live" | "sandbox"; member_id: string | null; org_name: string; staff_role: string | null }>(
    `SELECT g.active_role, g.org_id::text AS org_id, g.environment, g.member_id::text AS member_id, o.name AS org_name, m.role::text AS staff_role
       FROM app.b041_account_grants($1::uuid) g
       JOIN public.organizations o ON o.id=g.org_id
       LEFT JOIN public.org_members m ON m.id=g.member_id
      WHERE g.org_id::text = ANY($2::text[]) AND ($3::text IS NULL OR (g.active_role=$3::text AND g.org_id::text=$4::text))
      ORDER BY o.name, g.org_id`,
    [userId, allowed, only?.role ?? null, only?.orgId ?? null],
  )).rows.sort((a, b) => ROLE_ORDER[a.active_role] - ROLE_ORDER[b.active_role]);
}

/**
 * Session (no touch) -> consent -> flag -> same-origin. Runs on a READ ONLY transaction the caller opened.
 * Only the flag step can be closed by a lookup failure; it then logs and answers 404.
 */
async function admit(c: Sql, request: Request, sameOrigin: boolean, deps: AccountContextDeps): Promise<Admitted> {
  const token = cookieValue(request, cookieName(SESSION_COOKIE));
  if (!token || token.length > 512) return { ok: false, response: empty(401) };
  const tokenHash = sha256(token);
  const session = (await c.query<{ session_id: string; user_id: string; consent: StoredConsent | null }>(
    `SELECT s.id::text AS session_id, s.user_id::text AS user_id,
            (SELECT jsonb_build_object('accepted_at', k.accepted_at, 'terms_version', k.terms_version,
                    'privacy_version', k.privacy_version, 'source', k.source)
               FROM public.consents k WHERE k.user_id=s.user_id ORDER BY k.recorded_at DESC, k.id DESC LIMIT 1) AS consent
       FROM public.auth_sessions s
      WHERE s.token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>now()`,
    [tokenHash],
  )).rows[0];
  if (!session) return { ok: false, response: empty(401) };
  if (!consentCoversCurrent(session.consent ?? null)) return { ok: false, response: consentRequiredResponse() };
  let allowed: string[] | null;
  try {
    allowed = await readAllowlist(c);
    // ON for this account only when a company it currently holds a grant in is allowlisted.
    const held = allowed?.length ? (await c.query<{ org_id: string }>(
      "SELECT DISTINCT g.org_id::text AS org_id FROM app.b041_account_grants($1::uuid) g WHERE g.org_id::text = ANY($2::text[])",
      [session.user_id, allowed],
    )).rows : [];
    if (!allowed || !held.length) return { ok: false, response: empty(404) };
  } catch (error) {
    deps.log("b041-account-context-flag", error);
    return { ok: false, response: empty(404) };
  }
  // DESIGN-r3 §5/§6: the flag gate precedes every request input, the Origin header included (review r1 #1).
  if (sameOrigin && request.headers.get("origin") !== new URL(request.url).origin) return { ok: false, response: empty(403) };
  return { ok: true, bearer: { sessionId: session.session_id, userId: session.user_id, tokenHash }, allowed };
}

async function readOnly<T>(c: Sql, work: () => Promise<T>) {
  await c.query("BEGIN READ ONLY");
  try {
    const result = await work();
    await c.query("COMMIT");
    return result;
  } catch (error) {
    await c.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

async function contextsView(c: Sql, gate: Extract<Admitted, { ok: true }>): Promise<AccountContextView> {
  const current = (await c.query<{ active_role: ContextRole; org_id: string; revision: string }>(
    "SELECT active_role, org_id::text AS org_id, revision::text AS revision FROM app.session_contexts WHERE session_id=$1::uuid AND revoked_at IS NULL",
    [gate.bearer.sessionId],
  )).rows[0];
  const currentId = current ? contextId({ role: current.active_role, orgId: current.org_id }) : null;
  const grants = await grantsOn(c, gate.bearer.userId, gate.allowed);
  return {
    current: currentId,
    revision: current ? Number(current.revision) : 0,
    contexts: grants.map(g => {
      const id = contextId({ role: g.active_role, orgId: g.org_id });
      return { id, role: g.active_role, orgId: g.org_id, orgName: g.org_name, environment: g.environment, staffRole: g.staff_role, current: id === currentId };
    }),
  };
}

/** `{ id: "<role>:<org uuid>", revision: <current context revision, 0 when none> }` and nothing else. */
export function parseSwitch(value: unknown): (ContextChoice & { revision: number }) | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some(key => key !== "id" && key !== "revision")) return null;
  if (typeof body.id !== "string" || typeof body.revision !== "number" || !Number.isSafeInteger(body.revision) || body.revision < 0) return null;
  const at = body.id.indexOf(":");
  const role = body.id.slice(0, at) as ContextRole, orgId = body.id.slice(at + 1);
  if (at <= 0 || !CONTEXT_ROLES.includes(role) || !UUID.test(orgId)) return null;
  return { role, orgId, revision: body.revision };
}

type Switched = { ok: true; token: string; remember: boolean } | { ok: false; status: number; error: string };

/**
 * One transaction in the order of person-lock.ts: the person, then the target member row, the current context row and
 * the current session row. Every check is made after the person's lock, and the grant is read again after the waits.
 * Then mint the new session and its context, revoke the superseded context and session, store the last-used choice and
 * the audit row. Any refusal or error rolls everything back (no partial switch).
 */
async function switchOn(c: Sql, bearer: Bearer, choice: ContextChoice & { revision: number }, request: Request, deps: AccountContextDeps): Promise<Switched> {
  const refuse = async (status: number, error: string): Promise<Switched> => { await c.query("ROLLBACK"); return { ok: false, status, error }; };
  await c.query("BEGIN");
  try {
    await c.query(`SET LOCAL lock_timeout='${SIGN_IN_LOCK_WAIT}'`);
    await c.query("SET LOCAL statement_timeout='8s'");
    const allowed = await readAllowlist(c);
    if (!allowed?.includes(choice.orgId)) return refuse(404, "not_found");
    await lockPersonOn(c, bearer.userId);
    const target = async () => (await grantsOn(c, bearer.userId, allowed, choice))[0];
    const grant = await target();
    if (!grant) return refuse(404, "not_found");
    if (grant.member_id) await c.query("SELECT 1 FROM public.org_members WHERE id=$1::uuid FOR SHARE", [grant.member_id]);
    const old = (await c.query<{ revision: string; active_role: ContextRole; org_id: string; auth_method: string; revoked: boolean }>(
      `SELECT revision::text AS revision, active_role, org_id::text AS org_id, auth_method, revoked_at IS NOT NULL AS revoked
         FROM app.session_contexts WHERE session_id=$1::uuid FOR UPDATE`, [bearer.sessionId])).rows[0];
    const session = (await c.query<{ expires_at: Date; remember: boolean; line: boolean }>(
      `SELECT s.expires_at, s.expires_at > now() + interval '12 hours 1 minute' AS remember,
              EXISTS (SELECT 1 FROM app.b033_line_sessions l WHERE l.session_id=s.id) AS line
         FROM public.auth_sessions s
        WHERE s.id=$1::uuid AND s.user_id=$2::uuid AND s.token_hash=$3 AND s.revoked_at IS NULL AND s.expires_at>now()
        FOR UPDATE OF s`, [bearer.sessionId, bearer.userId, bearer.tokenHash])).rows[0];
    if (!session) return refuse(401, "reauth_required");
    if (old?.revoked || choice.revision !== (old ? Number(old.revision) : 0)) return refuse(409, "stale_context");
    // Method lineage is preserved, never guessed: only an Email session rotates here (LINE lineage is S-a2.5).
    if (session.line || (old && old.auth_method !== "email")) return refuse(409, "lineage_unavailable");
    if (grant.active_role === "staff") {
      const mfa = (await c.query<{ blocked: boolean }>(
        `SELECT coalesce(o.settings->>'require_2fa','')='true'
                AND NOT coalesce((SELECT f.enabled FROM public.user_mfa f WHERE f.user_id=$2::uuid), false) AS blocked
           FROM public.organizations o WHERE o.id=$1::uuid`, [grant.org_id, bearer.userId])).rows[0];
      if (mfa?.blocked) return refuse(403, "mfa_required");
    }
    const recheck = await target();
    if (!recheck || recheck.member_id !== grant.member_id) return refuse(404, "not_found");
    const token = deps.newToken();
    const minted = (await c.query<{ id: string }>(
      `INSERT INTO public.auth_sessions(user_id, token_hash, user_agent, ip, expires_at)
       VALUES ($1::uuid, $2, $3, $4, $5) RETURNING id::text`,
      [bearer.userId, sha256(token), request.headers.get("user-agent")?.slice(0, 300) ?? null,
        ipLiteralOrNull(request.headers.get("cf-connecting-ip")?.trim() ?? null), session.expires_at],
    )).rows[0].id;
    const revision = (await c.query<{ revision: string }>(
      `INSERT INTO app.session_contexts(session_id,user_id,active_role,org_id,environment,member_id,auth_method)
       VALUES ($1::uuid,$2::uuid,$3,$4::uuid,$5,$6::uuid,'email') RETURNING revision::text`,
      [minted, bearer.userId, grant.active_role, grant.org_id, grant.environment, grant.member_id],
    )).rows[0].revision;
    if (old) await c.query("UPDATE app.session_contexts SET revoked_at=now(), revision=revision+1 WHERE session_id=$1::uuid AND revoked_at IS NULL", [bearer.sessionId]);
    await c.query("UPDATE public.auth_sessions SET revoked_at=now() WHERE id=$1::uuid AND revoked_at IS NULL", [bearer.sessionId]);
    await c.query(
      `INSERT INTO app.account_context_preferences(user_id, active_role, org_id, updated_at) VALUES ($1::uuid, $2, $3::uuid, now())
       ON CONFLICT (user_id) DO UPDATE SET active_role=EXCLUDED.active_role, org_id=EXCLUDED.org_id, updated_at=EXCLUDED.updated_at`,
      [bearer.userId, grant.active_role, grant.org_id],
    );
    const from = old ? { role: old.active_role, orgId: old.org_id } : null, to = { role: grant.active_role, orgId: grant.org_id };
    // Account-scope event: org_id NULL keeps the cross-company detail platform-visible only (§5 audit contract).
    await c.query(
      `INSERT INTO public.audit_log(org_id, actor_user_id, actor_role, table_name, row_id, action, event_type, new_row, reason, request_id,
                                    active_role, context_revision, session_id, auth_method, context_targets)
       VALUES (NULL, $1::uuid, 'app', 'session_contexts', $2::text, 'insert', 'context_switch', $3::jsonb, 'context_switch', $4,
               'account', $5::bigint, $6::uuid, 'email', $7::jsonb)`,
      [bearer.userId, minted, JSON.stringify({ event: "context_switch", from, to, outcome: "switched" }), deps.requestId(), revision, minted,
        JSON.stringify({ from_session_id: bearer.sessionId, from_revision: old ? Number(old.revision) : null, to_session_id: minted })],
    );
    await c.query("COMMIT");
    return { ok: true, token, remember: session.remember };
  } catch (error) {
    await c.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

function switchedResponse(choice: ContextChoice, token: string, remember: boolean) {
  const response = NextResponse.json({ next: CONTEXT_DESTINATION[choice.role] }, { headers: HEADERS });
  const session = sessionCookie(token, remember);
  response.cookies.set(session.name, session.value, session.options);
  // Persona-specific browser preferences follow the new context; they never grant anything.
  response.cookies.set(cookieName(ORG_COOKIE), choice.orgId, orgCookieOptions({ httpOnly: false }));
  response.cookies.set(cookieName(ENV_COOKIE), "", appCookieOptions({ httpOnly: false, maxAge: 0 }));
  if (choice.role === "tenant" || choice.role === "owner") response.cookies.set(cookieName(PORTAL_ROLE_COOKIE), choice.role, appCookieOptions());
  else response.cookies.set(cookieName(PORTAL_ROLE_COOKIE), "", appCookieOptions({ maxAge: 0 }));
  response.cookies.set(cookieName(LEASE_COOKIE), "", appCookieOptions({ maxAge: 0 }));
  return response;
}

function gated<T extends (request: Request) => Promise<Response>>(handler: T) {
  Object.defineProperty(handler, FLAG_GATE, { value: MULTI_LOGIN_CONTEXT_FLAG, enumerable: false, writable: false, configurable: false });
  return handler as T & { readonly [FLAG_GATE]: string };
}

export function createAccountContextHandlers(overrides: Partial<AccountContextDeps> = {}) {
  const deps: AccountContextDeps = { ...defaults, ...overrides };
  const GET = gated(async (request: Request) => {
    try {
      return await deps.db(c => readOnly(c, async () => {
        const gate = await admit(c, request, false, deps);
        if (!gate.ok) return gate.response;
        return NextResponse.json(await contextsView(c, gate), { headers: HEADERS });
      }));
    } catch (error) {
      deps.log("b041-account-contexts", error);
      return empty(500);
    }
  });
  const POST = gated(async (request: Request) => {
    try {
      const gate = await deps.db(c => readOnly(c, () => admit(c, request, true, deps)));
      if (!gate.ok) return gate.response;
      if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") return empty(415);
      const body = await readCappedJson(request, SWITCH_BODY_LIMIT);
      if (!body.ok) return empty(body.status);
      const choice = parseSwitch(body.value);
      if (!choice) return empty(400);
      const result = await deps.db(c => switchOn(c, gate.bearer, choice, request, deps));
      if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status, headers: HEADERS });
      return switchedResponse(choice, result.token, result.remember);
    } catch (error) {
      if (RETRYABLE.has((error as { code?: string })?.code ?? "") || connectionLost(error)) return NextResponse.json({ error: "retry" }, { status: 503, headers: HEADERS });
      deps.log("b041-account-context", error);
      return empty(500);
    }
  });
  return { GET, POST };
}

export const accountContextHandlers = createAccountContextHandlers();
