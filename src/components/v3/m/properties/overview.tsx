import React from "react";
import Link from "next/link";
import { makeT, type Locale } from "../../../../i18n";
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
import { missingPropertyItems, propertySummary, propertyUrgency, type RoomUrgency, type Urgency } from "./overview-rules";

function UrgentLine({item,month,locale}:{item:Urgency;month:string;locale:Locale}) {
  const c=mgt173Copy(locale);
  if(item.kind==="missing") return <p className="v3-property-urgent" data-tone={item.tone}><a href={item.href}>{c.missing.replace("{k}",String(item.count))}</a></p>;
  const [before,after]=c[item.kind].replace("{月}",month).replace("{date}",item.date ?? "").split("{房間}");
  const label=displaySampleName(item.label);
  return <p className="v3-property-urgent" data-tone={item.tone}>{before}{item.href ? <Link href={item.href}>{label}</Link> : label}{after}</p>;
}

export function PropertyOverview({data,locale,id,legacy,query,auditHistory,settingsLinks,roomRows,urgencyFacts,moneyMissing,rooms,repairHistoryAllowed}:{
  data:PropertyReady;locale:Locale;id:string;legacy:LegacyPropertyControls;query:PropertyQuery;
  auditHistory?:React.ReactNode;settingsLinks:{href:string;label:string}[];roomRows?:Mgt172Rooms;
  urgencyFacts:RoomUrgency[];moneyMissing:boolean;rooms:React.ReactNode;repairHistoryAllowed?:boolean;
}) {
  const t=makeT(locale), c=propertyCopy(locale), m=moneyPageCopy(locale), copy=mgt173Copy(locale);
  const {session,detail}=legacy;
  const editable=session.role!=="accountant" && can(session,"props.edit");
  const canSeeRepairs = (repairHistoryAllowed ?? !noPermHref("/m/tickets",session)) && detail.repairs.length>0;
  const canSeeAudit = session.role==="admin" && !!auditHistory;
  const canArchive = editable && !!legacy.archiveEntry;
  const base=`/m/properties/${encodeURIComponent(id)}`;
  const missing=missingPropertyItems(data.rows,id,moneyMissing,!detail.owner,!!detail.property.address_display);
  const summary=propertySummary(data.rows,roomRows);
  const urgency=propertyUrgency(data.rows,roomRows,urgencyFacts,missing.length);
  const month=roomRows?.month ?? "";
  const occupancy=c.occupancy.replace("{occupied}",String(summary.occupied)).replace("{rooms}",String(summary.total));
  const [prefix,countPattern]=copy.rentSummary.replace("{月}",month).split("{狀態}");
  const countSuffix=countPattern.replace(/[,，] …$|，…$/,"");
  const sentenceEnd=locale==="zh-TW"?"。":".";
  const address=detail.property.address_display || "—";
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
      {urgency && <UrgentLine item={urgency} month={month} locale={locale}/>}
    </header>
    {query.created==="1" && <p className="alert ok" data-testid="property-created">{t("i_created_prop")}</p>}
    <ErrorBanner t={t} error={query.error}/>
    {rooms}
    {detail.byRoomUnits.filter(unit=>!data.rows.some(row=>row.unitId===unit.id)).map(unit=><p className="v3-property-group" key={unit.id} data-testid="by-room-unit">{displaySampleName(unit.label)}</p>)}
    <div className="v3-property-overview-cards" data-three={missing.length>0 && settingsLinks.length>0} data-one={missing.length===0 && settingsLinks.length===0}>
      {missing.length>0 && <section className="v3-property-card v3-property-overview-card" id="property-missing">
        <h2>{leasesCopy(locale).gap} <span className="v3-property-missing-count">{missing.length}</span></h2>
        {missing.map(item=><div className="v3-property-overview-row" key={item.key}>{editable || item.key==="money" ? <Link href={item.href}>{c.tasks[item.key]}</Link> : c.tasks[item.key]}</div>)}
      </section>}
      <section className="v3-property-card v3-property-overview-card">
        <h2>{t("i_sec_property")}{editable && <Link href={`${base}/edit`} data-testid="edit-property">{t("s_ab26193")}</Link>}</h2>
        <dl>
          <div className="v3-property-overview-row"><dt>{t("i_owner")}</dt><dd>{detail.owner ? editable ? <Link href={`/m/owners/${detail.owner.contact_id}`}>{displaySampleName(detail.owner.name)}</Link> : displaySampleName(detail.owner.name) : "—"}</dd></div>
          <div className="v3-property-overview-row"><dt>{t("i_address")}</dt><dd>{address}</dd></div>
          <div className="v3-property-overview-row"><dt>{t("s_d2c40b1")}</dt><dd>{t(detail.property.rental_mode==="whole_unit"?"i_whole_unit":"i_by_room")}</dd></div>
        </dl>
      </section>
      {settingsLinks.length>0 && <nav className="v3-property-card v3-property-overview-card" aria-label={c.settings} data-testid="property-settings">
        <h2>{c.settings}</h2>
        {settingsLinks.map(link=><div className="v3-property-overview-row" key={link.href}><Link href={link.href}>{link.label}</Link></div>)}
      </nav>}
    </div>
    {PropertyLegacyForms(legacy)}
  </section>;
}
