import { unreportedRest } from "./b087-report-guard";

/** TEN-64: what is open on one ended lease, for the people who signed it (main tenant, co-tenant). */
export type EndedLeaseBill = { leaseId: string; place: string; company: string; currency: string; balanceMinor: number; pendingMinor: number;
  /** The payment account is the owner's and the owner confirms payments themselves, as on the lease's own page. */ confirmer?: "owner" };
export type EndedLeaseBills = { state: "ready"; bills: EndedLeaseBill[]; hasEnded: boolean; /** Another ended lease couldn't be read. */ unreadable?: boolean } | { state: "unavailable" };

/**
 * What a row says: the part not reported yet, and what is reported.
 */
export function endedBillRow(bill: EndedLeaseBill): { kind: "due"; amountMinor: number } | { kind: "reported"; pendingMinor: number; restMinor: number } {
  const restMinor = unreportedRest(bill.balanceMinor, bill.pendingMinor);
  return bill.pendingMinor > 0 ? { kind: "reported", pendingMinor: bill.pendingMinor, restMinor } : { kind: "due", amountMinor: bill.balanceMinor };
}

/** The line beside a running lease: only leases where something is left to pay. */
export function endedBillsToPay(bills: EndedLeaseBill[]): { leaseId: string; place: string; currency: string; amountMinor: number }[] {
  return bills.flatMap(bill => {
    const row = endedBillRow(bill), amountMinor = row.kind === "due" ? row.amountMinor : row.kind === "reported" ? row.restMinor : 0;
    return amountMinor > 0 ? [{ leaseId: bill.leaseId, place: bill.place, currency: bill.currency, amountMinor }] : [];
  });
}
