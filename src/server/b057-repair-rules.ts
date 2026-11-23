// B-057 S2 (MGT-116-AC1/AC3/AC6/AC8; design note D4 = A, CEO 2026-11-21 16:55 PST). Pure rules, no I/O.
// Ticket status → the 3.0 list chip, the 維修進度 drawer value, and the server-side transition guard G1–G6.

export type TicketStatus = "open" | "triaged" | "assigned" | "in_progress" | "on_hold" | "resolved" | "closed" | "cancelled";
export const TICKET_STATUSES: readonly TicketStatus[] = ["open", "triaged", "assigned", "in_progress", "on_hold", "resolved", "closed", "cancelled"];
/** List chips (daily-ops fix-list): 待派工 / 處理中 / 已完成; cancelled only behind the 「已取消」 chip (Round 10 Q58). */
export type RepairBucket = "dispatch" | "progress" | "done" | "cancelled";
/** The 維修進度 select (MGT-116-AC3): 待派工 / 已派工 / 處理中 / 已完成. */
export type ProgressTarget = "open" | "assigned" | "in_progress" | "done";
export const PROGRESS_TARGETS: readonly ProgressTarget[] = ["open", "assigned", "in_progress", "done"];

export function isTicketStatus(value: unknown): value is TicketStatus {
  return typeof value === "string" && (TICKET_STATUSES as readonly string[]).includes(value);
}
export function isProgressTarget(value: unknown): value is ProgressTarget {
  return typeof value === "string" && (PROGRESS_TARGETS as readonly string[]).includes(value);
}

/** Same grouping as batch3b R8: open/triaged → 待派工; assigned/in_progress/on_hold → 處理中. */
export function repairBucket(status: TicketStatus): RepairBucket {
  if (status === "open" || status === "triaged") return "dispatch";
  if (status === "assigned" || status === "in_progress" || status === "on_hold") return "progress";
  if (status === "resolved" || status === "closed") return "done";
  return "cancelled";
}

/** The drawer's current value; on_hold shows as 處理中, resolved as 已完成. */
export function progressValue(status: TicketStatus): ProgressTarget | null {
  if (status === "open" || status === "triaged") return "open";
  if (status === "assigned") return "assigned";
  if (status === "in_progress" || status === "on_hold") return "in_progress";
  if (status === "resolved" || status === "closed") return "done";
  return null;
}

/** What 已完成 writes (D4 = A): closed, as B-097 完工即結案 (product map, repair transition 4). */
export function targetStatus(target: ProgressTarget): TicketStatus {
  return target === "done" ? "closed" : target;
}

export type ProgressFacts = {
  status: TicketStatus;
  /** maintenance_tickets.assigned_member_id is set. */
  hasAssignee: boolean;
  /** An active, unrevoked repair_vendor_jobs row exists for the ticket. Link expiry does not end the assignment
   * (Codex S2 r1): an expired link still leaves completion with the vendor flow. */
  vendorJob: boolean;
  /** G5: the ticket's current B-013 estimate version is not dispatch-allowed (owner approval pending, returned, or
   * approvals OFF while an estimate exists). b026_work_guard refuses 處理中 / 已完成 then; the drawer never offers them. */
  estimatePending?: boolean;
};
export type ProgressRefusal = "terminal" | "vendor_owns_completion" | "no_handler" | "has_handler" | "estimate_pending" | "unknown_target";

/**
 * G1 closed / cancelled / resolved: no change here (a reopen is B-097 重開; resolved is the 核對費用 turn).
 * G2 已完成 while a vendor job is active: the vendor closes it (送出完工 / cost report + 核對費用).
 * G3 已派工 or 處理中 without a handler.
 * G4 待派工 while a handler exists (no silent un-dispatch).
 * G5 處理中 / 已完成 while the current estimate is not dispatch-allowed (b026_work_guard stays the database backstop).
 * G6 (who may write) is the caller's admission.
 * Choosing the value the ticket already shows is a no-op, never a write (on_hold stays on_hold).
 */
export function checkProgress(facts: ProgressFacts, target: unknown): { ok: true; write: TicketStatus | null } | { ok: false; reason: ProgressRefusal } {
  if (!isProgressTarget(target)) return { ok: false, reason: "unknown_target" };
  if (facts.status === "closed" || facts.status === "cancelled" || facts.status === "resolved") return { ok: false, reason: "terminal" };
  if (progressValue(facts.status) === target) return { ok: true, write: null };
  const handler = facts.hasAssignee || facts.vendorJob;
  if (target === "done" && facts.vendorJob) return { ok: false, reason: "vendor_owns_completion" };
  if ((target === "in_progress" || target === "done") && facts.estimatePending) return { ok: false, reason: "estimate_pending" };
  if ((target === "assigned" || target === "in_progress") && !handler) return { ok: false, reason: "no_handler" };
  if (target === "open" && handler) return { ok: false, reason: "has_handler" };
  return { ok: true, write: targetStatus(target) };
}

/** The options the drawer offers: exactly the targets checkProgress accepts (the current one included). */
export function progressOptions(facts: ProgressFacts): ProgressTarget[] {
  return PROGRESS_TARGETS.filter(target => checkProgress(facts, target).ok);
}

/** 派工 (fix-dispatch, R10-DISPATCH-VEN): only a 待派工 ticket. */
export function dispatchable(status: TicketStatus) {
  return repairBucket(status) === "dispatch";
}
