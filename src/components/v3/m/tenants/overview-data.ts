import { can } from "../../../../server/perms";
import type { Session } from "../../../../server/types";
import type { DirectoryEditView } from "../../../../server/tenant-directory-edit";
import type { TenantOneReady, TenantOverview } from "../../../../server/b3-tenant-one";
import { tenantPageInviteV3 } from "../../../../server/invite-card";
import { mostUrgent, type RoomUrgency } from "../properties/overview-rules";
import { readRenewalUrgencies } from "../properties/overview-data";
import { currentTenantLease, formerTenantLease, currentRoomAssociation } from "./overview-rules";

const readers = {tenantPageInviteV3,readRenewalUrgencies};
export async function readTenantPageOverview(session: Session, data:TenantOverview, deps:typeof readers=readers, now=new Date()):Promise<TenantOverview> {
  if(data.state!=="ready" || data.lease?.state!=="ready") return data;
  const leases=data.lease.leases;
  const current = currentTenantLease(leases);
  const live = leases.filter(l=>l.status==="active" || l.status==="pending_signature");
  const manage = session.kind==="staff" && (session.role==="admin" || session.role==="manager") && can(session,"leases.edit");
  const invite = currentRoomAssociation(manage && (current || live.length===0) ? await deps.tenantPageInviteV3(session,data.id,current?.id).catch(()=>null) : null, formerTenantLease(leases));
  const rows=live.map(l=>({id:l.id,label:l.roomLabel ?? l.place}));
  if (invite?.targetId && invite.place) rows.push({id:invite.targetId,label:invite.place});
  const candidates:RoomUrgency[]=[];
  if(data.payments?.state==="ready") for(const m of data.payments.months) {
    if(m.month===data.payments.currentMonth && (m.status==="overdue" || m.status==="reported")) {
      candidates.push({kind:m.status,roomId:m.leaseId,date:m.dueDate,href:`/m/leases/${encodeURIComponent(m.leaseId)}`});
    }
  }
  if(invite?.data.state==="pending" && invite.data.delivery==="rejected" && (current || invite.targetId)) {
    candidates.push({kind:"inviteFailed",roomId:current?.id ?? invite.targetId!,date:invite.data.sentAt,href:"#tenant-invite"});
  }
  if(manage && live.length) candidates.push(...await deps.readRenewalUrgencies(session,live.map(l=>({id:l.id,leaseId:l.id,leaseStatus:l.status,endDate:l.endDate,renewalStatus:l.renewalStatus})),undefined,now).catch(()=>[]));
  const urgency=mostUrgent(rows,candidates);
  const base={...data};
  delete base.invite; delete base.urgency; delete base.canCreateLease;
  return {...base,...(manage && live.length===0 ? {canCreateLease:true as const}:{}),...(invite?{invite}:{}),...(urgency?{urgency}:{})};
}

// MGT-177-AC9. The plain page and the issue action must agree on a single
// current target. Never infer a room from the posted form or a former lease.
export async function correctedTenantInvite(session: Session, data: TenantOneReady, view: DirectoryEditView) {
  if (!data.canViewContact || (view.state!=="enabled" && view.state!=="notice") || !view.withdrawn || view.contactId!==data.id) return;
  const lease=currentTenantLease(data.leases);
  if (!lease && data.leases.some(l=>l.status==="active" || l.status==="pending_signature")) return;
  const invite=await tenantPageInviteV3(session,data.id,lease?.id);
  return invite?.data.state==="none" ? invite : undefined;
}
