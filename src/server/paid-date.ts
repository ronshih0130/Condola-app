import type { Client } from "pg";
import { asService } from "./b109b-run-split";
import { query } from "./db";
import { FlowError } from "./errors";
import { monthIsClosed } from "./expenses";

/** Marks the queries of the date check, so a query trace can tell them apart from the payment itself. */
export const PAID_DATE_MARK = "/* paid-date */";

/** Today where the company is. A payment date is judged, and prefilled, on this day. */
export async function companyToday(orgId: string): Promise<string> {
  const day = (await query<{ today: string }>("SELECT (clock_timestamp() AT TIME ZONE timezone)::date::text AS today FROM organizations WHERE id = $1", [orgId])).rows[0]?.today;
  if (!day) throw new Error("Missing company date");
  return day;
}

/** Why a payment cannot carry this date, or null. */
export function paidDateProblem(paidOn: string, today: string, closedThrough: string | null) {
  const day = new Date(`${paidOn}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(paidOn) || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== paidOn) return "errors.date";
  if (paidOn > today) return "errors.paidFuture";
  return monthIsClosed(paidOn, closedThrough) ? "errors.paidMonthClosed" : null;
}

/**
 * Call after the payment is written, in the same transaction. The company row stays locked until commit, so a month
 * close either finishes first and is seen here, or waits for this payment. A tenant cannot read the closed months,
 * so the check reads them as the service role. `kept` is the date a tenant's report already had: correcting the rest of
 * that report stays possible after its month closed.
 */
export async function assertPaidOn(client: Client, orgId: string, paidOn: string, who: "staff" | "tenant", kept: string | null = null) {
  const row = await asService(client, async () => {
    await client.query(`${PAID_DATE_MARK} SELECT 1 FROM public.organizations WHERE id = $1 FOR KEY SHARE`, [orgId]);
    return (await client.query<{ today: string; closed: string | null }>(
      `${PAID_DATE_MARK} SELECT (clock_timestamp() AT TIME ZONE o.timezone)::date::text AS today,
            (SELECT max(period_month)::text FROM public.month_closes WHERE org_id = o.id) AS closed
       FROM public.organizations o WHERE o.id = $1`, [orgId])).rows[0];
  });
  if (!row) throw new FlowError("errors.generic");
  const problem = paidDateProblem(paidOn, row.today, paidOn === kept ? null : row.closed);
  if (problem) throw new FlowError(problem === "errors.paidMonthClosed" && who === "tenant" ? "errors.paidMonthClosedTenant" : problem);
}
