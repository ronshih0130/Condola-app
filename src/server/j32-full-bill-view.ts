import type { BillWarnings } from "./held-leases";
import type { BillsMode } from "./b169-bills";

export const PART_KINDS = ["rent", "electricity", "deposit", "other"] as const;
export type PartKind = typeof PART_KINDS[number];
export type PartState = "ready" | "already_issued" | "deferred" | "pending_confirmation" | "not_applicable" | "deducted_from_deposit";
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
  digest: string | null;
  /** MGT-201-AC10: refused as a voided month, but its bill was issued again and stands. */
  reissued?: boolean;
  /** MGT-203-AC1: the due date of a bill that would be issued after its payment day (7 days after today). */
  lateDue?: string | null;
};
export type FullBillPreview = { state: "forbidden" | "unavailable" } | BillWarnings & { state: "ready"; month: string; rows: FullBillRow[] };

export type CellDisplay = "amount" | "next" | "pending" | "none" | "deducted";
export type FullBillCell = { display: CellDisplay; amountMinor: string | null };
export type ExcludedItem = { type: "electricity_next" | "electricity_pending" | "deposit_pending" } | { type: "other_pending"; label: string | null }
  /** MGT-208-AC9: registered, but the days changed since. */
  | { type: "electricity_days"; why: "correct" | "deducted" | "billed"; start: string | null; end: string | null; runId: string | null };
const DAYS_CHANGED: Record<string, "correct" | "deducted" | "billed"> = { electricity_correct_first: "correct", electricity_held_deducted: "deducted", electricity_held_billed: "billed" };
export type FullBillTotals = { count: number; currency: string | null; byKind: Record<PartKind, string | null>; totalMinor: string | null };
export type FullBillRequestRow = { leaseId: string; digest: string };
export type FullBillRequest = { month: string; rows: FullBillRequestRow[] };
export type FullBillOutcome = { leaseId: string; status: "issued" | "replayed" | "already_issued" | "failed"; code?: string };
export type FullBillGenerateResult = { outcomes: FullBillOutcome[]; totals: { generated: number; failed: number } };
export type FullBillActionResult = FullBillGenerateResult & { unavailable?: boolean; warnings?: BillWarnings; reconciled?: FullBillRow[] | null };
export type FullBillView = BillWarnings & {
  entries: FullBillRequestRow[];
  /** Only failed attempts in this visit; a fresh preview never marks an unattempted ready row failed (#332). */
  failures: Record<string, string>;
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
  if (parts.some(p => p.state === "deducted_from_deposit")) return { display: "deducted", amountMinor: null };
  if (parts.some(p => p.state === "deferred")) return { display: "next", amountMinor: null };
  return { display: "none", amountMinor: null };
}

export function excludedItems(row: Pick<FullBillRow, "parts">): ExcludedItem[] {
  const items: ExcludedItem[] = [];
  for (const p of row.parts) {
    if (p.kind === "electricity" && p.state === "deferred") items.push({ type: "electricity_next" });
    else if (p.kind === "electricity" && p.state === "pending_confirmation" && p.reasonCode && Object.hasOwn(DAYS_CHANGED, p.reasonCode)) {
      items.push({ type: "electricity_days", why: DAYS_CHANGED[p.reasonCode], start: p.periodStart, end: p.periodEnd, runId: typeof p.calculation?.runId === "string" ? p.calculation.runId : null });
    } else if (p.kind === "electricity" && p.state === "pending_confirmation") items.push({ type: "electricity_pending" });
    else if (p.kind === "deposit" && p.state === "pending_confirmation") items.push({ type: "deposit_pending" });
    else if (p.kind === "other" && p.state === "pending_confirmation") {
      const label = typeof p.calculation?.label === "string" && p.calculation.label.trim() ? p.calculation.label.trim() : null;
      items.push({ type: "other_pending", label });
    }
  }
  return items.filter((item, i) => item.type === "other_pending" || item.type === "electricity_days" || items.findIndex(x => x.type === item.type) === i);
}

/** The sums of the total row, for these rows. */
export function fullBillTotals(rows: FullBillRow[]): FullBillTotals {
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

/** MGT-203-AC7: a month's bill list doesn't name a lease that starts after that month. */
export function heldInMonth({ held, heldCount }: BillWarnings, month: string): BillWarnings {
  const named = held?.filter(h => h.start.slice(0, 7) <= month);
  return { held: named, heldCount: heldCount === undefined ? undefined : heldCount - ((held?.length ?? 0) - (named?.length ?? 0)) };
}

/** The page state from the planner alone: a reload shows the same truth. Same modes as the rent-only page. */
export function fullBillView(preview: Extract<FullBillPreview, { state: "ready" }>): FullBillView {
  const ready = preview.rows.filter(isReadyFullBill), generated = preview.rows.filter(r => r.state === "generated");
  const mode: BillsMode = preview.rows.length === 0 ? "empty"
    : ready.length === 0 && generated.length === 0 ? "nothing"
    : generated.length > 0 ? ready.length > 0 ? "part" : "done" : "preview";
  const counted = fullBillTotals(mode === "preview" ? ready : generated);
  // Q9: the 押金 column appears only when a row carries a deposit (an amount or 待確認).
  const warnings = heldInMonth(preview, preview.month);
  const held = new Map(warnings.held?.map(h => [h.leaseId, h.pending]));
  const showDeposit = preview.rows.some(r => held.get(r.leaseId) || (r.state !== "unsupported" && fullBillCell(r, "deposit").display !== "none"));
  const excluded = preview.rows.filter(r => r.state === "ready" && !held.has(r.leaseId)).map(r => ({ leaseId: r.leaseId, place: r.place, tenant: r.tenant, items: excludedItems(r) })).filter(e => e.items.length > 0);
  return { mode, ...warnings, month: preview.month, rows: preview.rows, showDeposit, counted, excluded,
    entries: ready.map(r => ({ leaseId: r.leaseId, digest: r.digest! })), failures: {} };
}

/** Never send an already generated, refused, or deferred-only lease. */
function isReadyFullBill(row: FullBillRow): boolean {
  return row.state === "ready" && !!row.digest && row.reason !== "voided_month" && row.parts.some(p => p.state === "ready");
}

/** Both the initial button and retry use exactly the current view's eligible entries. */
export function fullBillRequest(view: FullBillView): FullBillRequest {
  return { month: view.month, rows: view.entries };
}

/** AC7: preserve the original digest on a failure; only successful rows enter generated totals. */
export function applyFullBillResult(previous: FullBillView, result: FullBillActionResult): FullBillView | null {
  if (result.unavailable) return null;
  const outcomes = new Map(result.outcomes.map(o => [o.leaseId, o]));
  const actual = new Map(result.reconciled?.map(row => [row.leaseId, row]));
  const requested = new Map(previous.entries.map(row => [row.leaseId, row]));
  const failures: Record<string, string> = {};
  const entries: FullBillRequestRow[] = [];
  const rows = previous.rows.map(row => {
    const request = requested.get(row.leaseId);
    if (!request) return row;
    const outcome = outcomes.get(row.leaseId);
    if (!outcome || outcome.status === "failed") {
      failures[row.leaseId] = outcome?.code ?? "error";
      entries.push(request);
      return row;
    }
    if (outcome.status === "already_issued") {
      const stored = actual.get(row.leaseId);
      // If the read failed, or this month's bill was voided in the meantime,
      // the caller must refresh rather than claim the old preview amount.
      return stored?.state === "generated" ? stored : null;
    }
    return { ...row, state: "generated" as const, digest: null,
      parts: row.parts.map(p => p.state === "ready" ? { ...p, state: "already_issued" as const } : p) };
  });
  if (rows.some(row => row === null)) return null;
  const issued = new Set(rows.filter(r => r?.state === "generated").map(r => r!.leaseId));
  const held = previous.held?.filter(h => h.pending || !issued.has(h.leaseId));
  // A covered lease beyond the displayed names may have left the list.
  // Only a server readback can count those changes.
  const warnings = result.warnings ?? { held, heldCount: previous.heldCount === undefined ? undefined
    : previous.heldCount - ((previous.held?.length ?? 0) - (held?.length ?? 0)) };
  const next = fullBillView({ state: "ready", month: previous.month, ...warnings, rows: rows.filter((row): row is FullBillRow => row !== null) });
  return { ...next, mode: entries.length ? "part" : next.mode, counted: fullBillTotals(next.rows.filter(r => r.state === "generated")), entries, failures };
}
