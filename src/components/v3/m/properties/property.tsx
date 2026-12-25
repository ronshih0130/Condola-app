import { Mgt172RoomRows, type Mgt172Rooms } from "./room-rows";
import { mgt179OpenUnits } from "../../../../server/mgt179-room-new-rules";
import { ManagerStatusTag } from "../status-tag";
import React from "react";
import { PropertyCreatedToast } from "./created-toast";
import Link from "@/components/link";
import { makeT, type Locale } from "../../../../i18n";
import { propertyCopy } from "../../../../i18n/lanes/brand-v3-property";
import type { PropertyResult } from "../../../../server/b3-property";
import { displaySampleName } from "../../../../server/sandbox-data";
import { archiveCopy } from "../../../../i18n/record-archive";
import { EmptyState } from "../../../empty-state";
import { ErrorBanner } from "../../../ui";
import { ArchiveEntry } from "../../../record-archive-entry";
import { moneyLabel } from "../../../../server/format";
import type { PropertyQuery } from "./page";
import { PropertyOverview } from "./overview";
import type { RoomUrgency } from "./overview-rules";
import { PropertyLegacyControls, type LegacyPropertyControls } from "./legacy-controls";
import { mgt172ListPrice } from "./room-row-rules";
import { can } from "../../../../server/perms";
import { mgt178RoomHrefs } from "./room-page-rules";

export function PropertyLoading({locale}:{locale:Locale}) {
  const c=propertyCopy(locale);
  return <section className="v3-property" aria-busy="true" aria-label={c.loading}>
    <p role="status">{c.loading}</p><div className="v3-property-skeleton" aria-hidden="true" />
  </section>;
}
export function PropertyView({data,locale,id,invites=[],legacy,query={},auditHistory,archiveEntries,settingsLinks=[],settingsTitle,roomRows,urgencyFacts=[],moneyMissing=false,payeeMissing=false,payeeAgain=false,repairHistoryAllowed,leaseRents,advancedMeter=false,electricity}:{
  data:PropertyResult | {state:"forbidden"};locale:Locale;id:string;invites?:{rowId:string;href:string}[];
  archiveEntries?:Record<string,React.ReactNode>;legacy?:LegacyPropertyControls;query?:PropertyQuery;auditHistory?:React.ReactNode;
  /** R2-PROP 物件設定 rows that exist today (B-135(b): 金流設定 behind its flag). */
  settingsLinks?:{href:string;label:string}[];settingsTitle?:string;roomRows?:Mgt172Rooms;urgencyFacts?:RoomUrgency[];moneyMissing?:boolean;payeeMissing?:boolean;payeeAgain?:boolean;repairHistoryAllowed?:boolean;
  /** Audit P-6: lease rents by room, from the page's admitted rent-roll read. When supplied, a let room shows its
   * lease rent and an unpriced room 「—」 (PLT-58-AC7); without it the row keeps the saved list price. */
  leaseRents?:Record<string,{amount:string;currency:string}>;
  /** MGT-173-AC5/AC6: the shared-meter page is open to this viewer; R41 links to it instead of the inline form. */
  advancedMeter?:boolean;
  /** MGT-198-AC2: 電費 › 台電帳單由誰繳. */
  electricity?:React.ReactNode;
}) {
  const c=propertyCopy(locale);
  const t=makeT(locale);
  if(data.state!=="ready") return <section className="v3-property"><h1>{c.title}</h1>
    {data.state==="forbidden" ? <p role="status">{c.permission}</p> : <div role="alert"><p>{c.failed}</p>
      <Link className="btn" href={`/m/properties/${encodeURIComponent(id)}`}>{c.retry}</Link></div>}</section>;
  const groups = roomRows && legacy && !data.archived && new Set([...data.rows.map(row=>row.unitId),...legacy.detail.byRoomUnits.map(unit=>unit.id)]).size > 1
    ? Object.fromEntries(data.rows.map(row=>[row.id,{id:row.unitId,label:displaySampleName(row.unitLabel)}])) : undefined;
  // MGT-179-AC1: a 分房 戶 whose rooms are all archived keeps R41's card (and its 「新增房間」) rather than the empty state,
  // so the next room can be added; the card shows the empty state itself. One host for both keeps AC3's toast across the refresh.
  const rooms = roomRows && (data.rows.length || (roomRows.addRoom && mgt179OpenUnits(roomRows.addRoom.units).length)) ? <>
      {/* eslint-disable-next-line @next/next/no-css-tags */}
      <link rel="stylesheet" href="/brand/v3/invite-card.css"/>
      <Mgt172RoomRows data={roomRows} locale={locale} groups={groups} roomHref={legacy && !data.archived && can(legacy.session,"props.edit") ? mgt178RoomHrefs(data.rows) : undefined}/>
    </> : !data.rows.length ? <div className="v3-property-card v3-property-empty"><EmptyState id="UNIT" locale={locale} /></div> : <>
      <div className="v3-property-card"><table className="v3-property-table">
        <thead><tr><th scope="col">{c.room}</th><th scope="col">{c.type}</th><th scope="col">{c.status}</th><th scope="col">{c.pending}</th>
          {data.canInvite && invites.length>0 && <th scope="col">{c.invite}</th>}</tr></thead>
        <tbody>{data.rows.map((row,index)=>{
          const invite=data.canInvite && !data.archived ? invites.find(i=>i.rowId===row.id) : undefined;
          const roomType=row.kind==="whole_unit" ? c.whole : c[row.roomType as "suite"|"shared_bath"|"studio"|"other"|"whole_home"] ?? c.unspecified;
          // The one lease the room shows (MGT-202-AC5c), and none once its tenant has left (MGT-231).
          const lease=row.kind==="room" && row.leaseId && !row.tenantLeft ? legacy?.detail.rooms.find(room=>room.id===row.id && room.lease_id===row.leaseId) : undefined;
          const saved=row.kind==="room" ? legacy?.detail.rooms.find(room=>room.id===row.id) : legacy?.detail.wholes.find(unit=>unit.id===row.id);
          return <React.Fragment key={row.id}>{groups?.[row.id] && groups[row.id].id!==groups[data.rows[index-1]?.id]?.id && <tr><th className="v3-property-group" colSpan={data.canInvite && invites.length>0 ? 5 : 4}>{groups[row.id].label}</th></tr>}<tr data-testid={row.kind==="whole_unit" ? "whole-unit-saved" : undefined}>
            <th scope="row">{row.kind==="room" && <span className="v3-property-unit">{displaySampleName(row.unitLabel)}</span>}
              {displaySampleName(row.label.trim()) || c.whole}
              {saved && legacy && <span className="small muted v3-property-rent">{!leaseRents ? moneyLabel(Number(saved.base_rent_minor),legacy.detail.property.currency,locale)
                : row.leaseStatus ? leaseRents[row.id] ? moneyLabel(leaseRents[row.id].amount,leaseRents[row.id].currency,locale) : "—"
                : mgt172ListPrice(saved.base_rent_minor) ? moneyLabel(Number(saved.base_rent_minor),legacy.detail.property.currency,locale) : "—"}</span>}
              {row.kind==="room" && saved && !lease && <span className="chip bad">{t("i_vacant")}</span>}
              {lease && <Link className="v3-property-room-lease" href={`/m/leases/${lease.lease_id}`}>{displaySampleName(lease.tenant || "")}</Link>}</th>
            <td data-label={c.type}>{roomType}</td><td data-label={c.status}><ManagerStatusTag status={propertyCopy("zh-TW")[row.status]}>{c[row.status]}</ManagerStatusTag></td>
            <td data-label={c.pending}><details open={row.pending.length>0 || row.unknown.length>0}>
              <summary>{row.unknown.length ? c.unknown : row.pending.length ? `${c.pending} ${row.pending.length}` : c.done}</summary>
              <ul aria-label={c.details}>{row.tasks.map(task=><li key={task.key}>
                {c.tasks[task.key]} · {task.ready===null ? c.unknown : task.ready ? c.complete : c.pending}
              </li>)}</ul>
            </details></td>
            {data.canInvite && invites.length>0 && <td>{invite && <a className="btn" href={invite.href} aria-label={`${row.unitLabel} ${row.label || c.whole} ${c.invite}`}>{c.invite}</a>}</td>}
          </tr></React.Fragment>;
        })}</tbody>
      </table></div></>;
  // MGT-173: the live property host always supplies detail. Keep the archived
  // presentation and the old standalone projection for existing callers.
  if (roomRows && legacy && !data.archived) return <PropertyOverview {...{data,locale,id,legacy,query,auditHistory,settingsLinks,roomRows,urgencyFacts,moneyMissing,payeeMissing,payeeAgain,rooms,repairHistoryAllowed,advancedMeter,electricity}} />;
  const values={name:displaySampleName(data.name),n:data.rooms,k:data.pending,occupied:data.occupied,rooms:data.rooms};
  const format=(text:string)=>text.replace(/\{(name|n|k|occupied|rooms)\}/g,(_,key:keyof typeof values)=>String(values[key]));
  return <section className="v3-property" data-testid="v3-property">
    <Link className="v3-property-back" href="/m/properties">{t("s_e03a6ec")}</Link>
    <header className="v3-property-lead"><h1>{format(data.unknown ? c.leadPartial : c.lead)}</h1>
      {data.rooms>0 && <p className="num">{format(c.occupancy)}</p>}
      {data.unknown>0 && <p>{c.incomplete}</p>}
      {data.archived && <p>{archiveCopy(locale).archived}</p>}
      {legacy && <p className="muted">{legacy.detail.property.address_display}</p>}
    </header>
    {query.created === "1" && <p className="alert ok" data-testid="property-created">{t("i_created_prop")}</p>}
    {query.created === "v3" && <PropertyCreatedToast name={displaySampleName(data.name)} />}
    <ErrorBanner t={t} error={query.error} />
    {legacy && <div className="v3-property-card v3-property-legacy">
      <h3>{t("s_a757163")}</h3>
      {legacy.detail.byRoomUnits.map(unit=><div className="n" key={unit.id} data-testid="by-room-unit">
        <b>{displaySampleName(unit.label)}</b><span className="sp" />
        {archiveEntries ? archiveEntries[unit.id] : <ArchiveEntry refValue={{kind:"unit",id:unit.id}} locale={locale} />}
      </div>)}
    </div>}
    {rooms}
    {electricity}
    {settingsLinks.length>0 && <nav className="v3-property-card v3-property-settings" aria-label={settingsTitle} data-testid="property-settings">
      <h3>{settingsTitle}</h3>
      {settingsLinks.map(link=><Link key={link.href} className="v3-property-settings-row" href={link.href}><b>{link.label}</b><span aria-hidden="true">›</span></Link>)}
    </nav>}
    {legacy && <PropertyLegacyControls {...legacy} />}
    {auditHistory ? <div className="v3-property-audit">{auditHistory}</div> : null}
    {/* Legacy controls keep their shipped labels until their v3 homes exist.
        No existing bulk action exists; scoped form outlines keep zero solid primaries. */}
  </section>;
}
