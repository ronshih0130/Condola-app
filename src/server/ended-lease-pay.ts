import { guardEffectiveSession, withEffectiveAuthority } from "@/server/b017-custom-role-governance";
import { tx } from "./db";
import { logServerError } from "./errors";
import { readTenantLeaseDueOrNull } from "./tenant-lease-due";
import type { Session } from "./types";

export type EndedLeaseDue = { state: "ready"; currency: string; balanceMinor: number; pendingMinor: number } | { state: "unavailable" };

/**
 * TEN-59-AC1: what is still owed on a lease that has ended, and how much of it is reported and waiting, for the whole
 * lease. The page calls this only for a lease tenantEndedLeaseDetail has admitted; the projection checks the tenant again.
 */
export async function endedLeaseDue(s: Session, leaseId: string): Promise<EndedLeaseDue> {
  try {
    s = await guardEffectiveSession(s, null);
    return await tx(s.userId, async c => withEffectiveAuthority(c, s, null, async () => {
      const due = await readTenantLeaseDueOrNull(c, s.orgId, leaseId);
      const lease = await c.query<{ currency: string }>("SELECT currency::text FROM public.leases WHERE org_id=$1::uuid AND id=$2::uuid AND status='ended'", [s.orgId, leaseId]);
      return due && lease.rows[0] ? { state: "ready" as const, currency: lease.rows[0].currency, balanceMinor: due.balanceMinor, pendingMinor: due.pendingMinor } : { state: "unavailable" as const };
    }), { orgId: s.orgId, environment: s.environment }, { readOnly: true });
  } catch (error) {
    logServerError("ended_lease_due", error);
    return { state: "unavailable" };
  }
}
