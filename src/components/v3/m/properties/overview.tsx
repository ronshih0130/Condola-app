import {coownedMissing} from "../../../../server/mgt176-copy";
import React from "react";
import { PropertyCreatedToast } from "./created-toast";
import Link from "@/components/link";
import { makeT, type Locale } from "../../../../i18n";
import { plt77 } from "../../../../i18n/lanes/brand-v3-plt77";
import { mgt173Copy } from "../../../../i18n/lanes/brand-v3-mgt173";
import { propertyCopy } from "../../../../i18n/lanes/brand-v3-property";
import { moneyPageCopy } from "../../../../i18n/lanes/brand-v3-money";
import { leasesCopy } from "../../../../i18n/lanes/brand-v3-leases";
import { brandV3NavigationCopy } from "../../../../i18n/lanes/brand-v3";
import { mgt169Copy } from "../../../../i18n/lanes/brand-v3-mgt169";
import { displaySampleName } from "../../../../server/sandbox-data";
import { can, noPermHref } from "../../../../server/perms";
import type { PropertyReady } from "../../../../server/b3-property";
import { ErrorBanner } from "../../../ui";
import { PropertyLegacyForms, type LegacyPropertyControls } from "./legacy-controls";
import type { PropertyQuery } from "./page";
import type { Mgt172Rooms } from "./room-rows";
import { missingPropertyItems, propertySummary, propertyUrgency, type RoomUrgency } from "./overview-rules";


import { MoneyUnreadLine, UrgentLine } from "./urgent-line";
import { sharedMeterCopy } from "../../../../i18n/lanes/brand-v3-shared-meter";

export function PropertyOverview({data,locale,id,legacy,query,auditHistory,settingsLinks,roomRows,urgencyFacts,moneyMissing,payeeMissing=false,payeeAgain=false,rooms,repairHistoryAllowed,advancedMeter=false,electricity}:{
  data:PropertyReady;locale:Locale;id:string;legacy:LegacyPropertyControls;query:PropertyQuery;
  auditHistory?:React.ReactNode;settingsLinks:{href:string;label:string}[];roomRows?:Mgt172Rooms;
  urgencyFacts:RoomUrgency[];moneyMissing:boolean;payeeMissing?:boolean;payeeAgain?:boolean;rooms:React.ReactNode;repairHistoryAllowed?:boolean;
  /** MGT-173-AC5/AC6 (audit P-2): 「進階設定 · 公用電表」 links to ADV-METER, and the inline 公用電表 form leaves this page. */
  advancedMeter?:boolean;
  /** MGT-198-AC2: 電費 › 台電帳單由誰繳. */
  electricity?:React.ReactNode;
}) {
  const t=makeT(locale), c=propertyCopy(locale), m=moneyPageCopy(locale), copy=mgt173Copy(locale);
  const {session,detail}=legacy;
  const editable=session.role!=="accountant" && can(session,"props.edit");
  const canSeeRepairs = (repairHistoryAllowed ?? !noPermHref("/m/tickets",session)) && detail.repairs.length>0;
  const canSeeAudit = session.role==="admin" && !!auditHistory;
  const canArchive = editable && !!legacy.archiveEntry;
  const base=`/m/properties/${encodeURIComponent(id)}`;
  // Audit P-4: 物件資料 shows the CURRENT owner (PROPERTY_SQL), the same fact as 補屋主 and the /m/properties list.
  const owner=data.ownerContactId && data.ownerName ? {contact_id:data.ownerContactId,name:data.ownerName} : null;
  const addressDisplay=data.addressDisplay ?? detail.property.address_display;
  const missing=missingPropertyItems(data.rows,id,moneyMissing,!owner,!!addressDisplay);
  const missingCount=missing.length+Number(payeeMissing||payeeAgain);
  const settingCount=settingsLinks.length+Number(advancedMeter);
  const summary=propertySummary(data.rows,roomRows);
  const urgency=propertyUrgency(data.rows,roomRows,urgencyFacts,missingCount);
  const month=roomRows?.month ?? "";
  const occupancy=c.occupancy.replace("{occupied}",String(summary.occupied)).replace("{rooms}",String(summary.total));
  const [prefix,countPattern]=copy.rentSummary.replace("{月}",month).split("{狀態}");
  const countSuffix=countPattern.replace(/[,，] …$|，…$/,"");
  const sentenceEnd=locale==="zh-TW"?"。":".";
  const address=addressDisplay || "—";
  return <section className="v3-property" data-testid="v3-property">
    <Link className="v3-property-back" href="/m/properties">{t("s_e03a6ec")}</Link>
    <header className="v3-property-lead v3-property-overview-head">
      <h1>{displaySampleName(data.name)}</h1>
      {(canArchive || canSeeAudit || canSeeRepairs) && <details className="v3-property-more" open={query.audit ? true : undefined}>
        <summary className="btn">{brandV3NavigationCopy(locale).more}</summary>
        <div className="v3-property-menu">
          {canArchive && legacy.archiveEntry}
          {canSeeAudit && <details className="v3-property-history" open={query.audit ? true : undefined}>
            <summary>{mgt169Copy(locale).history}</summary><div className="v3-property-audit">{auditHistory}</div>
          </details>}
          {canSeeRepairs && <Link href={`/m/tickets?property=${encodeURIComponent(id)}`}>{t("i_repair_history")}</Link>}
        </div>
      </details>}
      <p className="muted v3-property-address">{address}</p>
      <p className="num v3-property-summary">{occupancy}{sentenceEnd}{summary.counts.length>0 && month && <>
        {locale==="en"?" ":""}{prefix}{summary.counts.map(({status,count},i)=><React.Fragment key={status}>{i>0 && (locale==="zh-TW"?"，":", ")}<span className="v3-property-rent-count">{m[status]}{countSuffix.replace("{k}",String(count))}</span></React.Fragment>)}{sentenceEnd}
      </>}</p>
      {roomRows?.moneyUnread && <MoneyUnreadLine locale={locale}/>}
      {urgency && <UrgentLine item={urgency} month={month} locale={locale}/>}
    </header>
    {query.created==="1" && <p className="alert ok" data-testid="property-created">{t("i_created_prop")}</p>}
    {query.created==="v3" && <PropertyCreatedToast name={displaySampleName(data.name)}/>}
    <ErrorBanner t={t} error={query.error}/>
    {rooms}
    {detail.byRoomUnits.filter(unit=>!data.rows.some(row=>row.unitId===unit.id)).map(unit=><p className="v3-property-group" key={unit.id} data-testid="by-room-unit">{displaySampleName(unit.label)}</p>)}
    <div className="v3-property-overview-cards" data-three={missingCount>0 && settingCount>0} data-one={missingCount===0 && settingCount===0}>
      {missingCount>0 && <section className="v3-property-card v3-property-overview-card" id="property-missing">
        <h2>{leasesCopy(locale).gap} <span className="v3-property-missing-count">{missingCount}</span></h2>
        {payeeMissing && <div className="v3-property-overview-row"><Link href={base+"/financial"}>{coownedMissing}</Link></div>}
        {payeeAgain && !payeeMissing && <div className="v3-property-overview-row"><Link href={base+"/financial"}>{plt77.payee}</Link></div>}
        {missing.map(item=><div className="v3-property-overview-row" key={item.key}>{editable || item.key==="money" ? <Link href={item.href}>{c.tasks[item.key]}</Link> : c.tasks[item.key]}</div>)}
      </section>}
      <section className="v3-property-card v3-property-overview-card">
        <h2>{t("i_sec_property")}{editable && <Link href={`${base}/edit`} data-testid="edit-property">{t("s_ab26193")}</Link>}</h2>
        <dl>
          <div className="v3-property-overview-row"><dt>{t("i_owner")}</dt><dd>{owner ? editable ? <Link href={`/m/owners/${owner.contact_id}`}>{displaySampleName(owner.name)}</Link> : displaySampleName(owner.name) : "—"}</dd></div>
          <div className="v3-property-overview-row"><dt>{t("i_address")}</dt><dd>{address}</dd></div>
          <div className="v3-property-overview-row"><dt>{t("s_d2c40b1")}</dt><dd>{t(detail.property.rental_mode==="whole_unit"?"i_whole_unit":"i_by_room")}</dd></div>
        </dl>
      </section>
      {settingCount>0 && <nav className="v3-property-card v3-property-overview-card" aria-label={c.settings} data-testid="property-settings">
        <h2>{c.settings}</h2>
        {settingsLinks.map(link=><div className="v3-property-overview-row" key={link.href}><Link href={link.href}>{link.label}</Link></div>)}
        {advancedMeter && <div className="v3-property-overview-row" data-testid="property-advanced"><Link href={`${base}/shared-meter`}>{c.advanced}<small className="v3-property-sub">{sharedMeterCopy(locale).title}</small></Link></div>}
      </nav>}
    </div>
    {electricity}
    {PropertyLegacyForms(legacy,advancedMeter)}
  </section>;
}
