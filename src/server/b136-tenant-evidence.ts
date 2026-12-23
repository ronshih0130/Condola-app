import "server-only";
import type { Client } from "pg";
import { svc } from "./db";
import { readB136RentStatusOn } from "./b136-rent-status";

type Kind = "rent_due" | "rent_overdue";
type Status = NonNullable<Awaited<ReturnType<typeof readB136RentStatusOn>>>;
export type TenantReminderEvidence = {
  invoiceId: string;
  leaseId: string;
  month: string;
  kind: Kind;
  outcome: Status["status"];
  acceptedAt: Date | null;
  /** Civil date of the scheduled occurrence, including suppressed reminders. */
  scheduledDate: string;
  channels: string[];
};

type OwnedInvoice = Pick<TenantReminderEvidence, "invoiceId" | "leaseId" | "month">;

/** Called only inside the admitted authenticated read-only snapshot. */
export async function readOwnedReminderInvoicesOn(
  client: Client, orgId: string, contactId: string,
): Promise<OwnedInvoice[]> {
  const context = (await client.query<{ allowed: boolean }>(
    `SELECT current_user='authenticated'
       AND current_setting('transaction_read_only')='on'
       AND current_setting('app.active_org_id',true)=$1 AS allowed`, [orgId])).rows[0];
  if (!context?.allowed) return [];
  // The months the 繳款 rows cover (TENANT_MONTHS_START in b3-money-month.ts): five back, this one, and any later month
  // that has a bill, including every eligible bill in each.
  return (await client.query<OwnedInvoice>(`
    WITH calendar AS (
      SELECT (now() AT TIME ZONE timezone)::date AS today
      FROM public.organizations WHERE id=$1
    )
    SELECT DISTINCT i.id::text AS "invoiceId", i.lease_id::text AS "leaseId",
      to_char(date_trunc('month', i.period_start)::date, 'YYYY-MM') AS month
    FROM public.invoices i
    JOIN public.lease_parties lp ON lp.org_id=i.org_id AND lp.lease_id=i.lease_id
    JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
    CROSS JOIN calendar c_today
    WHERE i.org_id=$1 AND lp.contact_id=$2
      AND c.is_tenant AND c.archived_at IS NULL
      AND lp.role IN ('primary','co_tenant')
      AND (i.bill_to_contact_id=$2 OR (i.bill_to_contact_id IS NULL AND lp.role='primary'))
      AND i.status IN ('open','partially_paid') AND i.balance_minor>0
      AND date_trunc('month', i.period_start)::date >= date_trunc('month', c_today.today)::date - interval '5 months'
    ORDER BY month DESC, "invoiceId"`, [orgId, contactId])).rows;
}

/** The authorized read selects the IDs; the service read discloses only
 * app.b136_status's five evidence facts for those IDs. The nonempty list
 * also proves the org and contact matched the ownership predicates. */
export async function readTenantReminderEvidence(
  userId: string, orgId: string, contactId: string, owned: readonly OwnedInvoice[],
): Promise<TenantReminderEvidence[]> {
  if (!owned.length) return [];
  return svc(userId, async client => {
    await client.query("SELECT set_config('app.active_org_id',$1,true)", [orgId]);
    await client.query("SET LOCAL statement_timeout = '2s'");
    const evidence: TenantReminderEvidence[] = [];
    for (const { invoiceId, leaseId, month } of owned) {
      for (const kind of ["rent_due", "rent_overdue"] as const) {
        const status = await readB136RentStatusOn(client, orgId, invoiceId, contactId, kind);
        if (status) evidence.push({
          invoiceId, leaseId, month, kind, outcome: status.status, acceptedAt: status.acceptedAt,
          scheduledDate: status.scheduledDate, channels: status.channels,
        });
      }
    }
    return evidence;
  }, { readOnly: true });
}
