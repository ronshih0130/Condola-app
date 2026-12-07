import { guardEffectiveSession } from "./b017-custom-role-governance";
import { DAILY_OPS_FLAG_SQL } from "./b057-daily-ops-flags";
import { validBillMonth } from "./b169-paths";
import type { BillsMode } from "./b169-bills";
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
 * Generating the complete bill is S2 (the writer); until then this page has no 產生 button.
 */
export const PART_KINDS = ["rent", "electricity", "deposit", "other"] as const;
export type PartKind = typeof PART_KINDS[number];
export type PartState = "ready" | "already_issued" | "deferred" | "pending_confirmation" | "not_applicable";
export type FullBillPart = {
  kind: PartKind; state: PartState; amountMinor: string | null; reasonCode: string | null;
  periodStart: string | null; periodEnd: string | null; calculation: Record<string, unknown> | null;
};
export type FullBillRow = {
  leaseId: string; place: string; tenant: string | null; state: "ready" | "generated" | "unsupported"; reason: string | null;
  currency: string; periodStart: string | null; periodEnd: string | null; firstBill: boolean; moveInDate: string | null;
  moveOutDate: string | null; pastEndDate: boolean; parts: FullBillPart[]; totalMinor: string | null;
  /** The contractual end date, read only for a holdover row (pastEndDate) for its note 「{M/D} 到期・尚未記錄退租」. */
  endDate: string | null;
};
export type FullBillPreview = { state: "forbidden" | "unavailable" } | { state: "ready"; month: string; rows: FullBillRow[] };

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

const AMOUNT = /^(?:0|[1-9][0-9]*)$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const STATES: readonly PartState[] = ["ready", "already_issued", "deferred", "pending_confirmation", "not_applicable"];
const str = (v: unknown) => typeof v === "string" ? v : null;
/** An amount is a canonical decimal string or a safe non-negative integer; anything else (arrays, floats, huge numbers) is malformed. */
const amountOf = (v: unknown): string | null | undefined => v === null || v === undefined ? null
  : typeof v === "string" ? v : typeof v === "number" && Number.isSafeInteger(v) ? String(v) : undefined;
const date = (v: unknown) => typeof v === "string" && DATE.test(v) ? v : null;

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
      calculation: p.calculation && typeof p.calculation === "object" ? p.calculation as Record<string, unknown> : null };
  });
  const totalMinor = amountOf(r.totalMinor);
  if (totalMinor === undefined || (state === "unsupported" ? totalMinor !== null : totalMinor === null || !AMOUNT.test(totalMinor))) throw new TypeError("j32 total");
  // A refused row carries no counted part.
  if (state === "unsupported" && parts.some(p => p.amountMinor !== null)) throw new TypeError("j32 refused row amount");
  // The row total is exactly its counted parts (the planner's own sum); a mismatch is never shown.
  if (totalMinor !== null && parts.filter(p => p.amountMinor !== null).reduce((s, p) => s + BigInt(p.amountMinor as string), BigInt(0)).toString() !== totalMinor)
    throw new TypeError("j32 total mismatch");
  return { leaseId: r.leaseId as string, place: r.place, tenant: str(r.tenant), state, reason: str(r.reason), currency: r.currency.trim(),
    periodStart: date(r.periodStart), periodEnd: date(r.periodEnd), firstBill: r.firstBill === true, moveInDate: date(r.moveInDate),
    moveOutDate: date(r.moveOutDate), pastEndDate: r.pastEndDate === true, parts, totalMinor, endDate: null };
}

const MONTH_SQL = "SELECT to_char((now() AT TIME ZONE timezone)::date, 'YYYY-MM') AS month FROM public.organizations WHERE id = $1";
const GATEWAY_SQL = "SELECT app.j32_full_bill_preview($1, $2, $3, $4, $5::date) AS r";
/** $1 org, $2 lease ids: the contractual end date of the holdover rows only (same snapshot as the gateway). */
const END_SQL = "SELECT id::text AS id, end_date::text AS end FROM public.leases WHERE org_id = $1 AND id = ANY($2::uuid[])";
type Deps = { transaction?: typeof svc };
const denied = (error: unknown) => (error as { code?: string }).code === "42501" || (error as { cause?: { code?: string } }).cause?.code === "42501"
  || (error instanceof FlowError && error.key === "errors.forbidden");

/** P-ADM and P-ACC (stmt.generate); everyone else is forbidden. One read-only snapshot. */
export async function readFullBillPreview(input: Session, month: string | undefined, deps: Deps = {}): Promise<FullBillPreview> {
  try {
    const s = await guardEffectiveSession(input, "stmt.generate");
    if (s.kind !== "staff" || s.needsSandbox || !can(s, "stmt.generate")) return { state: "forbidden" };
    if (!s.orgId || !s.liveOrgId || !s.sessionId || !s.userId || !["live", "sandbox"].includes(s.environment)
      || (s.environment === "live" && s.orgId !== s.liveOrgId)) return { state: "forbidden" };
    const read = await (deps.transaction ?? svc)(s.userId, async client => {
      await client.query("SET LOCAL statement_timeout = '5s'");
      await client.query("SELECT set_config('app.active_org_id', $1, true), set_config('app.env', $2, true)", [s.orgId, s.environment]);
      const selected = validBillMonth(month) ? month : (await client.query<{ month: string }>(MONTH_SQL, [s.orgId])).rows[0]?.month;
      if (!validBillMonth(selected)) return null;
      const r = (await client.query<{ r: { status?: string; rows?: unknown } }>(GATEWAY_SQL,
        [s.orgId, s.liveOrgId, s.environment, s.sessionId, `${selected}-01`])).rows[0]?.r;
      if (r?.status !== "ready" || !Array.isArray(r.rows)) return null;
      const rows = r.rows.map(parseFullBillRow);
      const holdover = rows.filter(row => row.pastEndDate).map(row => row.leaseId);
      if (holdover.length) {
        const ends = new Map((await client.query<{ id: string; end: string | null }>(END_SQL, [s.orgId, holdover])).rows.map(e => [e.id, e.end]));
        for (const row of rows) if (row.pastEndDate) row.endDate = date(ends.get(row.leaseId));
      }
      return { month: selected, rows };
    }, { isolation: "repeatable read", readOnly: true });
    if (!read) return { state: "unavailable" };
    return { state: "ready", month: read.month, rows: read.rows };
  } catch (error) {
    if (denied(error)) return { state: "forbidden" };
    logServerError("j32_full_bill_preview", error);
    return { state: "unavailable" };
  }
}

export type CellDisplay = "amount" | "next" | "pending" | "none";
export type FullBillCell = { display: CellDisplay; amountMinor: string | null };
export type ExcludedItem = { type: "electricity_next" | "electricity_pending" | "deposit_pending" } | { type: "other_pending"; label: string | null };
export type FullBillTotals = { count: number; currency: string | null; byKind: Record<PartKind, string | null>; totalMinor: string | null };
export type FullBillView = {
  mode: BillsMode; month: string; rows: FullBillRow[]; showDeposit: boolean; counted: FullBillTotals;
  /** Ready leases with an item left off this bill (下期列入 or 待確認), each with its items in part order. */
  excluded: { leaseId: string; place: string; tenant: string | null; items: ExcludedItem[] }[];
};

/** One column of one row: the sum of its counted parts, else 下期列入 / 待確認, else —. Never NT$0 for a missing amount. */
export function fullBillCell(row: FullBillRow, kind: PartKind): FullBillCell {
  const parts = row.parts.filter(p => p.kind === kind);
  const amounts = parts.filter(p => p.amountMinor !== null);
  if (amounts.length) return { display: "amount", amountMinor: amounts.reduce((s, p) => s + BigInt(p.amountMinor as string), BigInt(0)).toString() };
  if (parts.some(p => p.state === "pending_confirmation")) return { display: "pending", amountMinor: null };
  if (parts.some(p => p.state === "deferred")) return { display: "next", amountMinor: null };
  return { display: "none", amountMinor: null };
}

function excludedItems(row: FullBillRow): ExcludedItem[] {
  const items: ExcludedItem[] = [];
  for (const p of row.parts) {
    if (p.kind === "electricity" && p.state === "deferred") items.push({ type: "electricity_next" });
    else if (p.kind === "electricity" && p.state === "pending_confirmation") items.push({ type: "electricity_pending" });
    else if (p.kind === "deposit" && p.state === "pending_confirmation") items.push({ type: "deposit_pending" });
    else if (p.kind === "other" && p.state === "pending_confirmation") {
      const label = typeof p.calculation?.label === "string" && p.calculation.label.trim() ? p.calculation.label.trim() : null;
      items.push({ type: "other_pending", label });
    }
  }
  return items.filter((item, i) => item.type === "other_pending" || items.findIndex(x => x.type === item.type) === i);
}

function totals(rows: FullBillRow[]): FullBillTotals {
  const currencies = [...new Set(rows.map(r => r.currency))];
  const byKind = Object.fromEntries(PART_KINDS.map(k => [k, null])) as Record<PartKind, string | null>;
  if (currencies.length !== 1) return { count: rows.length, currency: null, byKind, totalMinor: null };
  for (const kind of PART_KINDS) {
    const cells = rows.map(r => fullBillCell(r, kind)).filter(c => c.amountMinor !== null);
    byKind[kind] = cells.length ? cells.reduce((s, c) => s + BigInt(c.amountMinor as string), BigInt(0)).toString() : null;
  }
  if (rows.some(r => r.totalMinor === null)) return { count: rows.length, currency: currencies[0], byKind, totalMinor: null };
  const totalMinor = rows.reduce((s, r) => s + BigInt(r.totalMinor as string), BigInt(0)).toString();
  return { count: rows.length, currency: currencies[0], byKind, totalMinor };
}

/** The page state from the planner alone: a reload shows the same truth. Same modes as the rent-only page. */
export function fullBillView(preview: Extract<FullBillPreview, { state: "ready" }>): FullBillView {
  const ready = preview.rows.filter(r => r.state === "ready"), generated = preview.rows.filter(r => r.state === "generated");
  const mode: BillsMode = preview.rows.length === 0 ? "empty"
    : ready.length === 0 && generated.length === 0 ? "nothing"
    : generated.length > 0 ? ready.length > 0 ? "part" : "done" : "preview";
  const counted = totals(mode === "preview" ? ready : generated);
  // Q9: the 押金 column appears only when a row carries a deposit (an amount or 待確認).
  const showDeposit = preview.rows.some(r => r.state !== "unsupported" && fullBillCell(r, "deposit").display !== "none");
  const excluded = ready.map(r => ({ leaseId: r.leaseId, place: r.place, tenant: r.tenant, items: excludedItems(r) })).filter(e => e.items.length > 0);
  return { mode, month: preview.month, rows: preview.rows, showDeposit, counted, excluded };
}
