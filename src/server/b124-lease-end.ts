import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { brandV3EnabledForOrg } from "./brand-v3";
import { svc } from "./db";
import { FlowError, logServerError } from "./errors";
import { can } from "./perms";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

/**
 * B-124 S2a (LPQ-50): lease-end unpaid bills on the money page. MGT-157-AC1…AC10 (Ron 2026-11-21 22:17 PST
 * 「Approve」; 2026-11-22 「All a」). The writer and the 看紀錄 reader are service-only SQL gateways
 * (20261121210000_b124_s2_bill_stop.sql) that repeat every admission themselves; this module adds the item flag,
 * the effective-permission gate (leases.edit = admin + manager; custom roles only narrow) and strict parsing.
 * Nothing here sends anything, and nothing posts to the ledger.
 */

/**
 * Ron's pending product answers (design note r2 OQ-1, OQ-2, OQ-3, OQ-16, OQ-25, OQ-26), each built to its documented
 * default. One place per answer, so an answer is a small change:
 *  - ledgerPosting (OQ-1): "none". The writer posts nothing (SQL app.b124_stop_bill; there is no ledger call to remove).
 *  - voidRequiresUnpaid (OQ-2): true. SQL app.b124_stop_bill, the line marked `B-124 DEFAULT (OQ-2)`; the money page
 *    mirrors it in `can_void` (b3-money-month.ts, `B124_STOP_TARGETS_SQL`).
 *  - stopUnit (OQ-3): "row". One lease × billing month per stop (the SQL signature takes p_lease and p_month).
 *  - depositSettles (OQ-16): false. Nothing changes an invoice automatically (MGT-157-AC5); S2b is not built.
 *  - ownerWrittenOff (OQ-25): "exclude". The owner readers' counted patch in the migration (`B-124 DEFAULT (OQ-25)`).
 *  - paidPlusStopped (OQ-26): "chip". `moneyStopPresentation` below.
 */
export const B124_DEFAULTS = {
  ledgerPosting: "none",
  voidRequiresUnpaid: true,
  stopUnit: "row",
  depositSettles: false,
  ownerWrittenOff: "exclude",
  paidPlusStopped: "chip",
} as const;

export const B124_FLAG = "lease_end_invoices";
export const STOP_REASON_MAX = 500;
export type StopKind = "void" | "written_off";
export const STOP_KINDS: readonly StopKind[] = ["void", "written_off"];

const str = (value: unknown): value is string => typeof value === "string";
const uuid = (value: unknown): value is string => str(value) && isUuid(value);
const MONTH = /^(?!0000)\d{4}-(0[1-9]|1[0-2])$/;

/** The SQL gateways' predicate (brand_v3 org override + item org override + platform enabled + allowlist). Throws on failure. */
export async function leaseEndFlagOn(orgId: string): Promise<boolean> {
  if (!uuid(orgId)) return false;
  return svc(null, async client => (await client.query<{ on: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM public.organizations o JOIN public.platform_settings f ON f.key='lease_end_invoices'
       WHERE o.id=$1 AND o.feature_flags->'brand_v3'='true'::jsonb AND o.feature_flags->'lease_end_invoices'='true'::jsonb
         AND f.value->'enabled'='true'::jsonb AND jsonb_typeof(f.value->'allowed_org_ids')='array'
         AND f.value->'allowed_org_ids' @> jsonb_build_array(o.id::text)) AS on`, [orgId])).rows[0]?.on === true);
}

/** Pages, readers and the action: effective brand_v3 (PR-008 a) and the item flag. A lookup failure is OFF. */
export async function leaseEndEnabledForOrg(orgId: string | null | undefined, deps: {
  v3?: (orgId: string) => Promise<boolean>; item?: (orgId: string) => Promise<boolean>;
} = {}): Promise<boolean> {
  if (!orgId) return false;
  try {
    return (await (deps.v3 ?? brandV3EnabledForOrg)(orgId)) === true && (await (deps.item ?? leaseEndFlagOn)(orgId)) === true;
  } catch {
    return false;
  }
}

/** Native admin or manager with effective leases.edit (MGT-157-AC4). Display only; the gateway decides. */
export function canStopBills(session: Session): boolean {
  const native = session.customRole?.nativeRole ?? session.role;
  return session.kind === "staff" && (native === "admin" || native === "manager") && can(session, "leases.edit");
}
/** 看紀錄 readers: admin, manager, accountant (R11-STOPPED-ROW). */
export function canReadStops(session: Session): boolean {
  const native = session.customRole?.nativeRole ?? session.role;
  return session.kind === "staff" && (native === "admin" || native === "manager" || native === "accountant");
}

export type StopInput = { leaseId: string; month: string; kind: StopKind; reason: string; requestId: string };
export type StopResult =
  | { ok: true; status: "stopped" | "already"; replayed: boolean }
  | { ok: false; reason: "off" | "forbidden" | "invalid" | "ineligible" | "retry"; code?: string };

export function parseStopInput(value: unknown): StopInput | null {
  const v = value as Record<string, unknown> | null;
  if (!v || typeof v !== "object") return null;
  const reason = str(v.reason) ? v.reason.trim() : "";
  if (!uuid(v.leaseId) || !str(v.month) || !MONTH.test(v.month) || !STOP_KINDS.includes(v.kind as StopKind)
    || !uuid(v.requestId) || reason.length < 1 || [...reason].length > STOP_REASON_MAX) return null;
  return { leaseId: v.leaseId, month: v.month, kind: v.kind as StopKind, reason, requestId: v.requestId };
}

function sqlDenied(error: unknown): boolean {
  const e = error as { code?: unknown; cause?: { code?: unknown } } | null;
  return e?.code === "42501" || e?.cause?.code === "42501";
}
const denied = (error: unknown) => sqlDenied(error) || (error instanceof FlowError && error.key === "errors.forbidden");

type Deps = { enabled?: (orgId: string) => Promise<boolean>; transaction?: typeof svc };

function admissible(session: Session) {
  return session.kind === "staff" && uuid(session.orgId) && uuid(session.liveOrgId) && uuid(session.sessionId)
    && ["live", "sandbox"].includes(session.environment);
}

/**
 * MGT-157-AC8 「不再收這筆」. The flag is decided before the input is looked at (AGENTS §7): OFF answers `off` and
 * reads nothing. A reused request id with another payload, and every denial, answer `forbidden` (42501).
 */
export async function stopLeaseEndBill(input: Session, raw: unknown, deps: Deps = {}): Promise<StopResult> {
  try {
    if (!(await (deps.enabled ?? leaseEndEnabledForOrg)(input.orgId))) return { ok: false, reason: "off" };
    const session = await guardEffectiveSession(input, "leases.edit");
    if (!admissible(session) || !canStopBills(session)) return { ok: false, reason: "forbidden" };
    const stop = parseStopInput(raw);
    if (!stop) return { ok: false, reason: "invalid" };
    const result = await (deps.transaction ?? svc)(session.userId, async client => withEffectiveAuthority(client, session, "leases.edit", async () => {
      await client.query("SET LOCAL statement_timeout = '5s'");
      await client.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)", [session.orgId, session.environment]);
      const row = (await client.query<{ result: unknown }>(
        "SELECT app.b124_stop_bill($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::uuid,$7::date,$8::text,$9::text) AS result",
        [session.orgId, session.liveOrgId, session.environment, session.sessionId, stop.requestId, stop.leaseId,
          `${stop.month}-01`, stop.kind, stop.reason])).rows[0];
      return row?.result as Record<string, unknown> | null | undefined;
    }));
    const status = result?.status;
    if (status === "stopped" || status === "already") return { ok: true, status, replayed: result?.replayed === true };
    if (status === "disabled") return { ok: false, reason: "off" };
    if (status === "invalid") return { ok: false, reason: "invalid" };
    if (status === "ineligible") return { ok: false, reason: "ineligible", code: str(result?.code) ? result.code : undefined };
    throw new Error("Unexpected stop result");
  } catch (error) {
    if (denied(error)) return { ok: false, reason: "forbidden" };
    logServerError("b124_stop_bill", error);
    return { ok: false, reason: "retry" };
  }
}

export type StopCharge = "rent" | "utility" | "bill";
export type StopLine = { kind: StopKind; reason: string; amountMinor: string; currency: string; month: string; charge: StopCharge; actor: string; at: string };
export type StopHistory = { state: "off" | "forbidden" | "unavailable" } | { state: "ready"; lines: StopLine[] };

export function parseStopHistory(value: unknown): StopLine[] {
  if (!Array.isArray(value)) throw new Error("Invalid stop history");
  const keys = ["actor", "amountMinor", "at", "charge", "currency", "kind", "month", "reason"];
  return value.map(item => {
    const r = item as Record<string, unknown>;
    if (!r || typeof r !== "object" || Object.keys(r).sort().join() !== keys.join() || !STOP_KINDS.includes(r.kind as StopKind)
      || !str(r.reason) || !str(r.amountMinor) || !/^[1-9][0-9]{0,18}$/.test(r.amountMinor) || !str(r.currency) || !/^[A-Z]{3}$/.test(r.currency)
      || !str(r.month) || !MONTH.test(r.month) || !["rent", "utility", "bill"].includes(r.charge as string) || !str(r.actor)
      || !str(r.at) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(r.at)) throw new Error("Invalid stop line");
    return r as unknown as StopLine;
  });
}

/** 看紀錄 for one lease × month (R11-STOPPED-ROW). The reason is returned to admin, manager and accountant only. */
export async function stopHistory(input: Session, leaseId: string, month: string, deps: Deps = {}): Promise<StopHistory> {
  try {
    if (!(await (deps.enabled ?? leaseEndEnabledForOrg)(input.orgId))) return { state: "off" };
    const session = await guardEffectiveSession(input, "stmt.view");
    if (!admissible(session) || !canReadStops(session) || !can(session, "stmt.view")) return { state: "forbidden" };
    if (!uuid(leaseId) || !MONTH.test(month)) return { state: "ready", lines: [] };
    const value = await (deps.transaction ?? svc)(session.userId, async client => withEffectiveAuthority(client, session, "stmt.view", async () => {
      await client.query("SET LOCAL statement_timeout = '2s'");
      await client.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)", [session.orgId, session.environment]);
      return (await client.query<{ result: unknown }>(
        "SELECT app.b124_stop_history($1::uuid,$2::uuid,$3::text,$4::uuid,$5::uuid,$6::date) AS result",
        [session.orgId, session.liveOrgId, session.environment, session.sessionId, leaseId, `${month}-01`])).rows[0]?.result;
    }));
    if (value === null || value === undefined) return { state: "off" };
    return { state: "ready", lines: parseStopHistory(value) };
  } catch (error) {
    if (denied(error)) return { state: "forbidden" };
    logServerError("b124_stop_history", error);
    return { state: "unavailable" };
  }
}

/** The row facts the money page adds under the flag (b3-money-month.ts). */
export type MoneyLeaseEnd = {
  ended: boolean; endDate: string | null;
  stop: { count: number; amountMinor: string; kind: StopKind } | null;
  canStop: boolean; canVoid: boolean;
  /** False for a month whose every bill was stopped: shown in 全部, never counted (R11-STOPPED-ROW). */
  counted: boolean;
};

/**
 * R11-PAY-LEASEEND / R11-STOPPED-ROW presentation (design note r2 §3.2 case table).
 *  - status "stop": the stop label is the status (every bill of the month stopped).
 *  - status "leaseEnd": 「已退租・待收」 replaces the due-state text (collectible bill on a lease-ended lease).
 *  - status "keep": today's status text.
 *  - chip: the stop label beside the status when the month also holds a paid or collectible bill (OQ-26 default).
 */
export function moneyStopPresentation(status: string, leaseEnd: MoneyLeaseEnd | undefined): {
  status: "stop" | "leaseEnd" | "keep"; chip: StopKind | null; history: boolean;
} {
  if (!leaseEnd) return { status: "keep", chip: null, history: false };
  const stop = leaseEnd.stop?.kind ?? null;
  if (!leaseEnd.counted) return { status: "stop", chip: null, history: stop !== null };
  const collectible = status !== "paid" && status !== "reported";
  return { status: leaseEnd.ended && collectible ? "leaseEnd" : "keep", chip: stop, history: stop !== null };
}

/**
 * The legacy lease page's 帳單 tab (MGT-157-AC7: "legacy pages where those still render"): whether this lease is
 * lease-ended and still owes, as the signed-in staff member (RLS). Only read while the flag is ON; a failure is "no".
 */
export async function leaseEndOwing(input: Session, leaseId: string, deps: Deps & { read?: typeof import("./db").tx } = {}): Promise<boolean> {
  try {
    if (!uuid(leaseId) || !(await (deps.enabled ?? leaseEndEnabledForOrg)(input.orgId))) return false;
    const session = await guardEffectiveSession(input, "stmt.view");
    if (session.kind !== "staff" || !can(session, "stmt.view")) return false;
    const { tx } = await import("./db");
    return await (deps.read ?? tx)(session.userId, async client => (await client.query<{ owing: boolean }>(
      `SELECT app.b124_lease_ended(l.status::text, l.terminated_on, l.moved_out_on, (clock_timestamp() AT TIME ZONE o.timezone)::date)
          AND EXISTS (SELECT 1 FROM invoices i WHERE i.org_id = l.org_id AND i.lease_id = l.id
            AND i.status IN ('open','partially_paid') AND i.balance_minor > 0) AS owing
         FROM leases l JOIN organizations o ON o.id = l.org_id WHERE l.id = $1 AND l.org_id = $2`,
      [leaseId, session.orgId])).rows[0]?.owing === true, { orgId: session.orgId, environment: session.environment }, { readOnly: true });
  } catch (error) {
    logServerError("b124_lease_end_owing", error);
    return false;
  }
}
