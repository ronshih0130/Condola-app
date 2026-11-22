import { redirect } from "next/navigation";
import { tenantLeases } from "@/server/queries";
import { getSession } from "@/server/session";
import type { Session } from "@/server/types";

/**
 * The tenant's selected lease. A page that already read the session (to read a flag first) passes it in.
 * B-064 (r5 §5.2): a notification landing passes the lease it is about (`requested`); it is used only when the tenant
 * holds it, whatever the selection cookie says. Callers that pass none behave exactly as before.
 */
export async function selectedLease(current?: Session, requested?: string) {
  const session = current ?? await getSession();
  const leases = await tenantLeases(session);
  const explicit = requested ? leases.find((item) => item.lease_id === requested) : undefined;
  if (explicit) return { session, lease: explicit };
  if (leases.length > 1 && !session.leaseId) redirect("/t");
  const lease = leases.find((item) => item.lease_id === session.leaseId) ?? leases[0] ?? null;
  return { session, lease };
}
