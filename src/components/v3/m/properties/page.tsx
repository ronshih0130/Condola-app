import {m176Call,m176Enabled,type M176StaffView} from "../../../../server/mgt176-payee";
import {readMgt172RoomRows} from "../../../../server/mgt172-room-rows";
import {readPropertyLeaseRents} from "../../../../server/mgt172-room-rows";
import {sharedMeterEntryVisible} from "../../../../server/b109-shared-meter";
import {brandV3EnabledForOrg} from "../../../../server/brand-v3";
import { dailyOpsPanelEnabledForOrg } from "../../../../server/b057-daily-ops-flags";
import {can,noPermHref} from "../../../../server/perms";
import {ArchiveEntryV3} from '../archive/controls';
import {archiveScope} from '../../../../server/record-archive';
import React from "react";
import { notFound } from "next/navigation";
import { brandProperty } from "../../../../server/b3-property";
import { staffInviteVisible, staffInviteEntries, staffInvitePath, staffRoomInviteEntries, staffRoomInvitePath } from "../../../../server/b040-staff-ui";
import { FlowError, logServerError } from "../../../../server/errors";
import type { Session } from "../../../../server/types";
import { PropertyView } from "./property";
import { propertyDetail } from "../../../../server/queries";
import { actionSetMeter, actionPhoneVisibility } from "../../../../server/actions";
import { AuditHistory } from "../../../audit-log";
import { custodianSettingsEnabled } from "../../../../server/b135b-custodian";
import { readPropertyOverview } from "./overview-data";
import { payeeToChoose } from "../../../../server/mgt176-copy";
import { propertyElectricity } from "../utilities/property-electricity";
import { brandV3CustodianCopy } from "../../../../i18n/lanes/brand-v3-custodian";

export type PropertyQuery = {error?:string;audit?:string;created?:string};

export async function PropertyV3Page({session,id,query}:{session:Session;id:string;query:PropertyQuery}) {
  let data;
  let detail;
  let roomRows;
  let invites:{rowId:string;href:string}[]=[];
  let leaseRents:Record<string,{amount:string;currency:string}>|undefined;
  try {
    data=await brandProperty(session,id);
    if(data.state==="ready") detail=await propertyDetail(session,id,true);
    if(data.state==="ready" && detail) roomRows=await readMgt172RoomRows(session,data,detail,true);
    // Audit P-6: without the MGT-172 rows, a let room's rent comes from its lease (same rent roll), never the list price.
    if(!roomRows && data.state==="ready" && !data.archived) leaseRents=await readPropertyLeaseRents(session,id).catch(()=>({}));
    if(!roomRows && data.state==="ready" && data.canInvite && await staffInviteVisible(session)) {
      // Whole-unit rows use the B-040 unit invite. B-102 (MGT-147): each room of a by_room unit has its own invite
      // guidance panel; rooms never share the unit’s lease target here.
      const targets=data.rows.filter(r=>r.kind==="whole_unit");
      if(targets.length) invites=(await staffInviteEntries(session,targets)).map(entry=>({rowId:entry.rowId,href:staffInvitePath(entry.unitId)}));
      const roomRows=data.rows.filter(r=>r.kind==="room");
      if(roomRows.length) {
        const rooms=await staffRoomInviteEntries(session,roomRows);
        invites=[...invites,...rooms.map(entry=>({rowId:entry.rowId,href:staffRoomInvitePath(entry.roomId)}))];
      }
    }
  } catch(error) {
    const forbidden=error instanceof FlowError && error.key==="errors.forbidden";
    if(!forbidden)logServerError("b3_property_page",error);
    return <PropertyView data={{state:forbidden?"forbidden":"unavailable"}} locale={session.locale} id={id} />;
  }
  if(data.state==="not_found" || (data.state==="ready" && !detail)) notFound();
  // B-135(b) PR 4: 物件設定 › 金流設定 for the roles that can read it, only with the custodian flag on (this page is Brand 3.0 only).
  const cc=brandV3CustodianCopy(session.locale);
  const payeeOn=data.state==="ready" && session.kind==="staff" && ["admin","manager","accountant"].includes(session.role??"") && await m176Enabled(session);
  const payee=payeeOn ? await m176Call(session,"read","property",id):null;
  const payeeMissing=payee?.status==="ok" && (payee as unknown as M176StaffView).missing;
  const payeeAgain=payee?.status==="ok" && payeeToChoose(payee as unknown as M176StaffView);
  const custodyOn=data.state==="ready" && session.kind==="staff" && ["admin","manager","accountant"].includes(session.role ?? "") && await custodianSettingsEnabled(session);
  const settingsLinks=(custodyOn || payeeOn)
    ? [{href:`/m/properties/${encodeURIComponent(id)}/financial`,label:cc.financialEntry}] : [];
  // MGT-173-AC5/AC6 (audit P-2): 進階設定 › 公用電表 on R41, behind the shared-meter page's own gate (its route's
  // brand_v3 page flag + sharedMeterView's admission), so the link never leads to a 404 or a no-permission page.
  const advancedMeter=data.state==="ready" && !data.archived && !!roomRows && await brandV3EnabledForOrg(session.orgId).catch(()=>false) && await sharedMeterEntryVisible(session);
  const overview=data.state==="ready" && !data.archived && roomRows
    ? await readPropertyOverview(session,data,roomRows,custodyOn) : undefined;
  // Legacy tickets are readable by native accountants; the daily-ops lane
  // instead requires tickets.update. Never offer a link to a denied lane.
  const repairHistoryAllowed=overview && detail?.repairs.length
    ? !noPermHref("/m/tickets",session) && (can(session,"tickets.update") || !await dailyOpsPanelEnabledForOrg(session.orgId))
    : undefined;
  return <PropertyView data={data} locale={session.locale} id={id} invites={invites} roomRows={roomRows} urgencyFacts={overview?.urgencyFacts} moneyMissing={overview?.moneyMissing} payeeMissing={payeeMissing} payeeAgain={payeeAgain} repairHistoryAllowed={repairHistoryAllowed || false} query={query} settingsLinks={settingsLinks} settingsTitle={cc.settingsTitle}
    leaseRents={leaseRents}
    advancedMeter={advancedMeter}
    electricity={await propertyElectricity(session,id,data.state==="ready" && !data.archived)}
    auditHistory={<AuditHistory table="properties" rowId={id} cursor={query.audit} path={`/m/properties/${id}`} preserve={{ error: query.error }} />}
    archiveEntries={detail ? Object.fromEntries(detail.byRoomUnits.map(unit=>[unit.id,<ArchiveEntryV3 key={unit.id} refValue={{kind:'unit',id:unit.id}} scope={archiveScope(session)} locale={session.locale} role={can(session,"props.edit")?session.role:null} archived={data.state==='ready'&&data.archived}/>])) : undefined}
    legacy={detail ? {session,detail,actionSetMeter,actionPhoneVisibility,archiveEntry:<ArchiveEntryV3 refValue={{kind:'property',id}} scope={archiveScope(session)} locale={session.locale} role={can(session,"props.edit")?session.role:null} archived={detail.property.archiveState==='archived'}/>} : undefined} />;
}
