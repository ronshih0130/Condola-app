import type { Client } from "pg";
import { FlowError } from "./errors";
import { safeMinor } from "./tenant-payment-history-rules";

/**
 * TEN-68-AC1: the bill that a rent reminder's link names, for somebody who can read the lease's bills themselves. The row
 * policies decide; an id they can't see gives nothing, as one that doesn't exist. A bill that was voided or written off gives
 * way to the newest one of the same month (AC3); without one there is nothing to name and the page is the ordinary 繳款.
 * A credit is an open bill of its own with a negative balance: `balanceMinor` is what is left after the month's credits, 0 when
 * they cover all of it.
 */
export type ReminderBill = { state: "due" | "partial" | "paid"; month: string; balanceMinor: number; dueOn: string };

export async function readReminderBill(client: Client, orgId: string, leaseId: string, invoiceId: string): Promise<ReminderBill | null> {
  const { rows } = await client.query<{ status: string; month: string; balance: string; paid: string; settled: boolean; due_on: string; credit: string }>(
    `SELECT i.status::text,to_char(coalesce(i.period_start,i.due_date),'YYYY-MM') AS month,i.balance_minor::text AS balance,i.paid_minor::text AS paid,i.deposit_settled_minor>0 AS settled,i.due_date::text AS due_on,
      (SELECT coalesce(sum(x.balance_minor),0)::text FROM public.invoices x WHERE x.org_id=i.org_id AND x.lease_id=i.lease_id AND x.status IN ('open','partially_paid') AND x.balance_minor<0
        AND date_trunc('month',coalesce(x.period_start,x.due_date))=date_trunc('month',coalesce(i.period_start,i.due_date))) AS credit
     FROM public.invoices n JOIN public.invoices i ON i.org_id=n.org_id AND i.lease_id=n.lease_id
      AND (i.id=n.id OR (n.status IN ('void','written_off') AND date_trunc('month',coalesce(i.period_start,i.due_date))=date_trunc('month',coalesce(n.period_start,n.due_date))))
     WHERE n.org_id=$1::uuid AND n.lease_id=$2::uuid AND n.id=$3::uuid AND i.status IN ('open','partially_paid','paid')
     ORDER BY i.created_at DESC,i.id DESC LIMIT 1`, [orgId, leaseId, invoiceId]);
  const row = rows[0];
  // Settled from the deposit (MGT-157-AC9): nothing to ask for, and it wasn't paid. The page is the ordinary 繳款.
  if (!row || (row.status === "paid" && row.settled)) return null;
  const balanceMinor = safeMinor(row.balance), state = row.status === "paid" ? "paid" : safeMinor(row.paid) > 0 ? "partial" : "due";
  if (state !== "paid" && balanceMinor <= 0) return null;
  if (!/^\d{4}-\d{2}$/.test(row.month)) throw new FlowError("errors.generic");
  return { state, month: row.month, balanceMinor: state === "paid" ? 0 : Math.max(0, balanceMinor + safeMinor(row.credit)), dueOn: row.due_on };
}

/**
 * The same for a signer whose bill is addressed to another one, and who can't read it: app.signer_reminder_bill answers only for
 * a bill that a reminder to this person named. Null while reports cover everything (the page says that) and on a database
 * without this function yet.
 */
export async function readSignerReminderBill(client: Client, orgId: string, leaseId: string, invoiceId: string): Promise<ReminderBill | null> {
  if ((await client.query<{ present: boolean }>("SELECT to_regprocedure('app.signer_reminder_bill(uuid,uuid,uuid)') IS NOT NULL AS present")).rows[0]?.present !== true) return null;
  const { rows } = await client.query<{ state: string; month: string; balance: string; due_on: string | null }>(
    "SELECT state,month,balance_minor::text AS balance,due_on::text FROM app.signer_reminder_bill($1::uuid,$2::uuid,$3::uuid)", [orgId, leaseId, invoiceId]);
  const row = rows[0];
  if (!row || row.state === "reported" || row.state === "settled") return null;
  if (row.state !== "due" && row.state !== "partial" && row.state !== "paid") throw new FlowError("errors.generic");
  return { state: row.state, month: row.month, balanceMinor: safeMinor(row.balance), dueOn: row.due_on ?? "" };
}
