import { heldLeases } from "./held-leases";
import { guardEffectiveSession } from "./b017-custom-role-governance";
import { DAILY_OPS_FLAG_SQL } from "./b057-daily-ops-flags";
import { validBillMonth } from "./b169-paths";
import { svc } from "./db";
import { FlowError, logServerError } from "./errors";
import { can } from "./perms";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

/**
 * J3 step 2 S1 UI (MGT-169-AC6 amended; R36-BILL-FULL, R36-BILL-FULL-390): the complete 帳單預覽, read only. Every number
 * comes from the one planner (app.j32_full_bill_plan) through the service-only gateway app.j32_full_bill_preview, which
 * rechecks the session, P-ADM/P-ACC with stmt.generate, and billing_previews AND full_bill_v1. This module only reads and
 * shapes; it never computes an amount. A missing amount is never NT$0: an unreadable amount makes the page a read failure.
 * The ready digest is passed unchanged to the S2 writer.
 */
export * from "./j32-full-bill-view";
import { PART_KINDS, type PartKind, type PartState, type FullBillPart, type FullBillRow, type FullBillPreview } from "./j32-full-bill-view";

type Lookup = (orgId: string) => Promise<unknown>;
async function fullBillFlagOn(orgId: string): Promise<boolean> {
  return svc(null, async client => (await client.query<{ on: boolean }>(DAILY_OPS_FLAG_SQL, [orgId, "full_bill_v1"])).rows[0]?.on === true);
}
/** full_bill_v1 for the organization (the existing strict predicate). A missing org or a failed lookup is OFF, so the
 * page stays the rent-only pilot. */
export async function fullBillEnabledForOrg(orgId: string | null | undefined, lookup?: Lookup): Promise<boolean> {
  if (!orgId || !isUuid(orgId)) return false;
  try {
    return (await (lookup ?? fullBillFlagOn)(orgId)) === true;
  } catch {
    return false;
  }
}
/** The same setting for a page whose amounts depend on it: a failed lookup THROWS, so the page says that it can't read. */
export async function fullBillReadForOrg(orgId: string | null | undefined, lookup?: Lookup): Promise<boolean> {
  if (!orgId || !isUuid(orgId)) return false;
  return (await (lookup ?? fullBillFlagOn)(orgId)) === true;
}

const AMOUNT = /^(?:0|[1-9][0-9]*)$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const STATES: readonly PartState[] = ["ready", "already_issued", "deferred", "pending_confirmation", "not_applicable", "deducted_from_deposit"];
const str = (v: unknown) => typeof v === "string" ? v : null;
/** An amount is a canonical decimal string or a safe non-negative integer; anything else (arrays, floats, huge numbers) is malformed. */
const amountOf = (v: unknown): string | null | undefined => v === null || v === undefined ? null
  : typeof v === "string" ? v : typeof v === "number" && Number.isSafeInteger(v) ? String(v) : undefined;
const date = (v: unknown) => typeof v === "string" && DATE.test(v) ? v : null;

/** Only the previously rendered breakdown fields cross the client boundary. */
function displayCalculation(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const fields = ["basis", "monthlyMinor", "days", "kwh", "unitPriceMinor", "method", "shared", "months", "label", "runId"];
  return Object.fromEntries(fields.filter(key => ["string", "number", "boolean"].includes(typeof raw[key])).map(key => [key, raw[key]]));
}

/** Strict parse of one gateway row. Throws on anything the page cannot show truthfully. */
export function parseFullBillRow(raw: unknown): FullBillRow {
  const r = raw as Record<string, unknown>;
  if (!r || typeof r !== "object" || typeof r.leaseId !== "string" || !isUuid(r.leaseId) || typeof r.place !== "string" || typeof r.currency !== "string" || !/^[A-Z]{3}$/.test(r.currency.trim())
    || !["ready", "generated", "unsupported"].includes(r.state as string) || !Array.isArray(r.parts)) throw new TypeError("j32 row shape");
  const state = r.state as FullBillRow["state"];
  const parts = r.parts.map((p: Record<string, unknown>): FullBillPart => {
    if (!p || !PART_KINDS.includes(p.kind as PartKind) || !STATES.includes(p.state as PartState)) throw new TypeError("j32 part shape");
    const counted = p.state === "ready" || p.state === "already_issued";
    const amountMinor = amountOf(p.amountMinor);
    if (amountMinor === undefined || (counted ? amountMinor === null || !AMOUNT.test(amountMinor) : amountMinor !== null)) throw new TypeError("j32 part amount");
    return { kind: p.kind as PartKind, state: p.state as PartState, amountMinor: amountMinor as string | null, reasonCode: str(p.reasonCode),
      periodStart: date(p.periodStart), periodEnd: date(p.periodEnd),
      calculation: displayCalculation(p.calculation) };
  });
  const digest = typeof r.digest === "string" && /^[0-9a-f]{64}$/.test(r.digest) ? r.digest : null;
  if (state === "ready" && parts.some(p => p.state === "ready") && !digest) throw new TypeError("j32 digest");
  const totalMinor = amountOf(r.totalMinor);
  if (totalMinor === undefined || (state === "unsupported" ? totalMinor !== null : totalMinor === null || !AMOUNT.test(totalMinor))) throw new TypeError("j32 total");
  // A refused row carries no counted part.
  if (state === "unsupported" && parts.some(p => p.amountMinor !== null)) throw new TypeError("j32 refused row amount");
  // The row total is exactly its counted parts (the planner's own sum); a mismatch is never shown.
  if (totalMinor !== null && parts.filter(p => p.amountMinor !== null).reduce((s, p) => s + BigInt(p.amountMinor as string), BigInt(0)).toString() !== totalMinor)
    throw new TypeError("j32 total mismatch");
  return { leaseId: (r.leaseId as string).toLowerCase(), place: r.place, tenant: str(r.tenant), state, reason: str(r.reason), currency: r.currency.trim(),
    periodStart: date(r.periodStart), periodEnd: date(r.periodEnd), firstBill: r.firstBill === true, moveInDate: date(r.moveInDate),
    moveOutDate: date(r.moveOutDate), pastEndDate: r.pastEndDate === true, parts, totalMinor, digest, endDate: null };
}

const MONTH_SQL = "SELECT to_char((now() AT TIME ZONE timezone)::date, 'YYYY-MM') AS month FROM public.organizations WHERE id = $1";
const GATEWAY_SQL = "SELECT app.j32_full_bill_preview($1, $2, $3, $4, $5::date) AS r";
// The gateway plans each candidate lease in turn (~13 ms per lease, ~5 s for 374 leases on staging 2026-12-14).
// 15 s gives the read-only snapshot a bounded margin. A1: set-based j32 planner (migration, after Gate A).
export const FULL_BILL_PREVIEW_STATEMENT_TIMEOUT = "15s";
/** $1 org, $2 lease ids: the contractual end date of the holdover rows only (same snapshot as the gateway). */
const END_SQL = "SELECT id::text AS id, end_date::text AS end FROM public.leases WHERE org_id = $1 AND id = ANY($2::uuid[])";
/** $1 org, $2 lease ids, $3 month, $4 the gateway's day: the leases whose payment day in that month has passed. The date
 * itself comes from the planner; this only tells which bills need the sentence (day 31 = last day of the month). */
const LATE_SQL = `SELECT id::text AS id FROM public.leases WHERE org_id = $1 AND id = ANY($2::uuid[])
  AND least($3::date + (due_day - 1), ($3::date + interval '1 month')::date - 1) < $4::date`;
type Deps = { transaction?: typeof svc };
const denied = (error: unknown) => (error as { code?: string }).code === "42501" || (error as { cause?: { code?: string } }).cause?.code === "42501"
  || (error instanceof FlowError && error.key === "errors.forbidden");

/** Shared preview/writer session gate. The gateway independently rechecks the native role and scope. */
export async function requireFullBillSession(input: Session): Promise<Session> {
  const s = await guardEffectiveSession(input, "stmt.generate");
  if (s.kind !== "staff" || s.needsSandbox || !can(s, "stmt.generate")
    || !s.orgId || !s.liveOrgId || !s.sessionId || !s.userId || !["live", "sandbox"].includes(s.environment)
    || (s.environment === "live" && s.orgId !== s.liveOrgId)) throw new FlowError("errors.forbidden");
  return s;
}

/** P-ADM and P-ACC (stmt.generate); everyone else is forbidden. One read-only snapshot. */
export async function readFullBillPreview(input: Session, month: string | undefined, deps: Deps = {}): Promise<FullBillPreview> {
  try {
    const s = await requireFullBillSession(input);
    const read = await (deps.transaction ?? svc)(s.userId, async client => {
      await client.query(`SET LOCAL statement_timeout = '${FULL_BILL_PREVIEW_STATEMENT_TIMEOUT}'`);
      await client.query("SELECT set_config('app.active_org_id', $1, true), set_config('app.env', $2, true)", [s.orgId, s.environment]);
      const selected = validBillMonth(month) ? month : (await client.query<{ month: string }>(MONTH_SQL, [s.orgId])).rows[0]?.month;
      if (!validBillMonth(selected)) return null;
      const r = (await client.query<{ r: { status?: string; rows?: unknown; today?: unknown } }>(GATEWAY_SQL,
        [s.orgId, s.liveOrgId, s.environment, s.sessionId, `${selected}-01`])).rows[0]?.r;
      if (r?.status !== "ready" || !Array.isArray(r.rows)) return null;
      const rows = r.rows.map(parseFullBillRow);
      const voided = rows.filter(row => row.state === "unsupported" && row.reason === "voided_month");
      if (voided.length) {
        const standing = new Set((await client.query<{ id: string }>(
          `SELECT DISTINCT i.lease_id::text AS id FROM public.invoices i
             JOIN public.invoice_lines l ON l.org_id=i.org_id AND l.invoice_id=i.id AND l.charge_type='rent'
            WHERE i.org_id=$1 AND i.lease_id=ANY($2::uuid[]) AND i.status NOT IN ('void','written_off','draft')
              AND i.period_start >= $3::date AND i.period_start < $3::date + interval '1 month'`,
          [s.orgId, voided.map(row => row.leaseId), `${selected}-01`])).rows.map(r => r.id));
        for (const row of voided) if (standing.has(row.leaseId)) row.reissued = true;
      }
      const holdover = rows.filter(row => row.pastEndDate).map(row => row.leaseId);
      if (holdover.length) {
        const ends = new Map((await client.query<{ id: string; end: string | null }>(END_SQL, [s.orgId, holdover])).rows.map(e => [e.id, e.end]));
        for (const row of rows) if (row.pastEndDate) row.endDate = date(ends.get(row.leaseId));
      }
      // MGT-203-AC1: only a planned bill due exactly 7 days from today can be a late one.
      const today = date(r.today);
      const dues = new Map((r.rows as Record<string, unknown>[]).map(x => [String(x.leaseId).toLowerCase(), date(x.dueDate)]));
      const weekOn = today && new Date(Date.parse(`${today}T00:00:00Z`) + 7 * 86_400_000).toISOString().slice(0, 10);
      const maybe = rows.filter(row => row.state === "ready" && weekOn && dues.get(row.leaseId) === weekOn).map(row => row.leaseId);
      if (maybe.length) {
        const late = new Set((await client.query<{ id: string }>(LATE_SQL, [s.orgId, maybe, `${selected}-01`, today])).rows.map(e => e.id));
        for (const row of rows) if (late.has(row.leaseId)) row.lateDue = dues.get(row.leaseId);
      }
      return { month: selected, rows, ...await heldLeases(client, s.orgId) };
    }, { isolation: "repeatable read", readOnly: true });
    if (!read) return { state: "unavailable" };
    return { state: "ready", ...read };
  } catch (error) {
    if (denied(error)) return { state: "forbidden" };
    logServerError("j32_full_bill_preview", error);
    return { state: "unavailable" };
  }
}
