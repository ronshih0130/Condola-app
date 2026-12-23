import type { QuickAction } from "@/components/v3/m/quick-actions/quick-actions";
import { paymentResultsOn } from "./b169-reject";
import { photoRepairEnabledForOrg } from "./b074-photo-repair";
import { companySwitchOn } from "./company-switches";
import { can, canTicketPhotos } from "./perms";
import type { Session } from "./types";

/**
 * B-074 / MGT-143-AC2, AC3, AC5 (R6-FAB): which 「＋」 actions this signed-in staff member gets. Server-derived from the
 * session's effective keys (`can` applies an assigned custom role's own keys), so the client never grants itself an
 * action; each destination re-admits (the layout's route permission, the page, and the writer).
 * - 「記錄收到的錢」: pay.record (the staff record-payment path, `/m/payments/record`), and only where that writer
 *   replays a request id: payment_results_v2 effective for the organization (CoS 12/05, option a). Without it a retry
 *   after a lost answer could record the money twice.
 * - 「記一筆支出」: exp.add (the approved new-expense page `/m/expenses/new`).
 * - 「拍照建立報修」: tickets.update AND canTicketPhotos, only where photo_repair_v1 is effective.
 * No action → an empty list → no 「＋」 (AC5).
 */
// The sheet's order (QUICK_ACTIONS). Not imported: a value from a "use client" module is a client reference on the server.
const ORDER: readonly QuickAction[] = ["photo-repair", "record-money", "expense"];

/**
 * MGT-143-AC4: 記錄收到的錢 exists only where recordPayment replays a request id (B-010): payment_results_v2 effective for
 * the organization, the same predicate as app.b010_lock_payment_context. A failed lookup is false.
 */
export async function recordMoneyEnabledForOrg(orgId: string, lookup: (orgId: string) => Promise<unknown> = paymentResultsOn): Promise<boolean> {
  try { return (await lookup(orgId)) === true; } catch { return false; }
}

/** The same two switches, from the one read of the company's switches this render already has. */
const shellFlags = {
  recordMoneyEnabledForOrg: (orgId: string) => recordMoneyEnabledForOrg(orgId, id => companySwitchOn(id, "payment_results_v2")),
  photoRepairEnabledForOrg: (orgId: string) => photoRepairEnabledForOrg(orgId, id => companySwitchOn(id, "photo_repair_v1")),
};
/** The shell's 「＋」 actions; reads each item flag only for a viewer with its required permissions. */
export async function loadQuickActions(session: Session, flags = shellFlags): Promise<QuickAction[]> {
  if (session.kind !== "staff") return [];
  return quickActionsFor(session, can(session, "pay.record") && await flags.recordMoneyEnabledForOrg(session.orgId),
    can(session, "tickets.update") && canTicketPhotos(session) && await flags.photoRepairEnabledForOrg(session.orgId));
}

export function quickActionsFor(session: Session, recordMoneyAvailable: boolean, photoRepairAvailable = false): QuickAction[] {
  if (session.kind !== "staff") return [];
  const allowed: Record<QuickAction, boolean> = {
    "photo-repair": photoRepairAvailable && can(session, "tickets.update") && canTicketPhotos(session),
    "record-money": recordMoneyAvailable && can(session, "pay.record"),
    expense: can(session, "exp.add"),
  };
  return ORDER.filter(action => allowed[action]);
}
