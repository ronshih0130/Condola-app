import React from "react";
import type {StaffVisit} from "../../../../server/b095-vendor-visit";
import {visitDisplay,visitSelection} from "../../../../lib/b095-visit-time";
import {PhoneAgreementDialog} from "../../vendor/vendor-visit-phone";
import {ticketRelayCopy} from "../../../../i18n/lanes/brand-v3-ticket-relay";
import {vendorVisitCopy as copy} from "../../../../i18n/lanes/brand-v3-vendor-visit";
import {staffVisitAnswerCopy} from "../../../../i18n/lanes/brand-v3-staff-visit-answer";
import type {Locale} from "../../../../i18n";
import {agreementWords,stopLine,visitStop,type AgreementStop} from "./agreement-words";
import {plt77} from "../../../../i18n/lanes/brand-v3-plt77";

/** PLT-77-AC11: the tenant's join was cancelled, so the permission and the times it gave are gone. Until a new time is
 * agreed this replaces the visit's own line. A time agreed by phone can be recorded here as before. */
function TicketVisitEnded({visit,ticketId,subject,vendor,nowIso,notice,answer,stop,locale}:{
 stop:AgreementStop|null;locale:Locale;
 visit:StaffVisit|null;ticketId:string;subject:string;vendor:string|null;nowIso:string;notice:"vendor"|"none";
 /** MGT-205: what staff write down for a tenant who told them when somebody is home. */
 answer?:React.ReactNode;
}){
 const stopped=stop&&vendor?stopLine(stop,vendor,locale):null;
 return <section className="card pad b095-manager-visit" data-testid="join-visit-ended">
  <p role="status">{notice==="vendor"?plt77.visitVendor:plt77.visitNone}</p>
  <dl className="row wrap"><dt>{plt77.vendor}</dt><dd>{vendor??plt77.noVendor}</dd>
   <dt>{plt77.arrival}</dt><dd>{plt77.noTime}</dd></dl>
  {visit?.choice==="home"?answer:null}
  {visit&&visit.blocker===null&&vendor?stop?stopped?<p data-testid="visit-agreement-refusal">{stopped}</p>:null:<PhoneAgreementDialog words={agreementWords(vendor,locale)} scope={{type:"staff",ticketId,reopenId:visit.reopenId}} timezone={visit.timezone} slots={visit.currentSlots}
    nowIso={nowIso} subject={`${subject}・${vendor}`} prefill={null}/>:null}
 </section>;
}

/** The lead while no time stands. 「等師傅提時間」 only when nothing stops the assigned vendor from offering one (MGT-146-AC7,
 * AC11). An ended repair and a missing answer from the tenant have no line here. */
function noTimeLead(visit:StaffVisit,vendor:string|null,locale:Locale,stopped:string|null|undefined){
 if(visit.blocker==="closed"||visit.blocker==="no_choice")return null;
 // MGT-205-AC7: why no time can be agreed, and what helps.
 if(visit.blocker==="authorised_entry")return staffVisitAnswerCopy(locale).authorisedEntry;
 if(!vendor)return ticketRelayCopy("zh-TW").mntStatus.awaiting_dispatch;
 if(visit.blocker==="work_not_allowed")return copy.estimateApproval;
 return visit.blocker==="no_version"?copy.estimateFirst:stopped===undefined?"等師傅提時間":stopped;
}

/** R13-RV-MGR, rendered only after the authorized B095 reader returned the
 * current ticket's visit. B096 owns the opener: we do not invent its value. */
export function TicketVisitCard({visit,ticketId,subject,vendor,nowIso,locale="zh-TW",answer,notice,lineNote,stop:read=null}:{
 visit:StaffVisit|null;ticketId:string;subject:string;vendor:string|null;nowIso:string;locale?:Locale;notice?:"vendor"|"none"|null;
 /** MGT-205: the tenant's times with who wrote them down, and who has left; in place of the plain line. */
 answer?:React.ReactNode;
 /** PLT-55-AC16, AC16a: the tenant didn't get the agreed time, or the question about a time, by LINE. */
 lineNote?:string;
 /** Why no time can be agreed with this vendor now: said in place of 「記下電話約好的時間」. */
 stop?:AgreementStop|null;
}){
 const stop=visitStop(read,visit);
 if(notice)return <TicketVisitEnded visit={visit} ticketId={ticketId} subject={subject} vendor={vendor} nowIso={nowIso} notice={notice} answer={answer} stop={stop} locale={locale}/>;
 // An arranged visit stays when the tenant who answered has left (MGT-205-AC8): then there is no choice any more.
 if(!visit||(!visit.choice&&!(visit.state==="agreed"||visit.state==="informed")))return null;
 const when=visitDisplay(visit.start,visit.timezone),words=vendor?agreementWords(vendor,locale):null,stopped=stop&&vendor?stopLine(stop,vendor,locale):undefined;
 const recorder=visit.recordedByName??(visit.recordedBy==="vendor"?"廠商":visit.recordedBy==="staff"?"管理方":null);
 const lead=visit.state==="question"? "等租客確認":
  visit.state==="agreed"&&when?(visit.phoneAgreed&&recorder?`${when} 到場・電話約定（${recorder}記下）`:`${when} 到場・已確認`):
  visit.state==="informed"&&when?`${when} 進屋・授權進入`:noTimeLead(visit,vendor,locale,stopped);
 const canPhone=visit.choice==="home"&&visit.blocker===null&&["none","question","waiting"].includes(visit.state)&&Boolean(vendor);
 return <section className="card pad b095-manager-visit" data-testid="b095-manager-visit">
  <h2>來訪</h2>{lead?<p className="b095-visit-lead">{lead}</p>:null}
  {visit.state==="agreed"&&lineNote?<p className="b095-line-note" data-testid="visit-line-note">{lineNote}</p>:null}
  {visit.state==="question"&&when?<p>師傅提出 {when}</p>:null}
  {visit.state==="question"&&when&&lineNote?<p className="b095-line-note" data-testid="visit-line-note">{lineNote}</p>:null}
  {visit.state==="waiting"&&visit.priorStart?<p>師傅提出 <s>{visitDisplay(visit.priorStart,visit.timezone)}</s></p>:null}
  {visit.proposalReason&&["question","waiting"].includes(visit.state)?<p>師傅說明：{visit.proposalReason}</p>:null}
  {visit.phoneAgreed&&recorder&&visit.recordedAt?<p>記下 {recorder}・{visitDisplay(visit.recordedAt,visit.timezone)}</p>:null}
  {visit.choice==="authorised_entry"&&visit.chosenBy&&visit.chosenAt?<p>授權 {visit.chosenBy}・{visitDisplay(visit.chosenAt,visit.timezone)}</p>:null}
  {visit.choice!=="authorised_entry"&&answer?answer:visit.choice==="home"&&visit.currentSlots.length?<p>{copy.tenantSlots}：{visit.currentSlots.map(s=>copy.slot[s]).join("、")}</p>:null}
  {canPhone&&stopped!==undefined?!stopped||lead===stopped?null:<p data-testid="visit-agreement-refusal">{stopped}</p>:canPhone&&words?<PhoneAgreementDialog words={words} scope={{type:"staff",ticketId,reopenId:visit.reopenId}} timezone={visit.timezone} slots={visit.currentSlots} nowIso={nowIso}
    subject={`${subject}・${vendor}`} prefill={visitSelection(visit.start??visit.priorStart,visit.timezone)}/>:null}
 </section>;
}
