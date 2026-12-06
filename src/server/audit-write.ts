import { maskAuditText } from "./audit-read";
import { query, withClient, admitTenant, requestSessionTokenHash, assertProjectedTenantPersona, type TxScope } from "./db";
import { tenantExecutionSession } from "./tenant-execution";
import { requestTenantIdentity } from "./request-identity";
import { FlowError } from "./errors";
import type { Session } from "./types";

type OrgPin = { orgId: string; environment: "live" | "sandbox" };

export type Sql = {
  query: (sql: string, params?: unknown[]) => Promise<unknown>;
};

export type AuditScope = {
  orgId: string | null;
  actorUserId: string | null;
  actorRole: string;
  kind?: Session["kind"];
  sessionId?: string;
  tenantPersonaContactId?: string;
  bearerHash?: string;
};

export type AuditEntry = {
  table: string;
  rowId: string;
  action: string; // domain action stored on audit_log.action; row is always INSERT
  eventType: string;
  newRow?: Record<string, unknown>;
  reason?: string;
  requestId?: string | null;
};

export function auditScope(
  session: Pick<Session, "userId" | "role" | "kind"> & Partial<Pick<Session, "sessionId" | "tenantPersonaContactId">>,
  scopeFromRequireOrgScope: OrgPin,
): AuditScope {
  return {
    orgId: scopeFromRequireOrgScope.orgId,
    actorUserId: session.userId,
    actorRole: session.role ?? session.kind,
    ...(session.kind === "tenant" ? { kind: session.kind, tenantPersonaContactId: session.tenantPersonaContactId } : {}),
  };
}

export function svcAuditScope(scope: AuditScope): AuditScope {
  return {
    ...scope,
    orgId: scope.orgId,
    actorUserId: scope.actorUserId,
    actorRole: scope.actorRole,
  };
}

const SECRET_KEYS = /token|secret|password|encrypt|storage|code_hash|token_hash/i;

/** Same UUID shape audit-read uses for identifiers; only exact UUID scalars stay raw. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function maskScalarText(text: string): { text: string; masked: boolean } {
  return maskAuditText(text);
}

/** Numbers drop leading zeros; restore common TW mobile shapes before pattern masking. */
function sanitizeNumericScalar(value: number | bigint): unknown {
  const text = String(value);
  let result = maskScalarText(text);
  if (result.masked) return result.text;
  if (/^9\d{8}$/.test(text)) {
    result = maskScalarText(`0${text}`);
    if (result.masked) return result.text;
  }
  if (/^8869\d{8}$/.test(text)) {
    result = maskScalarText(`0${text.slice(3)}`);
    if (result.masked) return result.text;
  }
  return value;
}

function sanitizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([column]) => !SECRET_KEYS.test(column))
        .map(([column, item]) => [column, sanitizeValue(item)]),
    );
  }
  if (typeof value === "string") {
    return UUID.test(value) ? value : maskScalarText(value).text;
  }
  if (typeof value === "number" || typeof value === "bigint") {
    return sanitizeNumericScalar(value);
  }
  return value;
}

export function sanitizeAuditPayload(
  newRow?: Record<string, unknown>,
  reason?: string,
): { newRow: Record<string, unknown> | undefined; reason: string | undefined } {
  return {
    newRow: newRow === undefined
      ? undefined
      : sanitizeValue(newRow) as Record<string, unknown>,
    reason: reason === undefined ? undefined : maskAuditText(reason).text,
  };
}

// PROP-09 may use deposit_settlement_* event_type; no amount schema here.
/** DR-1: whether this actor's audit is written as the dual-role tenant persona (see recordAudit). */
export async function auditPersonaActive(userId: string): Promise<boolean> {
  return !!(tenantExecutionSession(userId)?.tenantPersonaContactId ?? (await requestTenantIdentity(userId))?.tenantPersonaContactId);
}

export async function recordAudit(
  scope: AuditScope,
  entry: AuditEntry,
  client?: Sql,
): Promise<void> {
  // DR-1 / q9 R4/R6: a dual-role persona audit needs the same verified persona as tx/svc. Intent alone,
  // or a tenant-only actor, keeps the legacy write (the audit INSERT reads no tenant or staff data).
  const carried = scope.actorUserId ? tenantExecutionSession(scope.actorUserId) : undefined;
  const tenant = scope.actorUserId ? await requestTenantIdentity(scope.actorUserId) : null;
  const persona = scope.tenantPersonaContactId ?? carried?.tenantPersonaContactId ?? tenant?.tenantPersonaContactId;
  const personaOrg = scope.tenantPersonaContactId ? scope.orgId : carried?.tenantPersonaContactId ? carried.orgId : tenant?.orgId;
  if (persona && (!scope.actorUserId || !scope.orgId || personaOrg !== scope.orgId)) throw new FlowError("errors.forbidden");
  const payload = sanitizeAuditPayload(entry.newRow, entry.reason);
  const sql = `INSERT INTO audit_log
    (org_id, actor_user_id, actor_role, table_name, row_id, action,
     event_type, new_row, reason, request_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)`;
  const params = [
    scope.orgId,
    scope.actorUserId,
    persona ? "tenant" : scope.actorRole,
    entry.table,
    entry.rowId,
    entry.action,
    entry.eventType,
    payload.newRow === undefined ? null : JSON.stringify(payload.newRow),
    payload.reason ?? null,
    entry.requestId ?? null,
  ];
  if (client) {
    if (persona) await assertProjectedTenantPersona(client as never, { userId: scope.actorUserId!, orgId: scope.orgId!, tenantPersonaContactId: persona });
    await client.query(sql, params);
  } else if (persona) {
    // A bounded operation: persona admission and exactly this audit INSERT share one transaction.
    // No privileged caller callback or business query is exposed.
    const pin: TxScope = { orgId: scope.orgId!, kind: "tenant", tenantPersonaContactId: persona };
    await withClient(async c => {
      await c.query("BEGIN");
      try {
        await c.query("SELECT set_config('request.jwt.claim.sub',$1,true)", [scope.actorUserId]);
        if (await admitTenant(c, scope.actorUserId!, pin, scope.bearerHash ?? await requestSessionTokenHash()) !== "persona") throw new FlowError("errors.forbidden");
        await c.query(sql, params);
        await c.query("COMMIT");
      } catch (error) { await c.query("ROLLBACK"); throw error; }
    });
  } else await query(sql, params);
}
