import { guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { tx } from "./db";
import { requireOrgScope } from "./org-guard";
import { assertPerm } from "./perms";
import { COMPANY_MONTH_SQL } from "./today-ended-bills";
import type { MonthBills } from "../lib/b3-today";
import type { Session } from "./types";

/** MGT-169 item 9, the planners' own rule: l is over before the month m (first, next), no day is recorded, and the next lease of the same home
 * has started. $1 org. An announced day is the caller's to ask. */
export const NEXT_LEASE_STARTED_SQL = `l.moved_out_on IS NULL AND l.terminated_on IS NULL AND l.end_date < m.first AND EXISTS (SELECT 1 FROM leases n
        WHERE n.org_id = $1 AND n.unit_id = l.unit_id AND n.id <> l.id
          AND (n.target_room_id = l.target_room_id OR n.target_unit_id IS NOT NULL OR l.target_unit_id IS NOT NULL)
          AND n.start_date > l.end_date AND n.start_date < m.next
          AND (n.status IN ('active','ended','terminated') OR n.status = 'pending_signature' AND (n.signed_at IS NOT NULL OR n.esign_status = 'fully_signed'))
          AND coalesce(n.moved_out_on, n.terminated_on, CASE WHEN n.status IN ('ended','terminated') THEN n.end_date END, 'infinity'::date) > n.start_date)`;

/**
 * MGT-233-AC2: of the leases that owe rent this month, how many have their bill and how many have none. $1 org. The bill
 * preview's own rule for who gets one, without its planner: active, started by the month's last day, not over before its
 * first day.
 *  - billed: a rent bill of this month that stands.
 *  - missing: no rent bill of this month in any state (a stopped or written-off one is not made again), paid monthly in TWD,
 *    rent not 0, and not imported in this calendar month: that rent was usually collected before (AC7).
 * A bill for the deposit or the electricity alone asks for no rent, so the preview still makes the month's bill, and the
 * lease is missing. Whatever else keeps the preview from making a bill (no payer, a rent with cents) can be put right, so
 * those leases are missing too. An announced move-out is asked for once, for the whole company. A lease that ended before the month, without a
 * recorded or announced day, gets no bill once the next lease of the same home has started (MGT-169 item 9; the planners' own rule), so it
 * isn't missing either.
 */
const countSql = (first: string) => `WITH m AS (SELECT d AS first, (d + interval '1 month')::date AS next, daterange(d, (d + interval '1 month')::date, '[)') AS period
    FROM (SELECT ${first} AS d) t),
  due AS MATERIALIZED (SELECT l.id, l.start_date, l.moved_out_on IS NULL AND l.terminated_on IS NULL AS staying, bill.id IS NOT NULL AS any_bill, coalesce(bill.stands, false) AS stands,
      l.rent_frequency = 'monthly' AND l.currency = 'TWD' AND l.rent_amount_minor <> 0
        AND NOT (l.esign_status = 'imported' AND (l.created_at AT TIME ZONE o.timezone)::date >= m.first) AS asks,
      ${NEXT_LEASE_STARTED_SQL} AS relet
    FROM m JOIN organizations o ON o.id = $1 JOIN leases l ON l.org_id = $1 AND l.status = 'active' AND l.start_date < m.next
    JOIN properties p ON p.id = l.property_id AND p.org_id = $1 AND p.archived_at IS NULL
    LEFT JOIN LATERAL (SELECT i.id, i.status IN ('open','partially_paid','paid') AS stands
       FROM invoices i JOIN invoice_lines il ON il.org_id = $1 AND il.invoice_id = i.id AND il.charge_type = 'rent'
      WHERE i.org_id = $1 AND i.lease_id = l.id AND CASE WHEN il.service_period IS NULL OR isempty(il.service_period)
        THEN (i.period_start >= m.first AND i.period_start < m.next) OR (i.source = 'move_in' AND l.start_date >= m.first)
        ELSE il.service_period && m.period END
      ORDER BY stands DESC LIMIT 1) bill ON true
   WHERE NOT coalesce(coalesce(l.moved_out_on, l.terminated_on) >= l.start_date AND coalesce(l.moved_out_on, l.terminated_on) < m.first, false)),
  announced AS MATERIALIZED (SELECT n.lease_id, n.planned_on < m.first AS gone FROM m, app.b089_effective_move_out_notices($1, current_date) n JOIN due d ON d.id = n.lease_id
    WHERE d.staying AND n.planned_on >= d.start_date)
SELECT jsonb_build_object('billed', count(*) FILTER (WHERE d.stands), 'missing', count(*) FILTER (WHERE NOT d.any_bill AND d.asks AND NOT (d.relet AND a.lease_id IS NULL))) AS counts
  FROM due d LEFT JOIN announced a ON a.lease_id = d.id WHERE a.gone IS NOT TRUE`;
/** For 今天, by the calendar of its own month figure. */
export const LEASES_WITHOUT_BILL_SQL = countSql(COMPANY_MONTH_SQL);

/** The same counts on their own: for the money page, which names its month (YYYY-MM), and for 今天 of a company with custom
 * roles, whose readers ask one by one. */
export async function readLeasesWithoutBill(input: Session, month?: string): Promise<MonthBills> {
  const session = await guardEffectiveSession(input, "stmt.view");
  assertPerm(session, "stmt.view");
  return tx(session.userId, client => withEffectiveReadAuthority(client, session, "stmt.view", async () => {
    // The last statement of this transaction, so the limit holds for no other one.
    await client.query("SET LOCAL statement_timeout = '1s'");
    return (await client.query<{ counts: MonthBills }>(month ? countSql("$2::date") : LEASES_WITHOUT_BILL_SQL, month ? [session.orgId, `${month}-01`] : [session.orgId])).rows[0].counts;
  }), requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
}
