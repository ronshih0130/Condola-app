import type { Client } from "pg";
import type { RestOfBill, TakenDays } from "../i18n/lanes/brand-v3-bill-days";
import { isDay, type BillPeriod } from "../lib/bill-period";
import { guardEffectiveSession, withEffectiveAuthority } from "./b017-custom-role-governance";
import { brandV3ReadForOrg } from "./brand-v3";
import { many, tx } from "./db";
import { addDays } from "./money";
import { requireOrgScope } from "./org-guard";
import { assertPerm } from "./perms";
import { isUuid } from "./repair-rules";
import { readTaipowerPayer } from "./taipower-bill";
import type { Session } from "./types";

/** What of `bill` is taken by `periods`, sorted by their first day. Periods that follow each other without a gap are one. */
export function takenOf(bill: BillPeriod, periods: BillPeriod[]): TakenDays | null {
  const [first, ...more] = periods.filter(period => period.start <= bill.end && period.end >= bill.start);
  if (!first) return null;
  const days = { ...first };
  for (const period of more) if (period.start <= addDays(days.end, 1) && period.end > days.end) days.end = period.end;
  return { days, kind: first.start > bill.start ? "later" : days.end >= bill.end ? "all" : "first" };
}

/** Taipower bills in force of the unit, by their own days or those of the registration that wrote them. */
const bills = (client: Client, orgId: string, unitId: string, bill: BillPeriod) => many<BillPeriod>(client, `SELECT e.period_start::text AS start, e.period_end::text AS "end"
    FROM expenses e LEFT JOIN utility_allocation_runs r ON r.id = e.utility_run_id AND r.org_id = e.org_id
   WHERE e.org_id = $1 AND coalesce(r.unit_id, e.unit_id) = $2 AND e.status IN ('draft', 'submitted', 'approved', 'rejected', 'posted') AND e.period_start <= $4::date AND e.period_end >= $3::date
   ORDER BY e.period_start`, [orgId, unitId, bill.start, bill.end]);

/**
 * MGT-198-AC4c, after a refusal: which of the typed days are registered, or have a Taipower bill, and what the rest needs. Read again and not
 * taken from the address. The refusal itself is assertPeriodFree and assertTaipowerDaysFree. Null: nothing is in the way any more.
 */
export async function takenDays(session: Session, unitId: string, bill: BillPeriod): Promise<{ registered: (TakenDays & { rest: Exclude<RestOfBill, "even"> }) | null; bill: TakenDays | null } | null> {
  if (!isUuid(unitId) || !isDay(bill.start) || !isDay(bill.end) || bill.end < bill.start || !await brandV3ReadForOrg(session.orgId)) return null;
  session = await guardEffectiveSession(session, "stmt.view");
  assertPerm(session, "stmt.view");
  return tx(session.userId, client => withEffectiveAuthority(client, session, "stmt.view", async () => {
    const [unit] = await many<{ property: string }>(client, "SELECT property_id::text AS property FROM units WHERE org_id = $1 AND id = $2", [session.orgId, unitId]);
    if (!unit) return null;
    const registered = takenOf(bill, await many<BillPeriod>(client, `SELECT r.period_start::text AS start, r.period_end::text AS "end" FROM utility_allocation_runs r
      WHERE r.org_id = $1 AND r.unit_id = $2 AND r.status IN ('approved', 'posted', 'pending_repost') AND r.period_start <= $4::date AND r.period_end >= $3::date ORDER BY r.period_start`, [session.orgId, unitId, bill.start, bill.end]));
    const entered = await bills(client, session.orgId, unitId, bill);
    const company = await readTaipowerPayer(client, session.orgId, unit.property) === "company";
    return { bill: takenOf(bill, entered), registered: registered && { ...registered, rest: !company ? "owner" : entered.length ? "rest" : "meter" } };
  }), requireOrgScope(session));
}
