import "server-only";
import type { Client } from "pg";
import { readB136RentStatusOn } from "./b136-rent-status";

type Kind = "rent_due" | "rent_overdue";
type Status = NonNullable<Awaited<ReturnType<typeof readB136RentStatusOn>>>;
export type TenantReminderEvidence = {
  invoiceId: string;
  kind: Kind;
  outcome: Status["status"];
  acceptedAt: Date | null;
  scheduledDate: string;
  channels: string[];
};

/** Called only inside the admitted tenant overview read-only snapshot.
 * Prove ownership as authenticated before elevating on the same connection. */
export async function readTenantReminderEvidenceOn(
  client: Client, orgId: string, contactId: string, invoiceIds: string[],
): Promise<TenantReminderEvidence[]> {
  const context = (await client.query<{ allowed: boolean }>(
    `SELECT current_user='authenticated'
       AND current_setting('transaction_read_only')='on'
       AND current_setting('app.active_org_id',true)=$1 AS allowed`, [orgId])).rows[0];
  if (!context?.allowed) return [];
  const owned = (await client.query<{ invoiceId: string }>(`
    SELECT DISTINCT i.id::text AS "invoiceId"
    FROM public.invoices i
    JOIN public.lease_parties lp ON lp.org_id=i.org_id AND lp.lease_id=i.lease_id
    JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
    WHERE i.org_id=$1 AND i.id=ANY($2::uuid[]) AND lp.contact_id=$3
      AND c.is_tenant AND c.archived_at IS NULL
      AND lp.role IN ('primary','co_tenant')
      AND (i.bill_to_contact_id=$3 OR (i.bill_to_contact_id IS NULL AND lp.role='primary'))
      AND i.status IN ('open','partially_paid') AND i.balance_minor>0
    ORDER BY "invoiceId"`, [orgId, invoiceIds, contactId])).rows;
  if (!owned.length) return [];

  await client.query("SET LOCAL ROLE service_role");
  const evidence: TenantReminderEvidence[] = [];
  for (const { invoiceId } of owned) {
    for (const kind of ["rent_due", "rent_overdue"] as const) {
      const status = await readB136RentStatusOn(client, orgId, invoiceId, contactId, kind);
      if (status) evidence.push({
        invoiceId, kind, outcome: status.status, acceptedAt: status.acceptedAt,
        scheduledDate: status.scheduledDate, channels: status.channels,
      });
    }
  }
  // On query failure the enclosing tx rolls back; no further work runs elevated.
  await client.query("SET LOCAL ROLE authenticated");
  return evidence;
}
