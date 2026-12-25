import type { MoneyMonthBill } from "../../../../server/b3-money-month";
import type { LeaseEndView } from "./lease-end";

/** MGT-157-AC13: the amount beside a bill. Once a part was taken from the deposit, what is still open. */
export function billShownMinor(bill: Pick<MoneyMonthBill, "totalMinor" | "confirmedMinor" | "remainingMinor">): string {
  const open = BigInt(bill.remainingMinor);
  return open > BigInt(0) && open < BigInt(bill.totalMinor) - BigInt(bill.confirmedMinor) ? bill.remainingMinor : bill.totalMinor;
}

/**
 * MGT-136-AC1: bill history is a fallback, not a replacement for any existing action.
 * Preserve the pre-history layout differences (future waits only on wide; wide lease-end
 * rows own their turn cell, whereas narrow retains waiting and renders all B-124 actions).
 * A link is eligible only if neither layout already has content.
 */
export function billActionCell(
  bill: MoneyMonthBill, hasReports: boolean, reportsReady: boolean, leaseEnd?: LeaseEndView, marked = false,
) {
  const end = bill.leaseEnd;
  const collectible = end?.counted && bill.status !== "paid" && bill.status !== "settled";
  const leaseAction = !!(leaseEnd && end && (
    (leaseEnd.canStop && end.canStop && collectible)
    || (leaseEnd.canRead && end.stop)
    || (leaseEnd.remind && end.ended && collectible)));
  const narrowLog = !!(end && leaseEnd?.history?.leaseId === bill.leaseId);
  const ownsWide = !!(end && (end.canStop || end.stop || end.ended));
  const narrowWaiting = reportsReady && !hasReports && ["overdue", "due_today", "partial"].includes(bill.status);
  const wideWaiting = reportsReady && !hasReports && !ownsWide && (narrowWaiting || bill.status === "future");
  const wide = hasReports ? "report" : ownsWide && leaseAction ? "lease" : wideWaiting ? "waiting" : "empty";
  const history = marked && wide === "empty" && !narrowWaiting && !leaseAction && !narrowLog;
  return { wide: history ? "history" as const : wide, narrowWaiting, history };
}
