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

/**
 * MGT-204-AC7: the lease's bills together, for somebody who signed the lease while a bill is addressed to another signer:
 * the state, the month (null while several months are open) and the earliest due date. Null for anybody else, for a lease that
 * isn't active, and on a database without this function yet: the pages then read as before it.
 */
export type SignerLeaseBill = { state: "due" | "partial"; month: string | null; dueOn: string } | { state: "paid"; month: string }
  /** MGT-157-AC9: nothing is owed, and the deposit settled the newest bill. */ | { state: "settled" };

export async function readSignerLeaseBill(client: Client, orgId: string, leaseId: string): Promise<SignerLeaseBill | null> {
  if ((await client.query<{ present: boolean }>("SELECT to_regprocedure('app.signer_lease_bill(uuid,uuid)') IS NOT NULL AS present")).rows[0]?.present !== true) return null;
  const { rows } = await client.query<{ state: string; month: string | null; due_on: string | null }>(
    "SELECT state, month, due_on::text FROM app.signer_lease_bill($1::uuid, $2::uuid)", [orgId, leaseId]);
  if (!rows.length) return null;
  const { state, month, due_on: dueOn } = rows[0];
  if (rows.length === 1 && state === "paid" && month) return { state, month };
  if (rows.length === 1 && state === "settled") return { state };
  if (rows.length === 1 && (state === "due" || state === "partial") && dueOn) return { state, month, dueOn };
  throw new FlowError("errors.generic");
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
