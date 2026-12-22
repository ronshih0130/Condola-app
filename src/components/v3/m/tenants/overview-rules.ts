import type { OverviewLease } from "../../../../server/b3-tenant-one";
export function currentTenantLease<T extends {status:string}>(leases: T[]) {
  const active = leases.filter(l => l.status === "active");
  if (active.length) return active.length === 1 ? active[0] : undefined;
  const pending = leases.filter(l => l.status === "pending_signature");
  return pending.length === 1 ? pending[0] : undefined;
}

export function formerTenantLease(leases: OverviewLease[]) {
  if (leases.some(l=>l.status==="active" || l.status==="pending_signature")) return undefined;
  return leases.filter(l=>(l.status==="ended" || l.status==="terminated") && l.movedOutDate)
    .sort((a,b)=>b.movedOutDate!.localeCompare(a.movedOutDate!))[0];
}

/** An undated pre-lease association cannot supersede a known move-out. */
export function currentRoomAssociation(invite: import("../../../../server/invite-card").TenantPageInvite | null | undefined, former: OverviewLease | undefined) {
  return invite && (!former || !invite.targetId || (invite.associationDate && invite.associationDate > former.movedOutDate!)) ? invite : undefined;
}
