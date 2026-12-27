import { cookieName, SESSION_COOKIE as SESSION_COOKIE_NAME } from "@/lib/cookie-names";
import { createHash } from "node:crypto";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { Client, type QueryResultRow } from "pg";
import { finishAfterResponse } from "./after-response";
import { logServerError, mapDbError } from "./errors";
import { readEnvChoice, resolveStaffOrg, type OrgEnvironment } from "./org-scope";
import { withUsageTransaction } from "./usage-events";
import { transactionSettings } from "./tx-settings";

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

/** Text vars use process.env. Only read the request-local Worker binding when opted in. */
export function resolveConnectionString(
  env: Record<string, string | undefined> = process.env,
  readBinding = () => getCloudflareContext().env.HYPERDRIVE,
) {
  if (env.HYPERDRIVE_ENABLED === "true") {
    try {
      const value = readBinding()?.connectionString;
      if (typeof value === "string" && value.trim()) return value;
    } catch {
      // Missing Worker context or unavailable binding. Never log connection details.
    }
  }
  return env.DATABASE_URL;
}

/**
 * A connection the caller ends itself. `pipeline`: pg sends each statement at once instead of waiting for the answer to
 * the one before; the server still runs them one by one, in order.
 * A caller with a shorter remaining budget may shorten the connection timeout.
 */
export async function openClient(options?: { pipeline?: boolean; connectTimeoutMs?: number }): Promise<{ client: Client; end: () => Promise<void> }> {
  const connectionTimeoutMillis = options?.connectTimeoutMs ?? 8000;
  if (!Number.isInteger(connectionTimeoutMillis) || connectionTimeoutMillis < 1 || connectionTimeoutMillis > 8000) {
    throw new RangeError("Connection timeout out of range");
  }
  const client = new Client({
    connectionString: resolveConnectionString(),
    connectionTimeoutMillis,
    ...(options?.pipeline ? { pipeline: true } : {}),
  });
  const ended = { current: false };
  client.on("error", () => {});
  await client.connect();
  guardSocketClose(client);
  return { client, end: () => endOnce(client, ended) };
}

/**
 * One database connection for a single operation.
 * Cloudflare Workers close sockets when a request ends, so a module-level Pool
 * (or anything stored on globalThis) hands the next request a dead socket.
 */
export async function withClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const { client, end } = await openClient();
  try {
    return await fn(client);
  } finally {
    await end();
  }
}

/**
 * One connection. The deferred statement runs after the response on Workers
 * (ctx.waitUntil) and before return in node tests. Work whose success gates
 * disclosure of sensitive data must use an awaited database operation instead.
 */
export async function withDeferredClient<T>(
  fn: (client: Client, defer: (sql: string, params?: unknown[]) => void) => Promise<T>,
): Promise<T> {
  const client = new Client({
    connectionString: resolveConnectionString(),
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

export type TxScope = { orgId: string; environment?: OrgEnvironment } | { pin: false };

/** Same key as auth.ts SESSION_COOKIE (auth.ts imports this module; b041-sa2-4-session-context.test.ts pins equality). */
export { SESSION_COOKIE_NAME };
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The verified bearer of this request: sha256 of the session cookie, as stored in auth_sessions.token_hash.
 * Null outside a request (cron, seed, unit tests). Next's own dynamic-rendering control errors (they carry a
 * `digest`) are rethrown so a page that reaches tx() is still treated as dynamic.
 */
export async function requestSessionTokenHash(): Promise<string | null> {
  try {
    const { cookies } = await import("next/headers");
    const raw = (await cookies()).get(cookieName(SESSION_COOKIE_NAME))?.value;
    return raw ? createHash("sha256").update(raw).digest("hex") : null;
  } catch (error) {
    if (error && typeof error === "object" && typeof (error as { digest?: unknown }).digest === "string") throw error;
    return null;
  }
}

/**
 * B-041 S-a2.4 (PLT-34, DESIGN-r3 §5): transaction-local app.session_id and app.context_revision for the
 * request's own live session of THIS principal (auth.uid(); never a caller-supplied id; another user's or a
 * revoked session projects ''). Both users of this constant (projectSessionContext and setOrgContext) must
 * have set request.jwt.claim.sub in an EARLIER statement. The lookup is the read-only definer
 * app.b041_bearer_projection, so it also works for svc nested inside an authenticated transaction.
 * set_config(..., true) ends with the transaction, so nothing leaks to the next transaction on a pooled
 * connection. SHADOW MODE: no helper, policy or RPC reads these yet; only app.b041_session_context() does.
 * One statement, SELECT only, no write: works in READ ONLY transactions.
 */
const SESSION_PROJECTION = `set_config('app.session_id', coalesce(max(p.session_id::text), ''), true),
            set_config('app.context_revision', coalesce(max(p.revision::text), ''), true)`;

export async function projectSessionContext(client: Pick<Client, "query">, tokenHash: string) {
  await client.query(
    `SELECT ${SESSION_PROJECTION}
       FROM app.b041_bearer_projection($1) p`,
    [tokenHash],
  );
}

function authenticatedClaims() {
  return `SELECT set_config('request.jwt.claim.role', 'authenticated', true), ${transactionSettings()}`;
}

async function setOrgContext(client: Client, scope: Extract<TxScope, { orgId: string }>, bearer: string | null) {
  // Keep $1 as the exact text supplied. Only a missing environment needs a
  // second, UUID-typed binding of the org id and a read of organizations.
  const env = scope.environment == null
    ? "coalesce((SELECT environment::text FROM organizations WHERE id = $2), 'live')"
    : "$2";
  const values = [scope.orgId, scope.environment ?? scope.orgId];
  const sql = `${authenticatedClaims()}, set_config('app.active_org_id', $1, true), set_config('app.env', ${env}, true)`;
  if (bearer) {
    // The ungrouped aggregates produce one row even for a revoked bearer,
    // so the claims and pins still run and both projection settings become ''.
    await client.query(`${sql}, ${SESSION_PROJECTION} FROM app.b041_bearer_projection($3) p`, [...values, bearer]);
  } else {
    await client.query(sql, values);
  }
}

async function pinOrg(client: Client, orgId: string, environment: OrgEnvironment) {
  await client.query(`SELECT set_config('app.active_org_id', $1, true)`, [orgId]);
  await client.query(`SELECT set_config('app.env', $1, true)`, [environment]);
}

// app.mgt185a_enabled is private. Read the same two unique settings in one
// snapshot under the caller's current role. SQL guards recheck on write.
export async function depositHoldEnabled(orgId: string, client: Pick<Client, "query">): Promise<boolean> {
  const { rows } = await client.query<{ enabled: boolean }>(`
    SELECT count(*) = 2 AS enabled
    FROM public.organizations o JOIN public.platform_settings f ON f.key IN ('full_bill_v1','billing_previews')
    WHERE o.id=$1 AND o.feature_flags->f.key='true'::jsonb AND f.value->'enabled'='true'::jsonb
      AND jsonb_typeof(f.value->'allowed_org_ids')='array'
      AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)`, [orgId]);
  return rows[0].enabled;
}

const STATEMENT_LIMIT_MS = { min: 100, max: 30_000 };
/**
 * tx()'s optional time limit for each statement, set together with the caller's id, so every later statement has it and no
 * extra one is sent. Whole milliseconds in a fixed range, bound as a number; 0 would mean "no limit" and is refused.
 * set_config(..., true) ends with the transaction. Without the option nothing is added.
 */
function statementLimit(ms: number | undefined): { sql: string; values: number[] } {
  if (ms === undefined) return { sql: "", values: [] };
  if (!Number.isInteger(ms) || ms < STATEMENT_LIMIT_MS.min || ms > STATEMENT_LIMIT_MS.max) throw new RangeError("Statement limit out of range");
  return { sql: ", set_config('statement_timeout', $2::int::text, true)", values: [ms] };
}

type TxOptions = { isolation?: "repeatable read" | "serializable"; readOnly?: boolean; depositHold?: boolean; statementLimitMs?: number; first?: SvcOptions["first"] };
/** tx() on a connection the caller already holds. */
export async function txOn<T>(client: Client, userId: string, fn: (client: Client, holds?: boolean) => Promise<T>, scope?: TxScope, options?: TxOptions): Promise<T> {
  const limit = statementLimit(options?.statementLimitMs);
  try {
    const isolation = options?.isolation === "serializable" ? " ISOLATION LEVEL SERIALIZABLE" : options?.isolation === "repeatable read" ? " ISOLATION LEVEL REPEATABLE READ" : "";
    await client.query(`BEGIN${isolation}${options?.readOnly ? " READ ONLY" : ""}`);
    await options?.first?.(client);
    // The projection reads auth.uid(), so the sub must already be visible.
    await client.query(`SELECT set_config('request.jwt.claim.sub', $1, true)${limit.sql}`, [userId, ...limit.values]);
    const bearer = await requestSessionTokenHash();
    const project = bearer && UUID_TEXT.test(userId);
    const unpinned = scope && "pin" in scope;
    if (scope && !unpinned && "orgId" in scope) {
      await setOrgContext(client, scope, project ? bearer : null);
    } else {
      if (project) await projectSessionContext(client, bearer);
      await client.query(authenticatedClaims());
      if (!unpinned) {
        // Request paths must pass requireOrgScope(session) or use txForSession.
        // Seed and cron still need the live firm for post_reversal and
        // fn_invoice_recalc, even when cookies() throws outside a request.
        const choice = await readEnvChoice();
        const firm = await resolveStaffOrg(
          client,
          userId,
          choice?.preferred ?? null,
          choice?.environment ?? null,
        );
        if (firm) await pinOrg(client, firm.orgId, firm.environment);
      }
    }
    // PostgreSQL does not guarantee SELECT target evaluation order. Await
    // all projection and pin work before switching roles transaction-locally.
    const holds = options?.depositHold && scope && "orgId" in scope
      ? await depositHoldEnabled(scope.orgId, client) : undefined;
    await client.query("SET LOCAL ROLE authenticated");
    const result = await withUsageTransaction(client, () => fn(client, holds));
    await client.query("COMMIT");
    return result;
  } catch (error) {
    return rollBack(client, error);
  }
}

/** Run as the signed-in persona so Postgres RLS applies. */
export async function tx<T>(userId: string, fn: (client: Client, holds?: boolean) => Promise<T>, scope?: TxScope, options?: TxOptions): Promise<T> {
  statementLimit(options?.statementLimitMs); // A wrong limit is refused before a connection is opened.
  return withClient(client => txOn(client, userId, fn, scope, options));
}

async function rollBack(client: Client, error: unknown, errorLog?: SvcOptions["errorLog"]): Promise<never> {
  try {
    await client.query("ROLLBACK");
  } catch (rollbackError) {
    logServerError("rollback", rollbackError);
  }
  throw mapDbError(error, errorLog);
}

/**
 * Schema note: signing, portal-user provisioning, demo notifications and the
 * try-out flag run as service_role (BYPASSRLS), matching the schema comment
 * that those flows are server-side. Callers must authorize first.
 */
/** service_role transaction on a connection the caller already holds. */
export type SvcOptions = {
  isolation?: "read committed" | "repeatable read"; readOnly?: boolean;
  /** The caller logs the final mapped error once across read retries. */
  errorLog?: "caller";
  /** First in the transaction, as the connection's own role: what person-lock.ts takes before everything else. */
  first?: (client: Client) => Promise<void>;
};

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
    await options?.first?.(client);
    if (userId) {
      await client.query(
        `SELECT set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claim.role', 'service_role', true), ${transactionSettings()}`,
        [userId],
      );
      // Human service paths carry the same session projection (B-041 S-a2.4); system paths (userId null) do not.
      const bearer = await requestSessionTokenHash();
      if (bearer && UUID_TEXT.test(userId)) await projectSessionContext(client, bearer);
    } else {
      await client.query(`SELECT set_config('request.jwt.claim.role', 'service_role', true), ${transactionSettings()}`);
    }
    await client.query("SET LOCAL ROLE service_role");
    const result = await withUsageTransaction(client, () => fn(client));
    await client.query("COMMIT");
    return result;
  } catch (error) {
    return rollBack(client, error, options?.errorLog);
  }
}

export async function svc<T>(userId: string | null, fn: (client: Client) => Promise<T>, options?: SvcOptions): Promise<T> {
  return withClient((client) => svcOn(client, userId, fn, options));
}
