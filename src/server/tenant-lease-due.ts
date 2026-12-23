import type { Client } from "pg";
import { FlowError } from "./errors";
import { newestRejectedIsSame } from "./same-payment-reader";
import { safeMinor, type BillState } from "./tenant-payment-history-rules";

export type TenantLeaseDue = {
  balanceMinor: number;
  pendingMinor: number;
  canReReport: boolean;
};

/** The only lease-wide payment projection used by tenant readers and the report guard. */
export async function readTenantLeaseDue(client: Client, orgId: string, leaseId: string): Promise<TenantLeaseDue> {
  const due = await readTenantLeaseDueOrNull(client, orgId, leaseId);
  if (!due) throw new FlowError("errors.generic");
  return due;
}

/** An admitted legacy lease can still render its contract details when the aggregate is unavailable. */
export async function readTenantLeaseDueOrNull(client: Client, orgId: string, leaseId: string): Promise<TenantLeaseDue | null> {
  const result = await client.query<{ balance: string; pending: string; can_re_report: boolean }>(
    `SELECT balance_minor::text AS balance, pending_minor::text AS pending, can_re_report
       FROM app.f20_lease_due($1::uuid, $2::uuid)`, [orgId, leaseId]);
  if (result.rows.length === 0) return null;
  if (result.rows.length !== 1) throw new FlowError("errors.generic");
  const row = result.rows[0];
  const pendingMinor = safeMinor(row.pending);
  if (pendingMinor < 0) throw new FlowError("errors.generic");
  // MGT-226-AC6: a report closed as a payment that was already recorded isn't refused, so nobody has to report again.
  const canReReport = row.can_re_report === true && !(await newestRejectedIsSame(client, orgId, leaseId));
  return { balanceMinor: safeMinor(row.balance), pendingMinor, canReReport };
}

type BillSummary = { state: BillState; balanceMinor: number; paidMinor: number; overdue: boolean };

/**
 * When a private addressed invoice is hidden, the visible invoices cannot
 * establish the lease's detailed payment state or dates. Use its total due
 * with a generic balance label. Individual visible bill lines and own reports
 * remain available separately.
 */
export function billWithLeaseDue(bill: BillSummary, due: TenantLeaseDue): BillSummary {
  if (bill.balanceMinor === due.balanceMinor) return bill;
  return {
    state: due.balanceMinor > 0 ? "due" : due.balanceMinor < 0 ? "credit" : "offset",
    balanceMinor: due.balanceMinor,
    paidMinor: 0,
    overdue: false,
  };
}
