import { bankMatchingEnabled } from "./bank-matching";
import { can } from "./perms";
import type { Session } from "./types";

/**
 * MGT-26: whether the 3.0 menu lists 銀行明細. While bank_matching is off, /m/bank is the old import page: it still opens,
 * but no menu leads there. Only for a viewer who may reconcile; a failed lookup hides the row.
 */
export async function bankMatchingInMenu(session: Session, enabled: typeof bankMatchingEnabled = bankMatchingEnabled): Promise<boolean> {
  if (session.kind !== "staff" || !can(session, "bank.reconcile")) return false;
  try { return await enabled(session); } catch { return false; }
}
