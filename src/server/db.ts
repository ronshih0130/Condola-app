import { tenantExecutionSession } from "./tenant-execution";
import type { Session } from "./types";
import { requestTenantIdentity, requestTenantIntent } from "./request-identity";
import { FlowError } from "./errors";
import { createHash } from "node:crypto";
import { Client, type QueryResultRow } from "pg";
import { finishAfterResponse } from "./after-response";
import { logServerError, mapDbError } from "./errors";
import { readEnvChoice, resolveStaffOrg, type OrgEnvironment } from "./org-scope";
import { withUsageTransaction } from "./usage-events";

function closedSocket(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /socket has been closed|Connection terminated/i.test(message);
}

/** pg's terminate (X) message. Sent once, then the socket is closed. */
const TERMINATE = Buffer.from([88, 0, 0, 0, 4]);

/**
 * Workers close the socket as the request finishes. pg then writes a goodbye
 * and emits `This socket has been closed` once per client. Swallow that, wait
 * until the query that was already awaited has left the connection, and end once.
 */
function guardSocketClose(client: Client) {
  client.on("error", () => {});
  const connection = client.connection as Client["connection"] & { _ending?: boolean };
  const stream = connection.stream;
  stream.on("error", () => {});
  let ending = false;
  connection.end = () => {
    if (ending) return;
    ending = true;
    connection._ending = true;
    const finish = () => {
      try {
        stream.end();
      } catch (error) {
        if (!closedSocket(error)) throw error;
        try {
          stream.destroy();
        } catch {
          // The runtime already closed it.
        }
      }
    };
    try {
      if (!stream.writable) {
        finish();
        return;
      }
      stream.write(TERMINATE, () => {
        try {
          finish();
        } catch {
          // close callback can run after the Worker has dropped the socket
        }
      });
    } catch (error) {
      if (!closedSocket(error)) throw error;
      finish();
    }
  };
}

async function endOnce(client: Client, ended: { current: boolean }) {
  if (ended.current) return;
  ended.current = true;
  const active = (client as Client & { _activeQuery?: { once?: (event: string, fn: () => void) => void } })._activeQuery;
  if (active) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2000);
      client.once("drain", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
  try {
    await Promise.race([
      client.end(),
      new Promise<void>((resolve) => setTimeout(resolve, 250)),
    ]);
  } catch (error) {
    if (!closedSocket(error)) throw error;
  }
}

/**
 * One database connection for a single operation.
 * Cloudflare Workers close sockets when a request ends, so a module-level Pool
 * (or anything stored on globalThis) hands the next request a dead socket.
 */
export async function withClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 8000,
  });
  const ended = { current: false };
  client.on("error", () => {});
  await client.connect();
  guardSocketClose(client);
  try {
    return await fn(client);
  } finally {
    await endOnce(client, ended);
  }
}

/**
 * One connection. The deferred statement runs after the response on Workers
 * (ctx.waitUntil) and before return in node tests. The photo path uses this
 * so the access log does not add a round trip before the bytes are sent.
 */
export async function withDeferredClient<T>(
  fn: (client: Client, defer: (sql: string, params?: unknown[]) => void) => Promise<T>,
): Promise<T> {
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 8000,
  });
  const ended = { current: false };
  client.on("error", () => {});
  await client.connect();
  guardSocketClose(client);
  const deferred: { sql: string; params: unknown[] }[] = [];
  try {
    const result = await fn(client, (sql, params = []) => {
      deferred[0] = { sql, params };
    });
    const statement = deferred[0];
    if (!statement) {
      await endOnce(client, ended);
      return result;
    }
    const work = (async () => {
      try {
        await client.query(statement.sql, statement.params);
      } finally {
        await endOnce(client, ended);
      }
    })();
    await finishAfterResponse(work);
    return result;
  } catch (error) {
    await endOnce(client, ended);
    throw error;
  }
}

export async function query<T extends QueryResultRow = QueryResultRow>(sql: string, params: unknown[] = []) {
  return withClient((client) => client.query<T>(sql, params));
}

export async function many<T extends QueryResultRow>(
  client: Client,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const result = await client.query<T>(sql, params);
  return result.rows;
}

export async function one<T extends QueryResultRow>(
  client: Client,
  sql: string,
  params: unknown[] = [],
): Promise<T> {
  const rows = await many<T>(client, sql, params);
  if (!rows[0]) {
    const { FlowError } = await import("./errors");
    throw new FlowError("errors.notFound");
  }
  return rows[0];
}

export async function maybe<T extends QueryResultRow>(
  client: Client,
  sql: string,
  params: unknown[] = [],
): Promise<T | null> {
  const rows = await many<T>(client, sql, params);
  return rows[0] ?? null;
}

export type TxScope = { orgId: string; environment?: OrgEnvironment; kind?: Session["kind"]; tenantPersonaContactId?: string } | { pin: false };

/** Same name as auth.ts SESSION_COOKIE (auth.ts imports this module; b041-sa2-4-session-context.test.ts pins equality). */
export const SESSION_COOKIE_NAME = "condola_session";
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The verified bearer of this request: sha256 of the session cookie, as stored in auth_sessions.token_hash.
 * Null outside a request (cron, seed, unit tests). Next's own dynamic-rendering control errors (they carry a
 * `digest`) are rethrown so a page that reaches tx() is still treated as dynamic.
 */
export async function requestSessionTokenHash(): Promise<string | null> {
  try {
    const { cookies } = await import("next/headers");
    const raw = (await cookies()).get(SESSION_COOKIE_NAME)?.value;
    return raw ? createHash("sha256").update(raw).digest("hex") : null;
  } catch (error) {
    if (error && typeof error === "object" && typeof (error as { digest?: unknown }).digest === "string") throw error;
    return null;
  }
}

/**
 * B-041 S-a2.4 (PLT-34, DESIGN-r3 §5): transaction-local app.session_id and app.context_revision for the
 * request's own live session of THIS principal (auth.uid(), set just before; never a caller-supplied id;
 * another user's or a revoked session projects ''). The lookup is the read-only definer
 * app.b041_bearer_projection, so it also works for svc nested inside an authenticated transaction.
 * set_config(..., true) ends with the transaction, so nothing leaks to the next transaction on a pooled
 * connection. SHADOW MODE: no helper, policy or RPC reads these yet; only app.b041_session_context() does.
 * One statement, SELECT only, no write: works in READ ONLY transactions.
 */
export async function projectSessionContext(client: Pick<Client, "query">, tokenHash: string) {
  await client.query(
    `SELECT set_config('app.session_id', coalesce(max(p.session_id::text), ''), true),
            set_config('app.context_revision', coalesce(max(p.revision::text), ''), true)
       FROM app.b041_bearer_projection($1) p`,
    [tokenHash],
  );
}

/** DR-1: attenuation only; SQL verifies this bearer, contact, org, membership and current flag.
 * Never project a stored staff B-041 context as tenant, or update the persistent B-041 context row.
 */
export async function projectTenantPersona(client: Pick<Client, "query">, tokenHash: string,
  persona: { orgId: string; tenantPersonaContactId?: string }) {
  let result;
  try { result = await client.query<{ admitted: boolean }>(
    "SELECT app.dual_role_tenant_project($1,$2,$3) AS admitted",
    [tokenHash, persona.orgId, persona.tenantPersonaContactId],
  ); } catch { throw new FlowError("errors.forbidden"); }
  if (result.rows[0]?.admitted !== true) throw new FlowError("errors.forbidden");
}

/** Same-transaction admission, also used by wrappers on an existing connection.
 * A projected persona must still be the current one; a tenant-kind Session without a persona must
 * prove, in this transaction, that the user is not staff of that org (a genuine tenant-only user). */
export async function assertProjectedTenantPersona(client: Pick<Client, "query">,
  session: { userId: string; orgId: string; kind?: Session["kind"]; tenantPersonaContactId?: string }) {
  if (session.kind !== "tenant" && !session.tenantPersonaContactId) return;
  let row;
  try { row = (await client.query<{ admitted: boolean }>(
    session.tenantPersonaContactId
      ? `SELECT app.dual_role_tenant_current($1,$2)
          AND current_setting('app.dual_role_contact',true)=$3 AS admitted`
      : `SELECT app.dual_role_tenant_only($1,$2) AS admitted`,
    session.tenantPersonaContactId ? [session.orgId, session.userId, session.tenantPersonaContactId] : [session.orgId, session.userId],
  )).rows[0]; } catch { throw new FlowError("errors.forbidden"); }
  if (row?.admitted !== true) throw new FlowError("errors.forbidden");
}

export type TenantAdmission = "persona" | "tenant-only" | null;

/**
 * DR-1 admission, before staff B-041 projection and before any business callback.
 * - A tenant-kind signal (scope.kind, a scope persona, or the tenant Session carried by guardEffectiveSession)
 *   ends in exactly one of: the projected dual-role persona, a same-transaction proof (flag ON for the org: the
 *   user is not staff of it; flag OFF: today's behaviour), or errors.forbidden. With the flag ON it never falls
 *   through to staff authority.
 * - Tenant intent alone (middleware header) only projects a resolved dual-role persona; otherwise legacy (null).
 * - No signal: legacy (null), with no extra statement.
 */
export async function admitTenant(client: Pick<Client, "query">, userId: string, scope: TxScope | undefined, bearer: string | null): Promise<TenantAdmission> {
  const scoped = scope && "orgId" in scope && (scope.kind === "tenant" || scope.tenantPersonaContactId) ? scope : undefined;
  const selected = scoped ?? tenantExecutionSession(userId);
  if (!selected) {
    if (!(await requestTenantIntent())) return null;
    const resolved = await requestTenantIdentity(userId);
    if (!resolved?.tenantPersonaContactId) return null;
    if (!bearer || scope && ("pin" in scope || scope.orgId !== resolved.orgId
      || scope.environment && resolved.environment && scope.environment !== resolved.environment)) throw new FlowError("errors.forbidden");
    await projectTenantPersona(client, bearer, resolved);
    return "persona";
  }
  const orgId = scope && "orgId" in scope ? scope.orgId : selected.orgId;
  let persona = selected.tenantPersonaContactId ? selected : null;
  if (!persona) {
    const resolved = await requestTenantIdentity(userId);
    if (resolved?.tenantPersonaContactId && resolved.orgId === orgId) persona = resolved;
  }
  if (persona) {
    if (!bearer || scope && "pin" in scope || persona.orgId !== orgId
      || scope && "orgId" in scope && scope.environment && persona.environment && scope.environment !== persona.environment) throw new FlowError("errors.forbidden");
    await projectTenantPersona(client, bearer, persona);
    return "persona";
  }
  // A scope for another org than the tenant Session's must pass the proof for both orgs, so staff of the
  // Session's org (flag ON) can never reach tenant-only admission through a foreign or unknown org id.
  await assertProjectedTenantPersona(client, { orgId, userId, kind: "tenant" });
  if (selected.orgId !== orgId) await assertProjectedTenantPersona(client, { orgId: selected.orgId, userId, kind: "tenant" });
  return "tenant-only";
}

async function pinOrg(client: Client, orgId: string, environment: OrgEnvironment) {
  await client.query(`SELECT set_config('app.active_org_id', $1, true)`, [orgId]);
  await client.query(`SELECT set_config('app.env', $1, true)`, [environment]);
}

/** Run as the signed-in persona so Postgres RLS applies. */
export async function tx<T>(userId: string, fn: (client: Client) => Promise<T>, scope?: TxScope, options?: { isolation?: "repeatable read" | "serializable"; readOnly?: boolean }): Promise<T> {
  return withClient(async (client) => {
    try {
      const isolation = options?.isolation === "serializable" ? " ISOLATION LEVEL SERIALIZABLE" : options?.isolation === "repeatable read" ? " ISOLATION LEVEL REPEATABLE READ" : "";
      await client.query(`BEGIN${isolation}${options?.readOnly ? " READ ONLY" : ""}`);
      await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [userId]);
      const bearer = await requestSessionTokenHash();
      await client.query(`SELECT set_config('request.jwt.claim.role', 'authenticated', true), set_config('app.b120_env_v2', '${process.env.BRAND_V2 === "true"}', true)`);
      if (scope && "pin" in scope) {
        // Explicitly unpinned: sandbox rows stay hidden, live membership is unchanged.
      } else if (scope && "orgId" in scope) {
        const environment =
          scope.environment ??
          (
            await client.query<{ environment: OrgEnvironment }>(
              `SELECT environment::text AS environment FROM organizations WHERE id = $1`,
              [scope.orgId],
            )
          ).rows[0]?.environment ??
          "live";
        await pinOrg(client, scope.orgId, environment);
      } else {
        // Request paths must pass requireOrgScope(session) or use txForSession.
        // This fallback is for non-request callers such as seed and cron.
        // pinOrg sets app.active_org_id. post_reversal and fn_invoice_recalc
        // compare that setting when current_user is authenticated.
        // cookies() throws outside a request; still resolve the live firm so
        // the setting exists for those functions.
        const choice = await readEnvChoice();
        const firm = await resolveStaffOrg(
          client,
          userId,
          choice?.preferred ?? null,
          choice?.environment ?? null,
        );
        if (firm) await pinOrg(client, firm.orgId, firm.environment);
      }
      // Legacy and proven tenant-only paths keep their B-041 projection; a persona never gets the staff context.
      const tenant = await admitTenant(client, userId, scope, bearer);
      if (tenant !== "persona") {
        if (bearer && UUID_TEXT.test(userId)) await projectSessionContext(client, bearer);
      }
      await client.query("SET LOCAL ROLE authenticated");
      const result = await withUsageTransaction(client, () => fn(client));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      return rollBack(client, error);
    }
  });
}

async function rollBack(client: Client, error: unknown): Promise<never> {
  try {
    await client.query("ROLLBACK");
  } catch (rollbackError) {
    logServerError("rollback", rollbackError);
  }
  throw mapDbError(error);
}

/**
 * Schema note: signing, portal-user provisioning, demo notifications and the
 * try-out flag run as service_role (BYPASSRLS), matching the schema comment
 * that those flows are server-side. Callers must authorize first.
 */
/** service_role transaction on a connection the caller already holds. */
export type SvcOptions = { isolation?: "read committed" | "repeatable read"; readOnly?: boolean; scope?: TxScope };

/**
 * BEGIN statement for svcOn. Read-only defaults to REPEATABLE READ (one snapshot); an explicit
 * isolation is honoured on writable transactions too (B-056 r3-final #5: the snapshot builder
 * runs READ COMMITTED under its row lock).
 */
export function svcBeginStatement(options?: SvcOptions): string {
  const level = options?.isolation ?? (options?.readOnly ? "repeatable read" : null);
  const isolation = level === "repeatable read" ? " ISOLATION LEVEL REPEATABLE READ" : level === "read committed" ? " ISOLATION LEVEL READ COMMITTED" : "";
  return `BEGIN${isolation}${options?.readOnly ? " READ ONLY" : ""}`;
}

export async function svcOn<T>(client: Client, userId: string | null, fn: (client: Client) => Promise<T>, options?: SvcOptions): Promise<T> {
  try {
    await client.query(svcBeginStatement(options));
    let tenant: TenantAdmission = null;
    if (userId) {
      await client.query(
        `SELECT set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claim.role', 'service_role', true), set_config('app.b120_env_v2', '${process.env.BRAND_V2 === "true"}', true)`,
        [userId],
      );
      // Human service paths carry the same session projection (B-041 S-a2.4); system paths (userId null) do not.
      const bearer = await requestSessionTokenHash();
      tenant = await admitTenant(client, userId, options?.scope, bearer);
      if (tenant !== "persona") {
        if (bearer && UUID_TEXT.test(userId)) await projectSessionContext(client, bearer);
      }
    } else {
      await client.query(`SELECT set_config('request.jwt.claim.role', 'service_role', true), set_config('app.b120_env_v2', '${process.env.BRAND_V2 === "true"}', true)`);
    }
    // Genuine tenant-only svc callers keep their historical service gateways;
    // a projected dual-role persona must obey the same ACLs and RLS floors as tx.
    if (tenant === "persona") {
      await client.query("SELECT set_config('request.jwt.claim.role','authenticated',true)");
      await client.query("SET LOCAL ROLE authenticated");
    } else await client.query("SET LOCAL ROLE service_role");
    const result = await withUsageTransaction(client, () => fn(client));
    await client.query("COMMIT");
    return result;
  } catch (error) {
    return rollBack(client, error);
  }
}

export async function svc<T>(userId: string | null, fn: (client: Client) => Promise<T>, options?: SvcOptions): Promise<T> {
  return withClient((client) => svcOn(client, userId, fn, options));
}
