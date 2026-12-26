import type { BillRow } from "../lib/b3-today";
import { leaseEndReadForOrg } from "./b124-lease-end";
import { guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { tx } from "./db";
import { requireOrgScope } from "./org-guard";
import { companyDaySql } from "./paid-date";
import { assertPerm } from "./perms";
import type { Session } from "./types";

/** The first day of the month that 今天 shows: the month it is where the company is, as in the bill preview and on the money page. $1 org. */
export const COMPANY_MONTH_SQL = `(SELECT date_trunc('month', ${companyDaySql("now()")})::date FROM organizations WHERE id = $1)`;

/** This month's bill of every rented space: rentRoll()'s rows, joins and amounts, with only the columns the figure adds up. $1 org. */
export const MONTH_BILLS_SQL = `SELECT coalesce(jsonb_agg(to_jsonb(b)), '[]'::jsonb) AS bills FROM (SELECT p.currency, l.id::text AS lease_id, coalesce(inv.due, 0)::text AS due, coalesce(inv.received, 0)::text AS received
  FROM properties p
  JOIN units u ON u.property_id = p.id
  LEFT JOIN rooms r ON r.unit_id = u.id AND r.archived_at IS NULL AND u.rental_mode = 'by_room'
  JOIN leases l ON l.status IN ('pending_signature','active')
   AND ((r.id IS NOT NULL AND l.target_room_id = r.id) OR (r.id IS NULL AND l.target_unit_id = u.id))
  LEFT JOIN lease_parties lp ON lp.lease_id = l.id AND lp.role = 'primary'
  LEFT JOIN (SELECT i.lease_id, sum(i.total_minor - i.deposit_settled_minor) AS due, sum(i.paid_minor) AS received FROM invoices i
     WHERE i.org_id = $1 AND i.status NOT IN ('void','written_off') AND i.period_start >= ${COMPANY_MONTH_SQL}
       AND i.period_start < (${COMPANY_MONTH_SQL} + interval '1 month')::date
     GROUP BY i.lease_id) inv ON inv.lease_id = l.id
 WHERE p.org_id = $1 AND p.archived_at IS NULL
   AND (u.rental_mode = 'whole_unit' OR r.id IS NOT NULL OR NOT EXISTS (
     SELECT 1 FROM rooms rx WHERE rx.unit_id = u.id AND rx.archived_at IS NULL AND u.rental_mode = 'by_room'))
 ORDER BY p.name, u.label, r.label, l.id) b`;
/** The same bills on their own, for 今天 of a company with custom roles, whose readers ask one by one. */
export async function readMonthBills(input: Session): Promise<(BillRow & { lease_id: string })[]> {
  const session = await guardEffectiveSession(input, "stmt.view");
  assertPerm(session, "stmt.view");
  return tx(session.userId, client => withEffectiveReadAuthority(client, session, "stmt.view", async () =>
    (await client.query<{ bills: (BillRow & { lease_id: string })[] }>(MONTH_BILLS_SQL, [session.orgId])).rows[0].bills), requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
}

/**
 * MGT-157-AC15, only with lease_end_invoices: what the large number of 今天 adds to the rent roll, which only knows who rents now: this
 * month's bills of leases that are over, whatever became of the home, and what was received for a bill before it was written off, as on the
 * money page, which 查來源 opens. What 退租結算 took from the deposit is neither due nor received (MGT-157-AC9). $1 org.
 */
export const ENDED_BILLS_SQL = `SELECT l.id::text AS lease_id, i.currency::text AS currency, sum(x.due)::text AS due, sum(i.paid_minor)::text AS received
  FROM invoices i
  JOIN leases l ON l.id = i.lease_id AND l.org_id = $1
  CROSS JOIN LATERAL (SELECT CASE WHEN i.status = 'written_off' THEN i.paid_minor ELSE i.total_minor - i.deposit_settled_minor END AS due) x
 WHERE i.org_id = $1 AND i.status IN ('open','partially_paid','paid','written_off') AND x.due > 0
   AND i.period_start >= ${COMPANY_MONTH_SQL} AND i.period_start < (${COMPANY_MONTH_SQL} + interval '1 month')::date
   AND (i.status = 'written_off' OR l.status IN ('ended','terminated','cancelled'))
 GROUP BY l.id, i.currency ORDER BY l.id, i.currency`;
export type EndedBill = BillRow & { lease_id: string };

/** A setting that can't be read THROWS: without these bills the number would be smaller, so there is none (readTodayMonthlyTurn). */
export async function readEndedBills(session: Session): Promise<EndedBill[]> {
  if (!await leaseEndReadForOrg(session.orgId)) return [];
  session = await guardEffectiveSession(session, "stmt.view");
  assertPerm(session, "stmt.view");
  return tx(session.userId, client => withEffectiveReadAuthority(client, session, "stmt.view", async () => {
    await client.query("SET LOCAL statement_timeout = '2s'");
    return (await client.query<EndedBill>(ENDED_BILLS_SQL, [session.orgId])).rows;
  }), requireOrgScope(session), { isolation: "repeatable read", readOnly: true });
}

/** A lease is one bill of the month (n／m 筆), so a part received before a write-off joins the lease's own row. */
export function withEndedBills(rows: readonly (BillRow & { lease_id?: string | null })[], ended: readonly EndedBill[]): BillRow[] {
  const left = [...ended];
  const joined = rows.map(row => {
    const at = left.findIndex(bill => bill.lease_id === row.lease_id && bill.currency === row.currency);
    if (at < 0) return row;
    const [bill] = left.splice(at, 1);
    return { ...row, due: String(BigInt(row.due) + BigInt(bill.due)), received: String(BigInt(row.received) + BigInt(bill.received)) };
  });
  return [...joined, ...left];
}
