import type { BillRow } from "../lib/b3-today";
import { leaseEndReadForOrg } from "./b124-lease-end";
import { guardEffectiveSession, withEffectiveReadAuthority } from "./b017-custom-role-governance";
import { tx } from "./db";
import { requireOrgScope } from "./org-guard";
import { assertPerm } from "./perms";
import type { Session } from "./types";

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
   AND i.period_start >= date_trunc('month', current_date)::date AND i.period_start < (date_trunc('month', current_date) + interval '1 month')::date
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
