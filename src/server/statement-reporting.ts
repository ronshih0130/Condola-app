import { one, tx } from "./db";
import { requireOrgScope } from "./org-guard";
import { formatInZone } from "./time";
import type { Session } from "./types";

// MGT-182a. Shared by PostgreSQL and JS. Calendar months have no UTC offset.
export const STATEMENT_MONTH = /^(?!0000)[0-9]{4}-(0[1-9]|1[0-2])$/;

// Embed in the scoped organization read (alias o) in each accounting snapshot.
// Only the validated string can reach the cast. An absent key yields NULL.
export const REPORTING_START_SQL = `CASE
  WHEN o.settings->>'reporting_start_month' ~ '${STATEMENT_MONTH.source}'
  THEN ((o.settings->>'reporting_start_month') || '-01')::date END`;

export async function currentStatementMonth(session: Session, now = new Date(), transaction = tx) {
  const { timezone } = await transaction(session.userId, client => one<{ timezone: string }>(client,
    "SELECT timezone FROM public.organizations WHERE id=$1", [session.orgId]), requireOrgScope(session), { readOnly: true });
  return formatInZone(now, timezone).slice(0, 7);
}
