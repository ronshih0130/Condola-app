import React from "react";
import Link from "@/components/link";
import { LinkedRows } from "@/components/row-links";
import { makeT, type Locale } from "../../../../i18n";
import { mgt175Copy } from "../../../../i18n/lanes/brand-v3-mgt175";
import { mgt172Copy } from "../../../../i18n/lanes/brand-v3-mgt172";
import { propertyCopy } from "../../../../i18n/lanes/brand-v3-property";
import { leasesCopy } from "../../../../i18n/lanes/brand-v3-leases";
import { tenantsCopy } from "../../../../i18n/lanes/brand-v3-tenants";
import { moneyPageCopy } from "../../../../i18n/lanes/brand-v3-money";
import { brandV3TodayCopy } from "../../../../i18n/lanes/brand-v3";
import { displaySampleName } from "../../../../server/sandbox-data";
import { moneyLabel } from "../../../../server/format";
import { parseListQuery } from "../../../../server/list-search";
import { moneyHref } from "../../../../server/money-page";
import type { ListData, ListKind, ListRow } from "../../../../server/mgt175-lists";
import { statusKey } from "../../../ui";
import { PropertyEntryStatus } from "../../../property-entry-status";
import { EmptyIllustration } from "../../../empty-illustration";
import { EmptyState } from "../../../empty-state";
import { ManagerStatusTag } from "../status-tag";
import { ResponsiveList } from "../responsive-list";
import { listDate } from "../wide-list-format";
import { mgt172RentTone, mgt172RoomStatus, owedWords } from "../properties/room-row-rules";
import { RoomPerson } from "../properties/room-person";
import { owedHref } from "../properties/overview-rules";
import { leaseEndCopy } from "../../../../i18n/lanes/b124-lease-end";
import { RoomInviteListAction } from "./room-invite-action";
import { staffInviteCopy } from "../../../../i18n/staff-invite";
import { fill, listCounts, listPhone, listTab, rowsForTab, type ListTab } from "./rules";

export type ListParams = {q?:string;tab?:string;page?:string;lease?:string};
export function mgt175Href(kind:ListKind,params:ListParams={}) {
  const q=new URLSearchParams();
  if(params.q) q.set("q",params.q);
  if(params.tab) q.set("tab",listTab(params.tab));
  if(params.page && params.page!=="1") q.set("page",params.page);
  if(params.lease) q.set("lease",params.lease);
  return `/m/${kind}${q.size?`?${q}`:""}`;
}
export function summary(kind:ListKind,data:Extract<ListData,{state:"ready"}>,locale:Locale) {
  const c=mgt175Copy(locale),rows=data.rows,n=rows.length;
  switch(kind){
    case "properties": return fill(c.properties,{n,a:rows.reduce((n,r)=>n+(r.occupied??0),0),b:rows.reduce((n,r)=>n+(r.rooms??0),0)});
    case "leases": return fill(c.leases,{n,k:listCounts(rows).mine});
    case "tenants": return fill(data.accountant?c.accountant:c.tenants,{n,k:rows.filter(r=>r.joined===false).length});
    case "units": return fill(c.units,{n,a:rows.filter(r=>r.room?.leaseStatus==="active").length,k:rows.filter(r=>!r.room?.leaseStatus).length});
  }
}
export function searchRows(kind:ListKind,rows:ListRow[],q:string,accountant:boolean,phone:boolean) {
  const term=q.trim().toLocaleLowerCase();
  if(!term)return rows;
  return rows.filter(r=>{
    const fields=kind==="tenants" && accountant?[r.place,r.search]:
      [r.name,r.place,r.search,kind==="tenants"&&phone?r.phone:undefined,kind==="tenants"&&phone?listPhone(r.phone):undefined,kind==="tenants"&&phone?listPhone(r.phone)?.replaceAll("-",""):undefined];
    return fields.some(f=>f?.toLocaleLowerCase().includes(term));
  });
}

// FilterTabs §6.1: reuse the existing money-list link tabs; the count is
// present only on the ready projection, never on loading/error.
export function FilterTabs({kind,locale,tab,q,counts,onlyAll=false}:{kind:ListKind;locale:Locale;tab:ListTab;q:string;counts:ReturnType<typeof listCounts>;onlyAll?:boolean}) {
  const m=moneyPageCopy(locale),today=brandV3TodayCopy(locale);
  const labels={mine:m.yours,waiting:today.others.split(locale==="zh-TW"?"・":" · ")[0],all:m.all};
  const tabs:ListTab[]=onlyAll?["all"]:["mine","waiting","all"];
  return <nav className="v3-money-tabs mgt175-tabs" aria-label={mgt175Copy(locale).status}>
    {tabs.map(key=><Link key={key} href={mgt175Href(kind,{q,tab:key})} aria-current={key===tab?"page":undefined}>{labels[key]} <span className="num">{counts[key]}</span></Link>)}
  </nav>;
}
export function status(row:ListRow,locale:Locale) {
  const t=makeT(locale),l=leasesCopy(locale),p=propertyCopy(locale),m=moneyPageCopy(locale),c=tenantsCopy(locale);
  if(row.room) return mgt172RoomStatus(row.room,locale);
  const words:Record<string,[string,string]> = {
    occupied:[p.active,propertyCopy("zh-TW").active],vacant:[p.vacant,propertyCopy("zh-TW").vacant],
    reported:[m.reported,moneyPageCopy("zh-TW").reported],overdue:[m.overdue,moneyPageCopy("zh-TW").overdue],
    renewal:[l.endingSoon,leasesCopy("zh-TW").endingSoon],gap:[l.gap,leasesCopy("zh-TW").gap],missing:[l.gap,leasesCopy("zh-TW").gap],
    inviteFailed:[mgt172Copy(locale).todayFailure.split(locale==="zh-TW"?"・":" · ")[0],mgt172Copy("zh-TW").todayFailure.split("・")[0]],
    joined:row.joined!==undefined?[c.joined,tenantsCopy("zh-TW").joined]:[mgt172Copy(locale).joined,mgt172Copy("zh-TW").joined],
    invited:[mgt172Copy(locale).invited,"邀請中"],owed:[leaseEndCopy(locale).leaseEnded,leaseEndCopy("zh-TW").leaseEnded],
    notJoined:[c.notJoined,tenantsCopy("zh-TW").notJoined],active:[l.active,leasesCopy("zh-TW").active],
  };
  const [label,canonical]=words[row.status]??[t(statusKey(row.status)),makeT("zh-TW")(statusKey(row.status))];
  return {status:label,canonical};
}
function Pill({row,locale}:{row:ListRow;locale:Locale}){
  const s=status(row,locale);
  return <ManagerStatusTag status={s.canonical} data-testid="mgt175-status">{s.status}</ManagerStatusTag>;
}
/** An unsigned lease also says what it waits for, in the words of 今天. */
const Line=({row}:{row:ListRow&{line?:string}})=>row.line?<small className="mgt175-line" data-testid="mgt175-line">{row.line}</small>:null;
function roomActions(row:ListRow,locale:Locale,manage:boolean,instance:string) {
  if(!row.room||!manage)return [];
  const r=row.room,t=makeT(locale);
  return [
    r.leaseId&&!r.tenantLeft?<Link href={`/m/leases/${r.leaseId}`}>{t("i_nav_leases")}</Link>:
      !r.leaseStatus && row.turn==="mine"?<Link className="btn o" href={`/m/leases/new?roomId=${encodeURIComponent(r.id)}${r.invite?`&tenantId=${encodeURIComponent(r.invite.contactId)}`:""}`}>{t("s_f426ede")}</Link>:<span>—</span>,
    r.tenantHref?<Link href={r.tenantHref}>{t("s_74f19b0")}</Link>:
      r.inviteAvailable && row.turn==="mine"?<RoomInviteListAction targetId={r.id} place={r.place} locale={locale} callingCode={r.callingCode} instance={instance}/>:row.legacyInviteHref && row.turn==="mine"?<Link className="btn o" href={row.legacyInviteHref}>{staffInviteCopy(locale).text("invite")}</Link>:r.invite?.state==="pending"||r.leaseStatus?<span>{t("s_74f19b0")}</span>:<span>—</span>,
  ];
}
const fullDate=(value?:string|null)=>listDate(value,value,true);
/** The lease's end date, or 「{date} 已搬出」 in its place (MGT-202-AC5c). `due`: the word before an end date. */
export function leaseDay(row:Pick<ListRow,"endDate"|"movedOutOn">,locale:Locale,due="") {
  return row.movedOutOn?leaseEndCopy(locale).movedOut.replace("{date}",fullDate(row.movedOutOn)):`${due}${fullDate(row.endDate)}`;
}
/** MGT-112-AC7: no count or value while waiting on the batched data. */
export function Mgt175ListLoading({locale}:{locale:Locale}) {
  return <section className="mgt175-list" aria-busy="true" aria-label={propertyCopy(locale).loading}>
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/ops-list.css"/>
    {[0,1,2,3].map(n=><div key={n} className="v3-ops-skeleton" aria-hidden="true"/>)}
  </section>;
}

export function Mgt175List({kind,data,locale,params,canCreate=false,emptyAction,panel,extraActions,emptyContent}:{kind:ListKind;data:ListData;locale:Locale;params:ListParams;canCreate?:boolean;emptyAction?:string|null;panel?:React.ReactNode;extraActions?:React.ReactNode;emptyContent?:React.ReactNode}) {
  const c=mgt175Copy(locale),t=makeT(locale),p=propertyCopy(locale),l=leasesCopy(locale),ten=tenantsCopy(locale),m=moneyPageCopy(locale);
  const {q,page}=parseListQuery(params),ready=data.state==="ready";
  const tab=listTab(ready && data.accountant && kind==="tenants"?"all":params.tab);
  const title=kind==="properties"?c.property:kind==="leases"?c.lease:kind==="tenants"?c.tenant:t("i_nav_units");
  const searchLabel=kind==="properties"?c.propertySearch:kind==="leases"?c.leaseSearch:kind==="units"?c.unitSearch:
    ready&&data.accountant?ten.searchAccountant:ready&&!data.phone?ten.searchPrivate:ten.search;
  const href=(row:ListRow)=>kind==="leases"?mgt175Href(kind,{q,tab,page:String(safePage),lease:row.id}):
    kind==="units"?`/m/units/${row.roomKind==="room"?"room":"whole"}/${row.id}`:`/m/${kind}/${row.id}`;
  const toolbar=<form role="search" action={`/m/${kind}`} className="mgt175-search">
    <label className="sr-only" htmlFor="mgt175-search">{searchLabel}</label><input id="mgt175-search" type="search" name="q" defaultValue={q} maxLength={80} placeholder={searchLabel}/>
    <input type="hidden" name="tab" value={tab}/><button type="submit" className="btn">{t("i_search")}</button>
    {q&&<Link className="btn" href={mgt175Href(kind,{tab})}>{ten.clearSearch}</Link>}
  </form>;
  if(!ready) return <section className="mgt175-list"><link rel="stylesheet" href="/brand/v3/mgt175.css"/><h1 className="sr-only">{title}</h1>
    {data.state==="forbidden"?<div role="status">{kind==="leases"?<><h2>{l.permission}</h2><p>{l.permissionHint}</p></>:<p>{p.permission}</p>}</div>:
      <>{toolbar}<div role="alert" className="mgt175-empty"><p>{p.failed}</p><Link className="btn pri" href={mgt175Href(kind,{q,tab,page:String(page)})}>{p.retry}</Link></div></>}
  </section>;
  const searched=searchRows(kind,data.rows,q,data.accountant,data.phone),counts=listCounts(searched),selected=rowsForTab(searched,tab);
  const lastPage=Math.max(1,Math.ceil(selected.length/50)),safePage=Math.min(page,lastPage),rows=selected.slice((safePage-1)*50,safePage*50);
  const namelink=(row:ListRow,children:React.ReactNode)=>data.clickable?<Link data-row-link="" className="v3-wide-row-link" href={href(row)} scroll={kind==="leases"?false:undefined}>{children}</Link>:<>{children}</>;
  const name=(r:ListRow)=><><strong>{displaySampleName(r.name)}</strong>{r.place&&kind!=="tenants"&&<small>{displaySampleName(r.place)}</small>}</>;
  const amount=(v?:string|null,currency?:string)=>v!=null&&currency?moneyLabel(v,currency,locale):"—";
  const occupancy=(r:ListRow)=>`${r.occupied??0}／${r.rooms??0}${locale==="zh-TW"?" 間":""}`;
  const leaseWord=(r:ListRow)=>r.leaseStatus==="active"?p.active:r.leaseStatus?t(statusKey(r.leaseStatus)):l.empty;
  const confirm=(r:ListRow)=>r.turn==="mine"&&r.status==="reported"&&data.canConfirm&&r.reportId?<Link className="btn o" href={`${moneyHref(r.reportMonth??data.month,"yours")}&confirm=${encodeURIComponent(r.reportId)}`}>{m.confirm}</Link>:null;
  const mobileConfirm=(r:ListRow)=>{const action=confirm(r);return action?<div className="v3-wide-action">{action}</div>:null;};
  const columns=kind==="properties"?[c.property,c.occupied,c.status,c.owner]:
    kind==="leases"?[c.tenant,c.status,c.end,...(data.money?[c.rent,c.debt]:[]),"" ]:
    [c.tenant,c.room,...(data.phone?[c.phone]:[]),c.lease,...(!data.accountant?[c.joined]:[])];
  // R43-ULIST has no create button (audit U-2): 單位與房間 answers which rooms can be let now.
  const create=canCreate && data.rows.length>0 && (!q||searched.length>0) && (kind==="properties"||kind==="leases")?<Link className={kind==="leases"?"btn o":"btn pri"} href={`/m/${kind}/new`}>{kind==="properties"?<PropertyEntryStatus label={p.list.create} working={t("i_portal_working")}/>:l.create}</Link>:null;
  // R43-ULIST / MGT-175-AC5: the approved MGT-172 room row (its own desktop grid and phone card, as on the
  // property page), with the property as a second line; the two fixed places are unlabelled.
  // Table semantics stay on the grid (ARIA table roles; the header row is hidden on the phone card).
  const unitRows=kind==="units"?<div className="mgt175-card mgt175-unit-rows" role="table" aria-label={title} data-testid="mgt175-unit-rows">
    <div className="mgt172-room-grid mgt172-room-header" role="row" data-money={data.money} data-manage={data.manage}>
      <span role="columnheader">{c.room}</span><span role="columnheader">{c.status}</span><span role="columnheader">{c.tenant}</span>
      {data.money&&<><span role="columnheader" className="mgt172-rent">{c.rent}</span><span role="columnheader" className="mgt172-month-status">{fill(mgt172Copy(locale).rentMonth,{month:Number(data.month.slice(5))})}</span></>}
      {/* The two places have no visible label (frame lists-3); screen readers get the existing column names 租約／租客 (the action texts would read as actions). */}
      {data.manage&&<><span role="columnheader"><span className="sr-only">{t("i_nav_leases")}</span></span><span role="columnheader"><span className="sr-only">{t("s_74f19b0")}</span></span></>}
    </div>
    {rows.map(r=>{
      const bill=r.room?.rent?.status,actions=roomActions(r,locale,data.manage,"wide");
      return <div key={r.id} className="mgt172-room-grid mgt175-unit-row" role="row" data-testid="mgt175-row" data-turn={r.turn} data-money={data.money} data-manage={data.manage}>
        <div className="mgt175-unit-name" role="cell">{namelink(r,name(r))}</div>
        <div className="mgt172-room-state" role="cell"><Pill row={r} locale={locale}/></div>
        <span className="mgt172-room-person" role="cell">{r.room?<RoomPerson row={r.room} locale={locale}/>:"—"}</span>
        {data.money&&<><span className="mgt172-rent num" role="cell">{amount(r.room?.rent?.amount,r.room?.rent?.currency)}</span>
          <span className="mgt172-month-status" role="cell" data-tone={r.room?.owed&&bill!=="reported"?"owed":mgt172RentTone(bill)}>{r.room?.owed&&bill!=="reported"?<Link href={owedHref(r.room.owed.leaseId)} data-testid="room-owed">{owedWords(r.room.owed,locale)}</Link>:bill&&bill!=="stopped"?m[bill]:"—"}</span></>}
        {data.manage&&<div className="mgt175-room-actions v3-wide-action">{[0,1].map(i=><div className="mgt172-room-place" role="cell" key={i}>{actions[i]}</div>)}</div>}
      </div>;
    })}
  </div>:null;
  const empty=!rows.length?<div className="mgt175-card mgt175-empty" role="status">
    {q&&!searched.length?<><EmptyIllustration name="search"/><h2>{ten.noResult}</h2><p>{ten.noResultHint}</p><Link className="btn pri" href={mgt175Href(kind,{tab:"all"})}>{ten.clearSearch}</Link></>:
      tab!=="all"?<p>{c.emptyTab}</p>:kind==="properties"?<><EmptyIllustration name="home"/><h2>{t("es_PROP_title")}</h2><p>{t("es_PROP_reason")}</p>{emptyAction&&<Link className="btn pri" href={emptyAction}>{t("es_PROP_action")}</Link>}</>:
      kind==="leases"?<><EmptyIllustration name="doc"/><h2>{l.empty}</h2><p>{l.emptyHint}</p>{canCreate&&<Link className="btn pri" href="/m/leases/new">{l.create}</Link>}</>:
      kind==="tenants"?<><EmptyState id="TEN" locale={locale}/>{emptyAction&&<Link className="btn" href={emptyAction}>{ten.invite}</Link>}</> :emptyContent??<EmptyState id="UNIT" locale={locale}/>}
  </div>:null;
  return <section className="mgt175-list" data-testid={kind==="properties"?"v3-property-list":kind==="leases"?"v3-lease-list":kind==="tenants"?"v3-tenant-list":"v3-unit-list"}>
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/mgt175.css"/>
    {kind==="units"&&<><link rel="stylesheet" href="/brand/v3/property.css"/><link rel="stylesheet" href="/brand/v3/invite-card.css"/></>}
    <h1 className="sr-only">{title}</h1>
    <header className="mgt175-toolbar"><p data-testid="mgt175-summary">{summary(kind,data,locale)}</p><div>{toolbar}{create}{extraActions}</div></header>
    <FilterTabs kind={kind} locale={locale} tab={tab} q={q} counts={counts} onlyAll={kind==="tenants"&&data.accountant}/>
    {empty??unitRows??<ResponsiveList className="mgt175-card" enabled wide={<div className="v3-wide-only"><table className="v3-wide-table" aria-label={title}>
      <thead><tr>{columns.map((col,index)=><th scope="col" className={kind==="leases"&&[c.end,c.rent,c.debt].includes(col)?"v3-wide-number":undefined} key={index}>{col}</th>)}</tr></thead>
      <LinkedRows>{rows.map(r=><tr key={r.id} data-testid="mgt175-row" data-turn={r.turn} data-clickable={data.clickable ? "" : undefined}>
        <td>{namelink(r,name(r))}</td>
        {kind==="properties"?<><td>{occupancy(r)}</td><td><Pill row={r} locale={locale}/></td><td>{r.owner??"—"}</td></>:
          kind==="leases"?<><td><Pill row={r} locale={locale}/><Line row={r}/></td><td className="v3-wide-number">{leaseDay(r,locale)}</td>{data.money&&<><td className="v3-wide-number">{amount(r.rent,r.currency)}</td><td className={Number(r.debt)>0?"v3-wide-number mgt175-debt":"v3-wide-number"}>{Number(r.debt)>0?amount(r.debt,r.currency):"—"}</td></>}<td className="v3-wide-action">{confirm(r)}</td></>:
          <><td>{r.place??"—"}</td>{data.phone&&<td className="mgt175-phone">{listPhone(r.phone)??ten.absent}</td>}<td>{leaseWord(r)}</td>{!data.accountant&&<td><Pill row={r} locale={locale}/></td>}</>}
      </tr>)}</LinkedRows>
    </table></div>}>
      <div className="v3-narrow-only">{rows.map(r=><article className="mgt175-mobile-row" key={r.id} data-testid="mgt175-card-row" data-turn={r.turn}>
        <div className="mgt175-first">{namelink(r,name(r))}{!(kind==="tenants"&&data.accountant)&&<Pill row={r} locale={locale}/>}</div>
        {kind==="properties"?<><div>{c.occupied} {occupancy(r)}</div><div>{c.owner} {r.owner??"—"}</div></>:
          kind==="leases"?<><Line row={r}/><div>{leaseDay(r,locale,`${c.due} `)}</div>{data.money&&<><div>{c.rent} {amount(r.rent,r.currency)}</div><div className={Number(r.debt)>0?"mgt175-debt":undefined}>{c.debt} {Number(r.debt)>0?amount(r.debt,r.currency):"—"}</div></>}{mobileConfirm(r)}</>:
          <>{data.phone&&<div className="mgt175-phone">{listPhone(r.phone)??ten.absent}</div>}<div>{r.place??"—"}</div><div>{leaseWord(r)}</div></>}
      </article>)}</div>
    </ResponsiveList>}
    {lastPage>1&&<nav className="mgt175-pager" aria-label={t("im_page",{p:safePage,n:lastPage})}>
      {safePage>1&&<Link className="btn" href={mgt175Href(kind,{q,tab,page:String(safePage-1)})}>{t("i_search_prev")}</Link>}
      {safePage<lastPage&&<Link className="btn" href={mgt175Href(kind,{q,tab,page:String(safePage+1)})}>{t("i_search_next")}</Link>}
    </nav>}{panel}
  </section>;
}
