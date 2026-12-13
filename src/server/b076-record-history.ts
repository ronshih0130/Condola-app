import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { maskAuditText } from "./audit-read";
import { brandV3ReadForOrg } from "./brand-v3";
import { svc } from "./db";
import { FlowError, logServerError } from "./errors";
import { can, type PermKey } from "./perms";
import { isUuid } from "./repair-rules";
import type { OrgRole, Session } from "./types";

/**
 * B-076 S3 (BR3-DEP record-visibility history reader, 看紀錄; MGT-136-AC1, AC3, AC4, AC5), per design note r2
 * (hub 20-build/receipts/b076-b079/design-note-r2.md) and Ron 2026-11-22 decision 2 (hub DECISIONS a3872ee):
 *  - payment history: admin, manager and accountant (read-only; no lease documents, no personal details);
 *  - lease history: admin and manager only.
 * The service-only gateway app.b076_record_history (20261122100000) repeats every admission itself (env/live tuple,
 * session = auth.uid(), active and not B-056-paused, effective keys via public.b017_resolve, brand_v3 + record_history,
 * the record in this org). This module adds the flag predicate, the B-017 effective-permission wrap, strict parsing
 * and the staff reason mask. Payment accountant projections carry no reason; invoice accountant projections keep the masked staff reason. No UI in this slice; nothing is sent.
 */
export const RECORD_HISTORY_FLAG = "record_history";
export const RECORD_HISTORY_PAGE = 25;
export type RecordHistoryKind = "payment" | "lease" | "invoice";
export type RecordHistoryProjection = "staff" | "accountant";
export type RecordHistoryChange = { field: string; from: string | null; to: string | null };
export type RecordHistoryRow = {
  id: string; occurredAt: string; at: string; table: string; action: "insert" | "update" | "delete"; event: string | null;
  actorKind: "staff" | "tenant" | "other" | "system"; actorRole: OrgRole | null; actorName: string | null;
  changes: RecordHistoryChange[]; other: boolean;
  /** Staff and invoice projections: the masked reason, or "" when none is worth showing. */
  reason?: string;
};
export type RecordHistory =
  | { state: "off" | "forbidden" | "unavailable" }
  | { state: "ready"; kind: RecordHistoryKind; projection: RecordHistoryProjection; currency: string; rows: RecordHistoryRow[]; next: string | null };
type Deps = { enabled?: (orgId: string) => Promise<boolean>; transaction?: typeof svc };

/** The gateway's allowlist, by kind and value shape. Anything else in `changes` is a parse failure. */
export const RECORD_HISTORY_FIELDS: Readonly<Record<RecordHistoryKind, Readonly<Record<string, "status" | "money" | "date" | "day" | "enum" | "last5" | "text">>>> = {
  payment: {
    "payments.status": "status", "payments.amount_minor": "money", "payments.paid_on": "date", "payments.method": "enum",
    // MGT-136-AC4 as amended (hub #67 efaba6c): the accountant sees the last five and the reference, never the screenshot.
    "payments.payer_account_last5": "last5", "payments.reference": "text",
    "payment_allocations.amount_minor": "money",
  },
  invoice: { "invoices.status": "status", "invoices.total_minor": "money", "invoices.paid_minor": "money", "invoices.due_date": "date" },
  lease: {
    "leases.status": "status", "leases.rent_amount_minor": "money", "leases.deposit_amount_minor": "money",
    "leases.start_date": "date", "leases.end_date": "date", "leases.due_day": "day",
    "lease_charges.start_date": "date", "lease_charges.end_date": "date", "lease_parties.role": "enum", "lease_signatures.status": "status",
  },
};
const TABLES: Readonly<Record<RecordHistoryKind, readonly string[]>> = {
  payment: ["payments", "payment_allocations"],
  invoice: ["invoices"],
  lease: ["leases", "lease_parties", "lease_charges", "lease_signatures"],
};
const SHAPES = {
  status: /^[a-z_]{1,40}$/, enum: /^[a-z_]{1,40}$/, money: /^-?[0-9]{1,18}$/, day: /^[0-9]{1,2}$/,
  date: /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/, last5: /^[0-9]{5}$/,
  text: /^[^\u0000-\u001f\u007f]{0,200}$/,
} as const;
const STAFF_KEYS = ["action", "actorKind", "actorName", "actorRole", "at", "changes", "event", "id", "occurredAt", "other", "reason", "table"];
const ACCOUNTANT_KEYS = STAFF_KEYS.filter(key => key !== "reason");
const ROLES: readonly string[] = ["admin", "manager", "accountant", "maintenance"];
const BIGINT_MAX = BigInt("9223372036854775807");
const str = (value: unknown): value is string => typeof value === "string";
const id = (value: unknown): value is string => str(value) && /^[1-9][0-9]{0,18}$/.test(value) && BigInt(value) <= BIGINT_MAX;

/** `?after=` is an audit row id (a positive signed bigint); anything else reads the first page. */
export function parseRecordHistoryAfter(raw: unknown): string | undefined {
  return id(raw) ? raw : undefined;
}

/** The gateway's predicate (brand_v3 org override + item org override + platform enabled + allowlist). Throws on failure. */
export async function recordHistoryFlagOn(orgId: string): Promise<boolean> {
  if (!isUuid(orgId)) return false;
  return svc(null, async client => (await client.query<{ on: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key='record_history'
       WHERE o.id=$1 AND o.feature_flags->'brand_v3'='true'::jsonb AND o.feature_flags->'record_history'='true'::jsonb
         AND f.value->'enabled'='true'::jsonb AND jsonb_typeof(f.value->'allowed_org_ids')='array'
         AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)) AS on`, [orgId])).rows[0]?.on === true);
}

/** Readers: effective brand_v3 (PR-008 a) and the item flag. Any lookup failure is OFF. */
export async function recordHistoryEnabledForOrg(orgId: string | null | undefined, deps: {
  v3?: (orgId: string) => Promise<boolean>; item?: (orgId: string) => Promise<boolean>;
} = {}): Promise<boolean> {
  if (!orgId || !isUuid(orgId)) return false;
  try {
    return (await (deps.v3 ?? brandV3ReadForOrg)(orgId)) === true && (await (deps.item ?? recordHistoryFlagOn)(orgId)) === true;
  } catch {
    return false;
  }
}

/** The staff reason as the company log shows it (audit-read.ts presentAudit): masked, redundant codes dropped. */
function staffReason(raw: string | null, action: string, event: string | null) {
  const text = raw ?? "";
  const masked = maskAuditText(text === event || text === action ? "" : text);
  return masked.text.replace(/•/g, "").trim() ? masked.text : "";
}

/** Strict: the exact key set of the expected projection, the kind's tables and fields, value shapes. Throws otherwise. */
export function parseRecordHistory(value: unknown, kind: RecordHistoryKind, projection: RecordHistoryProjection) {
  if (value === null || value === undefined) return null;
  const v = value as Record<string, unknown>;
  if (!v || typeof v !== "object" || v.kind !== kind || v.projection !== projection || !str(v.currency) || !/^[A-Z]{3}$/.test(v.currency)
    || !Array.isArray(v.rows) || !(v.next === null || id(v.next)) || Object.keys(v).length !== 5) throw new Error("Invalid record history");
  const hasReason = projection === "staff" || kind === "invoice";
  const keys = hasReason ? STAFF_KEYS : ACCOUNTANT_KEYS;
  const fields = RECORD_HISTORY_FIELDS[kind];
  const rows = (v.rows as Record<string, unknown>[]).map((row): RecordHistoryRow => {
    if (!row || typeof row !== "object" || JSON.stringify(Object.keys(row).sort()) !== JSON.stringify(keys)
      || !id(row.id) || !str(row.occurredAt) || !Number.isFinite(Date.parse(row.occurredAt))
      || !str(row.at) || !/^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}$/.test(row.at)
      || !str(row.table) || !TABLES[kind].includes(row.table)
      || !["insert", "update", "delete"].includes(row.action as string)
      || !(row.event === null || (str(row.event) && /^[a-z0-9_]{1,64}$/.test(row.event)))
      || !["staff", "tenant", "other", "system"].includes(row.actorKind as string)
      || !(row.actorRole === null || (row.actorKind === "staff" && ROLES.includes(row.actorRole as string)))
      || !(row.actorName === null || (str(row.actorName) && (row.actorKind === "staff" || row.actorKind === "tenant")))
      || typeof row.other !== "boolean" || !Array.isArray(row.changes)
      || (hasReason && !(row.reason === null || str(row.reason)))) throw new Error("Invalid record history row");
    const changes = (row.changes as Record<string, unknown>[]).map(change => {
      const shape = change && typeof change === "object" && str(change.field) ? fields[change.field] : undefined;
      if (!shape || Object.keys(change).length !== 3 || !(change.field as string).startsWith(`${row.table}.`)
        || ![change.from, change.to].every(x => x === null || (str(x) && SHAPES[shape].test(x)))) throw new Error("Invalid record history change");
      return { field: change.field as string, from: change.from as string | null, to: change.to as string | null };
    });
    const base = {
      id: row.id as string, occurredAt: row.occurredAt as string, at: row.at as string, table: row.table as string,
      action: row.action as RecordHistoryRow["action"], event: row.event as string | null,
      actorKind: row.actorKind as RecordHistoryRow["actorKind"], actorRole: row.actorRole as OrgRole | null,
      actorName: row.actorName === null ? null : maskAuditText(row.actorName as string).text || null,
      changes, other: row.other as boolean,
    };
    return hasReason ? { ...base, reason: staffReason(row.reason as string | null, base.action, base.event) } : base;
  });
  return { kind, projection, currency: v.currency as string, rows, next: v.next as string | null };
}

function admissible(session: Session) {
  return session.kind === "staff" && !session.needsSandbox && isUuid(session.orgId) && isUuid(session.liveOrgId)
    && isUuid(session.sessionId) && ["live", "sandbox"].includes(session.environment);
}
function sqlDenied(error: unknown): boolean {
  const e = error as { code?: unknown; cause?: { code?: unknown } } | null;
  return e?.code === "42501" || e?.cause?.code === "42501";
}

/** One admitted snapshot through the gateway. The caller has already applied the B-017 guard for `key`. */
async function readHistory(session: Session, kind: RecordHistoryKind, key: PermKey, recordId: string, after: string | undefined, deps: Deps): Promise<RecordHistory> {
  const native = session.customRole?.nativeRole ?? session.role;
  const roles = kind === "lease" ? ["admin", "manager"] : ["admin", "manager", "accountant"];
  if (!admissible(session) || !native || !roles.includes(native) || !can(session, key) || !isUuid(recordId)) return { state: "forbidden" };
  const projection: RecordHistoryProjection = native === "admin" || native === "manager" ? "staff" : "accountant";
  const cursor = after === undefined ? null : parseRecordHistoryAfter(after) ?? null;
  const value = await (deps.transaction ?? svc)(session.userId, async client => withEffectiveAuthority(client, session, key, async () => {
    await client.query("SET LOCAL statement_timeout = '2s'");
    await client.query("SET LOCAL lock_timeout = '1s'");
    await client.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)", [session.orgId, session.environment]);
    const row = (await client.query<{ result: unknown }>(
      "SELECT app.b076_record_history($1::uuid,$2::uuid,$3::text,$4::uuid,$5::text,$6::uuid,$7::bigint,$8::integer) AS result",
      [session.orgId, session.liveOrgId, session.environment, session.sessionId, kind, recordId, cursor, RECORD_HISTORY_PAGE],
    )).rows[0];
    if (!row) throw new Error("Missing record history snapshot");
    return row.result;
  }), { isolation: "repeatable read" });
  const parsed = parseRecordHistory(value, kind, projection);
  return parsed ? { state: "ready", ...parsed } : { state: "off" };
}

function failed(error: unknown, tag: string): RecordHistory {
  if (sqlDenied(error) || (error instanceof FlowError && error.key === "errors.forbidden")) return { state: "forbidden" };
  logServerError(tag, error);
  return { state: "unavailable" };
}

/** MGT-136-AC1/AC3 payment 看紀錄: admin, manager (staff projection) and accountant (no reason, no personal details). */
export async function paymentRecordHistory(input: Session, paymentId: string, options: { after?: string } = {}, deps: Deps = {}): Promise<RecordHistory> {
  try {
    if (!(await (deps.enabled ?? recordHistoryEnabledForOrg)(input.orgId))) return { state: "off" };
    const session = await guardEffectiveSession(input, "stmt.view");
    return await readHistory(session, "payment", "stmt.view", paymentId, options.after, deps);
  } catch (error) {
    return failed(error, "b076_payment_history");
  }
}

/** MGT-136-AC1/AC3 lease 看紀錄: admin and manager only; the accountant is 403 (decision 2). */
export async function leaseRecordHistory(input: Session, leaseId: string, options: { after?: string } = {}, deps: Deps = {}): Promise<RecordHistory> {
  try {
    if (!(await (deps.enabled ?? recordHistoryEnabledForOrg)(input.orgId))) return { state: "off" };
    const session = await guardEffectiveSession(input, "props.view");
    return await readHistory(session, "lease", "props.view", leaseId, options.after, deps);
  } catch (error) {
    return failed(error, "b076_lease_history");
  }
}

/** MGT-136-AC1 (hub #336): the gateway alone decides full_bill_v1 + brand_v3 (NULL is OFF). */
export async function invoiceRecordHistory(input: Session, invoiceId: string, options: { after?: string } = {}, deps: Deps = {}): Promise<RecordHistory> {
  try {
    const session = await guardEffectiveSession(input, "stmt.view");
    return await readHistory(session, "invoice", "stmt.view", invoiceId, options.after, deps);
  } catch (error) {
    return failed(error, "j32_bill_history");
  }
}

/** One batch for the visible invoice IDs. Fail closed without disrupting the money page. */
export async function billHistoryMarks(input: Session, invoiceIds: readonly string[], deps: Deps = {}): Promise<Set<string>> {
  try {
    if (!invoiceIds.length) return new Set();
    if (invoiceIds.length > 500 || !invoiceIds.every(isUuid)) throw new Error("Invalid bill history IDs");
    const session = await guardEffectiveSession(input, "stmt.view");
    const native = session.customRole?.nativeRole ?? session.role;
    if (!admissible(session) || !native || !["admin", "manager", "accountant"].includes(native) || !can(session, "stmt.view")) return new Set();
    const ids = [...new Set(invoiceIds.map(id => id.toLowerCase()))];
    const result = await (deps.transaction ?? svc)(session.userId, async client => withEffectiveAuthority(client, session, "stmt.view", async () => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      await client.query("SET LOCAL lock_timeout = '1s'");
      await client.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)", [session.orgId, session.environment]);
      const row = (await client.query<{ result: unknown }>(
        "SELECT app.j32_bill_history_marks($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid[]) AS result",
        [session.orgId, session.liveOrgId, session.environment, session.sessionId, ids])).rows[0];
      if (!row) throw new Error("Missing bill history marks");
      return row.result;
    }), { isolation: "repeatable read" });
    if (result === null) return new Set();
    const requested = new Set(ids);
    if (!Array.isArray(result) || !result.every(id => typeof id === "string" && requested.has(id))) throw new Error("Invalid bill history marks");
    return new Set(result as string[]);
  } catch (error) {
    logServerError("j32_bill_history_marks", error);
    return new Set();
  }
}
