import React from "react";
import type {StaffVisit} from "../../../../server/b095-vendor-visit";
import {visitDisplay,visitSelection} from "../../../../lib/b095-visit-time";
import {PhoneAgreementDialog} from "../../vendor/vendor-visit-phone";
import {ticketRelayCopy} from "../../../../i18n/lanes/brand-v3-ticket-relay";
import {vendorVisitCopy as copy} from "../../../../i18n/lanes/brand-v3-vendor-visit";
import {staffVisitAnswerCopy} from "../../../../i18n/lanes/brand-v3-staff-visit-answer";
import type {Locale} from "../../../../i18n";

/** The lead while no time stands. 「等師傅提時間」 only when nothing stops the assigned vendor from offering one (MGT-146-AC7,
 * AC11). An ended repair and a missing answer from the tenant have no line here. */
function noTimeLead(visit:StaffVisit,vendor:string|null,locale:Locale){
 if(visit.blocker==="closed"||visit.blocker==="no_choice")return null;
 // MGT-205-AC7: why no time can be agreed, and what helps.
 if(visit.blocker==="authorised_entry")return staffVisitAnswerCopy(locale).authorisedEntry;
 if(!vendor)return ticketRelayCopy("zh-TW").mntStatus.awaiting_dispatch;
 if(visit.blocker==="work_not_allowed")return copy.estimateApproval;
 return visit.blocker==="no_version"?copy.estimateFirst:"等師傅提時間";
}

/** R13-RV-MGR, rendered only after the authorized B095 reader returned the
 * current ticket's visit. B096 owns the opener: we do not invent its value. */
export function TicketVisitCard({visit,ticketId,subject,vendor,nowIso,locale="zh-TW",answer}:{
 visit:StaffVisit;ticketId:string;subject:string;vendor:string|null;nowIso:string;locale?:Locale;
 /** MGT-205: the tenant's times with who wrote them down; in place of the plain line. */
 answer?:React.ReactNode;
}){
 if(!visit.choice)return null;
 const when=visitDisplay(visit.start,visit.timezone);
 const recorder=visit.recordedByName??(visit.recordedBy==="vendor"?"廠商":visit.recordedBy==="staff"?"管理方":null);
 const lead=visit.state==="question"? "等租客確認":
  visit.state==="agreed"&&when?(visit.phoneAgreed&&recorder?`${when} 到場・電話約定（${recorder}記下）`:`${when} 到場・已確認`):
  visit.state==="informed"&&when?`${when} 進屋・授權進入`:noTimeLead(visit,vendor,locale);
 const canPhone=visit.choice==="home"&&visit.blocker===null&&["none","question","waiting"].includes(visit.state)&&Boolean(vendor);
 return <section className="card pad b095-manager-visit" data-testid="b095-manager-visit">
  <h2>來訪</h2>{lead?<p className="b095-visit-lead">{lead}</p>:null}
  {visit.state==="question"&&when?<p>師傅提出 {when}</p>:null}
  {visit.state==="waiting"&&visit.priorStart?<p>師傅提出 <s>{visitDisplay(visit.priorStart,visit.timezone)}</s></p>:null}
  {visit.proposalReason&&["question","waiting"].includes(visit.state)?<p>師傅說明：{visit.proposalReason}</p>:null}
  {visit.phoneAgreed&&recorder&&visit.recordedAt?<p>記下 {recorder}・{visitDisplay(visit.recordedAt,visit.timezone)}</p>:null}
  {visit.choice==="authorised_entry"&&visit.chosenBy&&visit.chosenAt?<p>授權 {visit.chosenBy}・{visitDisplay(visit.chosenAt,visit.timezone)}</p>:null}
  {visit.choice==="home"&&answer?answer:visit.choice==="home"&&visit.currentSlots.length?<p>{copy.tenantSlots}：{visit.currentSlots.map(s=>copy.slot[s]).join("、")}</p>:null}
  {canPhone?<PhoneAgreementDialog scope={{type:"staff",ticketId}} timezone={visit.timezone} slots={visit.currentSlots} nowIso={nowIso}
    subject={`${subject}・${vendor}`} prefill={visitSelection(visit.start??visit.priorStart,visit.timezone)}/>:null}
 </section>;
}
