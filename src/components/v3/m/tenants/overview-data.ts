import { can } from "../../../../server/perms";
import type { Session } from "../../../../server/types";
import type { TenantOverview } from "../../../../server/b3-tenant-one";
import { tenantPageInviteV3 } from "../../../../server/invite-card";
import { mostUrgent, type RoomUrgency } from "../properties/overview-rules";
import { readRenewalUrgencies } from "../properties/overview-data";
import { currentTenantLease } from "./overview-rules";

const readers = {tenantPageInviteV3,readRenewalUrgencies};
export async function readTenantPageOverview(session: Session, data:TenantOverview, deps:typeof readers=readers, now=new Date()):Promise<TenantOverview> {
  if(data.state!=="ready" || data.lease?.state!=="ready") return data;
  const leases=data.lease.leases;
  const current = currentTenantLease(leases);
  const live = leases.filter(l=>l.status==="active" || l.status==="pending_signature");
  const invite = session.kind==="staff" && (session.role==="admin" || session.role==="manager") && can(session,"leases.edit") && (current || live.length===0) ? await deps.tenantPageInviteV3(session,data.id,current?.id).catch(()=>null) : null;
  const candidates:RoomUrgency[]=[];
  if(data.payments?.state==="ready") for(const m of data.payments.months) {
    if(m.month===data.payments.currentMonth && (m.status==="overdue" || m.status==="reported")) {
      candidates.push({kind:m.status,roomId:m.leaseId,date:m.dueDate,href:`/m/leases/${encodeURIComponent(m.leaseId)}`});
    }
  }
  if(current && invite?.data.state==="pending" && invite.data.delivery==="rejected") {
    candidates.push({kind:"inviteFailed",roomId:current.id,date:invite.data.sentAt,href:"#tenant-invite"});
  }
  candidates.push(...await deps.readRenewalUrgencies(session,live.map(l=>({id:l.id,leaseId:l.id,leaseStatus:l.status,endDate:l.endDate,renewalStatus:l.renewalStatus})),undefined,now));
  const urgency=mostUrgent(leases.map(l=>({id:l.id,label:l.roomLabel ?? l.place})),candidates);
  return {...data,...(invite?{invite}:{}),...(urgency?{urgency}:{})};
}
