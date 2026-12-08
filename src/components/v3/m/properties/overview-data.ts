import type { RoomUrgency } from "./overview-rules";
import { renewalLane } from "../../../../server/b071-renewal-lane";
import { renewalComparisonView } from "../../../../server/renewal-comparison";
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
const readers = {readCustodian, renewalLane, readRenewal, renewalComparisonView, readInviteFailureTurns, leaseInviteCardsV3};
export async function readPropertyOverview(session:Session,data:PropertyReady,roomRows:Mgt172Rooms|undefined,financialEnabled:boolean,
  deps: typeof readers = readers, now = new Date()) {
  const urgencyFacts:RoomUrgency[]=[];
  let moneyMissing=false;
  if(financialEnabled) {
    const financial=await deps.readCustodian(session,"property",data.id).catch(()=>null);
    moneyMissing=financial?.status==="ok" && financial.resolved===null;
  }
  urgencyFacts.push(...await readRenewalUrgencies(session,data.rows,deps,now));
  if(roomRows?.manage) {
    const failures=await deps.readInviteFailureTurns(session,data.id);
    if(failures.state==="ready") for(const failure of failures.rows) {
      const room=roomRows.rows.find(row=>row.leaseId===failure.leaseId);
      if(!room) continue;
      const cards=await deps.leaseInviteCardsV3(session,failure.leaseId).catch(()=>null);
      const hasCard=cards?.some(card=>card.data.state==="pending" && card.data.inviteId===failure.invitationId && card.data.delivery==="rejected");
      urgencyFacts.push({kind:"inviteFailed",roomId:room.id,date:failure.failedAt,href:hasCard?`/m/leases/${failure.leaseId}#tenant-invite`:undefined});
    }
  }
  return {urgencyFacts,moneyMissing};
}

// Same renewal gateway and 60-day/no-intent rule for both property and tenant pages.
export async function readRenewalUrgencies(session:Session,rows:{id:string;leaseStatus:string|null;leaseId?:string|null;endDate?:string|null;renewalStatus?:string|null}[],
  deps:Pick<typeof readers,"renewalLane"|"readRenewal"|"renewalComparisonView">=readers,now=new Date()) {
  const urgencyFacts:RoomUrgency[]=[];
  // MGT-173: reuse the selected property lease and its existing renewal gateway.
  const today=taipeiDate(now);
  const expiring=rows.filter(row=>row.leaseStatus==="active" && row.leaseId && row.endDate
    && daysBetween(today,row.endDate)>=0 && daysBetween(today,row.endDate)<=60);
  if(expiring.length) {
    const lane=await deps.renewalLane(session.orgId).catch(()=>"off" as const);
    for(const row of expiring) {
      if(lane==="v3") {
        const renewal=await deps.readRenewal(session,()=>({leaseId:row.leaseId!})).catch(()=>null);
        if(renewal?.status==="ready" && renewal.mutable && renewal.intentRevision===0 && renewal.noticeRevision===0
          && Array.isArray(renewal.owners) && renewal.owners.every(owner=>owner && owner.revision===0 && owner.choice!=="renew")) {
          urgencyFacts.push({kind:"renewal",roomId:row.id,date:row.endDate!,href:`/m/leases/${row.leaseId}/renewal`});
        }
      } else if(row.renewalStatus==="none" || row.renewalStatus==="reminder_sent") {
        const legacyReady=lane==="legacy" && await deps.renewalComparisonView(session,row.leaseId!).catch(()=>null);
        urgencyFacts.push({kind:"renewal",roomId:row.id,date:row.endDate!,href:legacyReady?`/m/leases/${row.leaseId}/renewal`:undefined});
      }
    }
  }
  return urgencyFacts;
}
