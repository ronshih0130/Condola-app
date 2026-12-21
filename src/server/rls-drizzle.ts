import { AsyncLocalStorage } from "node:async_hooks";
import { DrizzleQueryError, getTableColumns, SQL, sql as tag } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { PgTable, SelectedFields } from "drizzle-orm/pg-core";
import type { Client, QueryConfig } from "pg";
import { withEffectiveAuthority } from "./b017-custom-role-governance";
import { FlowError } from "./errors";
import { txForSession } from "./org-guard";
import type { PermKey } from "./perms";
import type { Session } from "./types";

export { and, eq, inArray, or } from "drizzle-orm";
export * from "./drizzle/pilot-schema";

// Export only the tag, without sql.raw or dynamic identifiers.
export function sql<T = unknown>(strings: TemplateStringsArray, ...values: unknown[]) {
  return tag<T>(strings, ...values);
}

// Only a nesting marker, never a client or handle.
const insideRls = new AsyncLocalStorage<boolean>();

// Local validation failures have fixed reason metadata that survives db.ts mapping.
function guardError(message: string, reason: "invalid_read_sql" | "unmaterialized_result") {
  return Object.assign(new FlowError("errors.generic"), { message, cause: { reason } });
}

function bindRead(client: Client) {
  // Drizzle 0.45.4 includes name: undefined even for unnamed queries. Intercept
  // only its configs, preserving rowMode/types and the original pg receiver.
  function query({ name, ...config }: QueryConfig, values: unknown[]) {
    if (name !== undefined) throw new Error("Named statements are disabled");
    // Developer guardrail only, not a security boundary. The planned 0E
    // AST/lint guard is the enforcement. Keep identity and transaction control in db.ts.
    if (!/^\s*select\b[^;]*;?\s*$/i.test(config.text) || /\bset_config\b|u&["']/i.test(config.text)) {
      throw guardError("Expected a single read-only SELECT", "invalid_read_sql");
    }
    return client.query(config, values);
  }
  const db = drizzle(new Proxy(client, {
    get(target, key) {
      return key === "query" ? query : Reflect.get(target, key);
    },
  }));

  let open = true;
  let cancelled = false;
  let tail = Promise.resolve();
  function checkOpen() {
    if (!open) throw new Error("RLS transaction is closed");
  }

  // Queue even overlapping calls. A failed read stops the queue and must
  // reach tx's rollback path even if the callback dropped the promise.
  function serial<T>(read: () => Promise<T>) {
    checkOpen();
    const result = tail.then(() => {
      if (cancelled) throw new Error("RLS read cancelled");
      return read();
    }).catch((error: unknown) => {
      if (error instanceof DrizzleQueryError) throw error.cause ?? new Error("Drizzle read failed");
      throw error;
    });
    tail = result.then(() => undefined);
    void tail.catch(() => {}); // Observed by close(), including on callback failure.
    return result;
  }

  // Do not leak Drizzle's builder, session, prepare() or an unguarded then().
  function selection<T>(read: () => Promise<T>) {
    const execute = () => serial(read);
    const then: Promise<T>["then"] = (resolve, reject) => execute().then(resolve, reject);
    return { execute, then };
  }

  function select<Fields extends SelectedFields | undefined = undefined>(fields?: Fields) {
    checkOpen();
    return {
      from<Table extends PgTable>(table: Table) {
        checkOpen();
        const columns = (fields ?? getTableColumns(table)) as Fields extends undefined ? Table["_"]["columns"] : Fields;
        const read = (predicate?: SQL) => db.select(columns).from<PgTable>(table).where(predicate).execute();
        return {
          ...selection(() => read()),
          where(predicate: SQL) {
            checkOpen();
            return selection(() => read(predicate));
          },
        };
      },
    };
  }

  function execute<Row extends Record<string, unknown> = Record<string, unknown>>(statement: SQL) {
    checkOpen();
    if (!(statement instanceof SQL)) throw new TypeError("Expected tagged SQL");
    return serial(async () => {
      const { rows } = await db.execute<Row>(statement);
      return { rows };
    });
  }

  return {
    tx: { select, execute },
    close(cancelPending = false) {
      open = false;
      cancelled = cancelPending;
      return tail;
    },
  };
}

export type RlsTx = ReturnType<typeof bindRead>["tx"];

function assertMaterialized(value: unknown, seen = new Set<object>()) {
  if (typeof value === "function") throw guardError("Return only materialized data from withRls", "unmaterialized_result");
  if (!value || typeof value !== "object" || seen.has(value)) return;
  if (value instanceof Date || ArrayBuffer.isView(value)) return;
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) {
    throw guardError("Return only materialized data from withRls", "unmaterialized_result");
  }
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!field || !("value" in field)) throw guardError("Deferred properties are disabled", "unmaterialized_result");
    assertMaterialized(field.value, seen);
  }
}

/** Caller supplies a verified session and scopes reads to its org.
 * Like tx, callers must guard with a literal permission key via guardEffectiveSession
 * or requireEffectivePerm and check native-role feature permission.
 * `key` is also passed to withEffectiveAuthority for custom roles.
 */
export async function withRls<T>(session: Session, key: PermKey, run: (tx: RlsTx) => Promise<T>): Promise<T> {
  if (!session?.userId || !session.sessionId) throw new FlowError("errors.forbidden");
  if (insideRls.getStore()) throw new Error("Nested withRls is disabled");
  return insideRls.run(true, () => txForSession(session, client =>
    withEffectiveAuthority(client, session, key, async () => {
      const scope = bindRead(client);
      let result: T;
      try {
        result = await run(scope.tx);
      } catch (error) {
        // Cancel queued reads and drain active work before rollback, preserving the caller's error.
        await scope.close(true).catch(() => {});
        throw error;
      }
      await scope.close();
      assertMaterialized(result);
      return result;
    }), { isolation: "repeatable read", readOnly: true }));
}
