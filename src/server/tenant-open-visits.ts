import { tenantVisits } from "./b088-visit";
import type { TenantRepairView } from "./b090-tenant-lease-repair";
import { logServerError } from "./errors";
import type { Session } from "./types";

/** When somebody comes to the tenant's own open repairs, for the list. After a failed read the list goes by the repair's stage alone. */
export async function openVisits(session: Session, leaseId: string, view: Extract<TenantRepairView, { state: "list" }>) {
  const ids = view.visitsOn ? view.repairs.filter(r => r.stage === "reported" || r.stage === "dispatched").slice(0, 20).map(r => r.id) : [];
  return ids.length ? tenantVisits(session, leaseId, ids).catch(error => { logServerError("tenant_repair_list_visits", error); return []; }) : [];
}
