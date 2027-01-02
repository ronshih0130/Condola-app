import type { Client } from "pg";
import { guardEffectiveSession } from "./b017-custom-role-governance";
import { asService } from "./b109b-run-split";
import { query } from "./db";
import { FlowError } from "./errors";
import type { Session } from "./types";

/** Marks the query of the date check, so a query trace can tell it apart from the payment itself. */
export const PAID_DATE_MARK = "/* paid-date */";

/** The day of a moment where the company is, in a query on organizations. */
export const companyDaySql = (moment: string) => `(${moment} AT TIME ZONE timezone)::date`;
/** Transaction day for an organization ID (a bound parameter or an internal SQL column).
 * Scope timezone to organizations even when the outer query also joins properties. */
export const companyTodaySql = (org: "$1" | "po.org_id" | "o.org_id") =>
  `(SELECT ${companyDaySql("now()")} FROM public.organizations WHERE id = ${org})`;

/** Today where the company is, for staff who record payments. A payment date is judged, and prefilled, on this day. */
export async function companyToday(input: Session): Promise<string> {
  const session = await guardEffectiveSession(input, "pay.record");
  const day = (await query<{ today: string }>(`SELECT ${companyDaySql("clock_timestamp()")}::text AS today FROM organizations WHERE id = $1`, [session.orgId])).rows[0]?.today;
  if (!day) throw new Error("Missing company date");
  return day;
}

/** Why a payment cannot carry this date, or null. A closed month is no reason: the payment keeps its real date. */
export function paidDateProblem(paidOn: string, today: string) {
  const day = new Date(`${paidOn}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(paidOn) || Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== paidOn) return "errors.date";
  return paidOn > today ? "errors.paidFuture" : null;
}

/** Call after the payment is written, in the same transaction, so that a refusal undoes it and a repeat of a saved one passes. */
export async function assertPaidOn(client: Client, orgId: string, paidOn: string) {
  const row = await asService(client, async () => (await client.query<{ today: string }>(
    `${PAID_DATE_MARK} SELECT (clock_timestamp() AT TIME ZONE timezone)::date::text AS today FROM public.organizations WHERE id = $1`, [orgId])).rows[0]);
  if (!row) throw new FlowError("errors.generic");
  const problem = paidDateProblem(paidOn, row.today);
  if (problem) throw new FlowError(problem);
}
