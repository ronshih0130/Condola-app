import { guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { tx } from "./db";
import { requireOrgScope } from "./org-guard";
import { assertPerm } from "./perms";
import type { Session } from "./types";

/**
 * MGT-233-AC2: how many leases should have a bill this month and have none. $1 org. The bill preview's own rule for who gets
 * one, without its planner: active, started by the month's last day, not over before its first day, paid monthly in TWD, and
 * no rent bill of this month in any state (a stopped or written-off one is not made again). A bill for the deposit or the
 * electricity alone asks for no rent, so the preview still makes the month's bill, and the lease counts. Whatever else keeps the preview from making
 * a bill (no payer, a rent with cents) can be put right, so those leases count too.
 * An announced move-out is asked for last: only for leases that are otherwise without a bill.
 */
export const LEASES_WITHOUT_BILL_SQL = `WITH m AS (SELECT d AS first, (d + interval '1 month')::date AS next, daterange(d, (d + interval '1 month')::date, '[)') AS period
    FROM (SELECT date_trunc('month', current_date)::date AS d) t),
  missing AS MATERIALIZED (SELECT l.id, l.start_date, m.first, l.moved_out_on IS NULL AND l.terminated_on IS NULL AS staying
    FROM m JOIN leases l ON l.org_id = $1 AND l.status = 'active' AND l.start_date < m.next
     AND l.rent_frequency = 'monthly' AND l.currency = 'TWD' AND l.rent_amount_minor <> 0
    JOIN properties p ON p.id = l.property_id AND p.org_id = $1 AND p.archived_at IS NULL
   WHERE NOT coalesce(coalesce(l.moved_out_on, l.terminated_on) >= l.start_date AND coalesce(l.moved_out_on, l.terminated_on) < m.first, false)
     AND NOT EXISTS (SELECT 1 FROM invoices i JOIN invoice_lines il ON il.org_id = $1 AND il.invoice_id = i.id AND il.charge_type = 'rent'
       WHERE i.org_id = $1 AND i.lease_id = l.id AND CASE WHEN il.service_period IS NULL OR isempty(il.service_period)
         THEN (i.period_start >= m.first AND i.period_start < m.next) OR (i.source = 'move_in' AND l.start_date >= m.first)
         ELSE il.service_period && m.period END))
SELECT count(*)::int AS missing FROM missing l WHERE NOT l.staying OR NOT EXISTS (
  SELECT 1 FROM app.b089_effective_move_out_notices($1, current_date) n WHERE n.lease_id = l.id AND n.planned_on >= l.start_date AND n.planned_on < l.first)`;

/** The same number for a company with custom roles, whose 今天 asks each reader on its own. */
export async function readLeasesWithoutBill(input: Session): Promise<number> {
  const session = await guardEffectiveSession(input, "stmt.view");
  assertPerm(session, "stmt.view");
  return tx(session.userId, client => withEffectiveReadAuthority(client, session, "stmt.view", async () => {
    await client.query("SET LOCAL statement_timeout = '5s'");
    return (await client.query<{ missing: number }>(LEASES_WITHOUT_BILL_SQL, [session.orgId])).rows[0].missing;
  }), requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
}
