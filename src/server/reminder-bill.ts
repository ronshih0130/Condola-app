import type { Client } from "pg";
import { FlowError } from "./errors";
import { safeMinor } from "./tenant-payment-history-rules";

/**
 * TEN-68-AC1: the bill that a rent reminder's link names, for somebody who can read the lease's bills themselves. The row
 * policies decide; an id they can't see gives nothing, as one that doesn't exist. A bill that was voided or written off gives
 * way to the newest one of the same month (AC3); without one there is nothing to name and the page is the ordinary 繳款.
 */
export type ReminderBill = { state: "due" | "partial" | "paid"; month: string; balanceMinor: number; dueOn: string };

export async function readReminderBill(client: Client, orgId: string, leaseId: string, invoiceId: string): Promise<ReminderBill | null> {
  const { rows } = await client.query<{ status: string; month: string; balance: string; paid: string; due_on: string }>(
    `SELECT i.status::text,to_char(coalesce(i.period_start,i.due_date),'YYYY-MM') AS month,i.balance_minor::text AS balance,i.paid_minor::text AS paid,i.due_date::text AS due_on
     FROM public.invoices n JOIN public.invoices i ON i.org_id=n.org_id AND i.lease_id=n.lease_id
      AND (i.id=n.id OR (n.status IN ('void','written_off') AND date_trunc('month',coalesce(i.period_start,i.due_date))=date_trunc('month',coalesce(n.period_start,n.due_date))))
     WHERE n.org_id=$1::uuid AND n.lease_id=$2::uuid AND n.id=$3::uuid AND i.status IN ('open','partially_paid','paid')
     ORDER BY i.created_at DESC,i.id DESC LIMIT 1`, [orgId, leaseId, invoiceId]);
  const row = rows[0];
  if (!row) return null;
  const balanceMinor = safeMinor(row.balance), state = row.status === "paid" ? "paid" : safeMinor(row.paid) > 0 ? "partial" : "due";
  if (state !== "paid" && balanceMinor <= 0) return null;
  if (!/^\d{4}-\d{2}$/.test(row.month)) throw new FlowError("errors.generic");
  return { state, month: row.month, balanceMinor, dueOn: row.due_on };
}
