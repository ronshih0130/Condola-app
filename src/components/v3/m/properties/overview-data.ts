import { propertyUrgency, type RoomUrgency } from "./overview-rules";
import { renewalLane } from "../../../../server/b071-renewal-lane";
import { readRenewal } from "../../../../server/b071-renewal";
import { daysBetween, taipeiDate } from "../../../../lib/b071-renewal-ui";
import { readInviteFailureTurns } from "../../../../server/esign/create-signing-state";
import { leaseInviteCardsV3 } from "../../../../server/invite-card";
import { readCustodian } from "../../../../server/b135b-custodian";
import type { Session } from "../../../../server/types";
import type { PropertyReady } from "../../../../server/b3-property";
import type { Mgt172Rooms } from "./room-rows";

/** MGT-173: supplemental reads use only existing admitted readers/flags.
 * No new capability is exposed if the corresponding lane is unavailable. */
const readers = {readCustodian, renewalLane, readRenewal, readInviteFailureTurns, leaseInviteCardsV3};
// The durable signing delivery reader is lease-scoped today. A room-level
// failure can only be attributed by the exact pending invitation, never by
// matching a null lease id (all vacant rooms share that value).
type FailureResult = Awaited<ReturnType<typeof readInviteFailureTurns>>;
type OverviewReaders = Omit<typeof readers,"readInviteFailureTurns"> & {
  readInviteFailureTurns: (session:Session, propertyId:string) => Promise<Exclude<FailureResult,{state:"ready"}> | {
    state:"ready"; rows:(Omit<Extract<FailureResult,{state:"ready"}>["rows"][number],"leaseId"> & {leaseId:string|null})[];
  }>;
};
export async function readPropertyOverview(session:Session,data:PropertyReady,roomRows:Mgt172Rooms|undefined,financialEnabled:boolean,
  deps: OverviewReaders = readers, now = new Date()) {
  const urgencyFacts:RoomUrgency[]=[];
  let moneyMissing=false;
  if(!roomRows || data.archived) return {urgencyFacts,moneyMissing};
  if(financialEnabled) {
    const financial=await deps.readCustodian(session,"property",data.id).catch(()=>null);
    moneyMissing=financial?.status==="ok" && financial.resolved===null;
  }
  const local=propertyUrgency(data.rows,roomRows,[],0);
  if(local?.kind==="overdue" || local?.kind==="reported") return {urgencyFacts,moneyMissing};

  if(roomRows.manage) {
    const failures=await deps.readInviteFailureTurns(session,data.id).catch(()=>null);
    if(failures?.state==="ready") {
      const candidates=failures.rows.flatMap(failure=>{
        const room=roomRows.rows.find(row=>failure.leaseId ? row.leaseId===failure.leaseId
          : !row.leaseId && row.invite?.state==="pending" && row.invite.inviteId===failure.invitationId);
        return room && data.rows.some(row=>row.id===room.id) ? [{failure,roomId:room.id}] : [];
      }).sort((a,b)=>a.failure.failedAt.localeCompare(b.failure.failedAt)
        || data.rows.findIndex(row=>row.id===a.roomId)-data.rows.findIndex(row=>row.id===b.roomId));
      const first=candidates[0];
      if(first) {
        const {failure,roomId}=first;
        // Only the winning failure needs a card read. No lower-priority or
        // duplicate lease queries, and no invented room-level retry route.
        const cards=failure.leaseId ? await deps.leaseInviteCardsV3(session,failure.leaseId).catch(()=>null) : null;
        const hasCard=cards?.some(card=>card.data.state==="pending" && card.data.inviteId===failure.invitationId && card.data.delivery==="rejected");
        urgencyFacts.push({kind:"inviteFailed",roomId,date:failure.failedAt,
          href:hasCard ? `/m/leases/${failure.leaseId}#tenant-invite` : undefined});
        return {urgencyFacts,moneyMissing};
      }
    }
  }
  if(local?.kind==="joined") return {urgencyFacts,moneyMissing};

  urgencyFacts.push(...await readRenewalUrgencies(session,data.rows,deps,now));
  return {urgencyFacts,moneyMissing};
}

export function renewalNeedsIntent(renewal: Awaited<ReturnType<typeof readRenewal>> | null) {
  return renewal?.status==="ready" && renewal.mutable && renewal.intentRevision===0 && renewal.noticeRevision===0
    && Array.isArray(renewal.owners) && renewal.owners.every(owner=>owner && owner.revision===0 && owner.choice==="undecided");
}

// MGT-173 r2 rule shared with the MGT-174 tenant page: the first qualifying
// expiring lease (date order, batches of ten), via the one renewal gateway.
export async function readRenewalUrgencies(session:Session,rows:{id:string;leaseStatus:string|null;leaseId?:string|null;endDate?:string|null;renewalStatus?:string|null}[],
  deps:Pick<typeof readers,"renewalLane"|"readRenewal">=readers,now=new Date()):Promise<RoomUrgency[]> {
  const urgencyFacts:RoomUrgency[]=[];
  // Read in date/room order, with no more than ten concurrent distinct leases.
  // Continue only if a whole batch has no qualifying candidate: a hard total
  // cutoff would incorrectly hide the first eligible lease after that cutoff.
  const today=taipeiDate(now);
  const expiring=rows.filter(row=>row.leaseStatus==="active" && row.leaseId && row.endDate && row.renewalStatus==="none"
    && daysBetween(today,row.endDate)>=0 && daysBetween(today,row.endDate)<=60)
    .sort((a,b)=>a.endDate!.localeCompare(b.endDate!));
  const seen=new Set<string>();
  const unique=expiring.filter(row=>{
    if(seen.has(row.leaseId!)) return false;
    seen.add(row.leaseId!); return true;
  });
  if(unique.length && await deps.renewalLane(session.orgId).catch(()=>"off" as const)==="v3") {
    for(let start=0;start<unique.length;start+=10) {
      const batch=await Promise.all(unique.slice(start,start+10).map(async row=>{
        const renewal=await deps.readRenewal(session,()=>({leaseId:row.leaseId!})).catch(()=>null);
        return renewalNeedsIntent(renewal)
          ? {kind:"renewal" as const,roomId:row.id,date:row.endDate!,href:`/m/leases/${row.leaseId}/renewal`} : undefined;
      }));
      const first=batch.find(item=>item!==undefined);
      if(first) { urgencyFacts.push(first); break; }
    }
  }
  return urgencyFacts;
}
