"use client";
import React,{useId,useRef,useState,type ReactNode} from "react";
import type { SlotKind } from "../../../server/b095-vendor-visit";
import { visitButtons,visitDays,visitInstant } from "../../../lib/b095-visit-time";
import { vendorVisitCopy as copy } from "../../../i18n/lanes/brand-v3-vendor-visit";
import { createPhoneAgreementController,type PhoneAgreementScope } from "./vendor-visit-controller";

/** Whom staff called and when that tenant is home, asked in the same form and saved with the time (MGT-205-AC13). The words come
 * from the staff page: `refused` is the sentence for each reason the server gives, `changed` when the repair, the visit or who lives
 * there is not what the page showed, `failed` for anything else. The form stays open with what was entered. */
export type PhoneAgreementAsk=PhoneAgreementWords&{tenants:readonly {contactId:string;name:string}[];kinds:readonly {kind:SlotKind;label:string}[];
 which:string;when:string};
export type PhoneAgreementWords={refused:Readonly<Record<string,string>>;changed:string;failed:string};
export function PhoneAgreementDialog({scope,timezone,slots:known,nowIso,prefill,subject,disabled=false,onOpenChange,ask,words=ask,initialOpen=false,frame}:{
 /** slots: the tenant's times. With `ask` they aren't known yet: every time is offered, and nothing is ticked. */
 scope:PhoneAgreementScope;timezone:string;slots:readonly SlotKind[];nowIso:string;
 prefill?:{day:string;time:string}|null;subject?:string;disabled?:boolean;onOpenChange?:(opened:boolean)=>void;ask?:PhoneAgreementAsk;initialOpen?:boolean;
 /** Staff pages: a refused time is said in the open form, which keeps what was typed. Without them the page is read again. */
 words?:PhoneAgreementWords;
 /** Another place for the opened form (Brand 4.0: a panel). `cancel` is 取消; it does nothing while a request is open. */
 frame?:(form:ReactNode,panel:{title:string;cancel:()=>void;busy:boolean})=>ReactNode;
}){
 const only=ask?.tenants.length===1?ask.tenants[0].contactId:"";
 const [said,setSaid]=useState<readonly SlotKind[]>([]),[tenant,setTenant]=useState(only);
 const slots=ask?ask.kinds.map(k=>k.kind):known;
 const id=useId(),days=visitDays(new Date(nowIso),timezone,slots,"phone",ask?prefill?.day:null);
 const picked=prefill&&days.some(d=>d.day===prefill.day)?prefill:null,first=initialOpen?picked:null;
 const [opened,setOpened]=useState(initialOpen),[day,setDay]=useState(first?.day??""),[time,setTime]=useState(first?.time??"");
 const [other,setOther]=useState(Boolean(first&&!visitButtons(first.day,slots).includes(first.time))),[confirmed,setConfirmed]=useState(false),[busy,setBusy]=useState(false);
 const [failed,setFailed]=useState(false),[locked,setLocked]=useState(false),[note,setNote]=useState<string|null>(null);
 const ctl=useRef<ReturnType<typeof createPhoneAgreementController>|null>(null);
 const start=day&&time?visitInstant(day,time,timezone):null,choices=visitButtons(day,slots);
 const valid=Boolean(start&&days.some(d=>d.day===day)&&confirmed&&(!ask||(tenant&&said.length)));
 const blocked=busy||locked;
 function open(){
  if(disabled||busy||opened)return;
  // A closed dialog may be restored, but an exact pending request must not
  // reset the existing form or controller.
  if(ctl.current?.pending){setLocked(true);setOpened(true);onOpenChange?.(true);return;}
  if(locked)return;
  setSaid([]);setTenant(only);
  setDay(picked?.day??"");setTime(picked?.time??"");setOther(Boolean(picked&&!visitButtons(picked.day,slots).includes(picked.time)));
  setConfirmed(false);setFailed(false);setNote(null);setLocked(false);ctl.current=null;setOpened(true);onOpenChange?.(true);
 }
 async function save(){
  if(!valid||!start||busy)return;
  const active=ctl.current??(ctl.current=createPhoneAgreementController({
   fetch:(a,b)=>globalThis.fetch(a,b),onRecorded:()=>scope.type==="vendor"?window.location.assign(`/v/${encodeURIComponent(scope.token)}?visit=sent`):window.location.reload(),
   onConflict:()=>words?setNote(words.changed):window.location.reload(),...(words?{onRefused:(reason:string)=>setNote(words.refused[reason]??words.failed)}:{}),
  }));
  setBusy(true);setFailed(false);setNote(null);
  const result=await active.submit(scope,start,confirmed,ask?{contactId:tenant,slots:said}:undefined);
  setBusy(false);setLocked(active.pending);
  if(words&&result==="invalid")setNote(copy.invalid);
  else if(result==="invalid"||result==="retry")setFailed(true);
 }
 function cancel(){if(blocked||ctl.current?.pending)return;setOpened(false);onOpenChange?.(false);}
 const form=!opened?null:<>
    {subject?<p>{subject}</p>:null}
    <form onSubmit={e=>{e.preventDefault();void save();}}>
     {ask&&ask.tenants.length>1?<fieldset className="v-visit-group" disabled={blocked}><legend>{ask.which}</legend>
      <div className="v-visit-options">{ask.tenants.map(p=><button type="button" key={p.contactId} className="v-token-secondary v-visit-choice"
       aria-pressed={tenant===p.contactId} onClick={()=>{setTenant(p.contactId);setConfirmed(false);}}>{p.name}</button>)}</div>
     </fieldset>:null}
     <fieldset className="v-visit-group" disabled={blocked}><legend>{copy.day}</legend>
      <div className="v-visit-options">{days.map(d=><button type="button" key={d.day} aria-pressed={day===d.day}
       className={`v-token-secondary v-visit-choice${d.times.length?"":" v-visit-outside"}`}
       onClick={()=>{setDay(d.day);setTime("");setOther(false);setConfirmed(false);}}>{Number(d.day.slice(5,7))}/{Number(d.day.slice(8,10))}（{copy.weekday[d.weekday]}）</button>)}</div>
     </fieldset>
     {day?<fieldset className="v-visit-group" disabled={blocked}><legend>{copy.time}</legend>
      <div className="v-visit-options">{choices.map(t=><button type="button" key={t} className="v-token-secondary v-visit-choice"
       aria-pressed={!other&&time===t} onClick={()=>{setTime(t);setOther(false);setConfirmed(false);}}>{t}</button>)}
       <button type="button" className="v-token-secondary v-visit-choice" aria-pressed={other} onClick={()=>{setTime("");setOther(true);setConfirmed(false);}}>{copy.other}</button>
      </div>
      {other?<label htmlFor={`${id}-time`}>{copy.other}<input id={`${id}-time`} className="v-case-input" type="time" value={time} onChange={e=>{setTime(e.target.value);setConfirmed(false);}} /></label>:null}
     </fieldset>:null}
     {ask?<fieldset className="v-visit-group" disabled={blocked}><legend>{ask.when}</legend>
      <div className="v-visit-options">{ask.kinds.map(k=><button type="button" key={k.kind} className="v-token-secondary v-visit-choice"
       aria-pressed={said.includes(k.kind)} onClick={()=>setSaid(said.includes(k.kind)?said.filter(x=>x!==k.kind):[...said,k.kind])}>{k.label}</button>)}</div>
     </fieldset>:null}
     <label className="b095-phone-confirm"><input type="checkbox" checked={confirmed} disabled={blocked}
      onChange={e=>setConfirmed(e.target.checked)} /> {copy.phoneConfirm}</label>
     {note??(failed?words?.failed??copy.unavailable:null)?<p role="alert">{note??words?.failed??copy.unavailable}</p>:null}
     <div className="b095-phone-actions">
      <button type="button" className="v-case-text" disabled={blocked} onClick={cancel}>{copy.cancel}</button>
      <button type="submit" className="v-token-primary" disabled={!valid||busy}>{failed?copy.retry:copy.phoneSave}</button>
     </div>
    </form>
  </>;
 return <>
  <button type="button" className="v-case-text b095-phone-trigger" onClick={open} disabled={disabled||busy||opened||!days.length}>{copy.phoneTitle}</button>
  {!opened?null:frame?frame(form,{title:copy.phoneTitle,cancel,busy:blocked}):<div className="b095-phone-dialog" role="dialog" aria-labelledby={`${id}-title`} data-testid="b095-phone-dialog">
    <h3 id={`${id}-title`}>{copy.phoneTitle}</h3>{form}
  </div>}
 </>;
}
