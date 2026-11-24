// MGT-158-AC22/AC24: input is a local date; stored expiry remains an exclusive ISO instant.
import { EsignDenied } from "./access";
import type { Connection } from "./repo";

/** Strict Gregorian DATE only. Bounds come from the org timezone in PostgreSQL. */
export function signingDeadlineDate3(input: string | undefined, today: string, maximum: string): string {
  if (input === undefined) return maximum;
  const instant = typeof input === "string" && /^\d{4}-\d{2}-\d{2}$/.test(input)
    ? new Date(input + "T00:00:00Z") : new Date(NaN);
  if (!Number.isFinite(instant.getTime()) || instant.toISOString().slice(0, 10) !== input || input < today) {
    throw new EsignDenied("Signing deadline must be in the future");
  }
  if (input > maximum) throw new EsignDenied("Signing deadline over 30 days");
  return input;
}

/** Session org only; PostgreSQL owns timezone/DST conversion for both app and DB guard. */
export async function signingDeadline3(c: Connection, orgId: string, input: string | undefined, at: string): Promise<string> {
  const bounds = await c.query<{ today: string; maximum: string; timezone: string }>(
    `SELECT timezone, ($1::timestamptz AT TIME ZONE timezone)::date::text AS today,
      (($1::timestamptz AT TIME ZONE timezone)::date + 30)::text AS maximum
      FROM organizations WHERE id=$2`, [at, orgId]);
  const org = bounds.rows[0];
  if (!org) throw new EsignDenied("Unavailable");
  const date = signingDeadlineDate3(input, org.today, org.maximum);
  const result = await c.query<{ sign_by: Date }>(
    "SELECT (($1::date + 1)::timestamp AT TIME ZONE $2::text) AS sign_by", [date, org.timezone]);
  return result.rows[0].sign_by.toISOString();
}
