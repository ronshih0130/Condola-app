import { unreportedRest } from "./b087-report-guard";

/** TEN-64: what is open on one ended lease of this tenant. `signs`: a main tenant or co-tenant; an occupant doesn't. */
export type EndedLeaseBill = { leaseId: string; place: string; company: string; currency: string; balanceMinor: number; pendingMinor: number; signs: boolean;
  /** The payment account is the owner's, so the owner confirms, as on the lease's own page. */ payee?: "owner" };
export type EndedLeaseBills = { state: "ready"; bills: EndedLeaseBill[]; hasEnded: boolean; /** Another ended lease couldn't be read. */ unreadable?: boolean } | { state: "unavailable" };

/**
 * What a row says. A signer sees the part not reported yet, and what is reported. An occupant sees only totals of the lease:
 * what is due, or that everything waits; never that something is reported (TEN-52-AC3).
 */
export function endedBillRow(bill: EndedLeaseBill): { kind: "due"; amountMinor: number } | { kind: "reported"; pendingMinor: number; restMinor: number } | { kind: "waiting"; amountMinor: number } {
  const restMinor = unreportedRest(bill.balanceMinor, bill.pendingMinor);
  if (!bill.signs) return restMinor > 0 ? { kind: "due", amountMinor: bill.balanceMinor } : { kind: "waiting", amountMinor: bill.balanceMinor };
  return bill.pendingMinor > 0 ? { kind: "reported", pendingMinor: bill.pendingMinor, restMinor } : { kind: "due", amountMinor: bill.balanceMinor };
}

/** The line beside a running lease: only leases where something is left to pay. */
export function endedBillsToPay(bills: EndedLeaseBill[]): { leaseId: string; place: string; currency: string; amountMinor: number }[] {
  return bills.flatMap(bill => {
    const row = endedBillRow(bill), amountMinor = row.kind === "due" ? row.amountMinor : row.kind === "reported" ? row.restMinor : 0;
    return amountMinor > 0 ? [{ leaseId: bill.leaseId, place: bill.place, currency: bill.currency, amountMinor }] : [];
  });
}
