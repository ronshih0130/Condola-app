import { guardEffectiveSession } from "./b017-custom-role-governance";
import { svc } from "./db";
import { tenantLeases } from "./queries";
import { isUuid } from "./repair-rules";
import type { Session } from "./types";

/**
 * TEN-64-AC7: the company of one of the reader's own leases, across every company they rent from: a running one (the lease
 * picker's list) or one that has ended. "Not yours" and "does not exist" are the same null. Nothing is written, and the
 * page that opens checks the lease again.
 */
export async function tenantOwnLease(session: Session, leaseId: string): Promise<{ leaseId: string; orgId: string; ended: boolean } | null> {
  if (session.kind !== "tenant" || !isUuid(leaseId)) return null;
  session = await guardEffectiveSession(session, null);
  const wanted = leaseId.toLowerCase();
  const running = (await tenantLeases(session)).find(row => row.lease_id === wanted);
  if (running) return { leaseId: wanted, orgId: running.org_id, ended: false };
  const row = (await svc(session.userId, c => c.query<{ org_id: string }>(
    `SELECT l.org_id::text FROM public.leases l
      WHERE l.id=$1::uuid AND l.status='ended'
        AND EXISTS (SELECT 1 FROM public.lease_parties lp JOIN public.contacts c ON c.org_id=lp.org_id AND c.id=lp.contact_id
          WHERE lp.org_id=l.org_id AND lp.lease_id=l.id AND c.user_id=$2::uuid AND c.is_tenant AND c.archived_at IS NULL)`,
    [wanted, session.userId]), { readOnly: true })).rows[0];
  return row ? { leaseId: wanted, orgId: row.org_id, ended: true } : null;
}
