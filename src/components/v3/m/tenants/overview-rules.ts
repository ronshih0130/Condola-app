import type { OverviewLease } from "../../../../server/b3-tenant-one";
export function currentTenantLease(leases: OverviewLease[]) {
  const active = leases.filter(l => l.status === "active");
  if (active.length) return active.length === 1 ? active[0] : undefined;
  const pending = leases.filter(l => l.status === "pending_signature");
  return pending.length === 1 ? pending[0] : undefined;
}
