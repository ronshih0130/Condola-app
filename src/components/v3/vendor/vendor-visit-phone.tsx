"use client";
import React,{useId,useRef,useState} from "react";
import type { SlotKind } from "../../../server/b095-vendor-visit";
import { visitButtons,visitDays,visitInstant } from "../../../lib/b095-visit-time";
import { vendorVisitCopy as copy } from "../../../i18n/lanes/brand-v3-vendor-visit";
import { createPhoneAgreementController,type PhoneAgreementScope } from "./vendor-visit-controller";

export function PhoneAgreementDialog({scope,timezone,slots,nowIso,prefill,subject,disabled=false,onOpenChange}:{
 scope:PhoneAgreementScope;timezone:string;slots:readonly SlotKind[];nowIso:string;
 prefill?:{day:string;time:string}|null;subject?:string;disabled?:boolean;onOpenChange?:(opened:boolean)=>void;
}){
 const id=useId(),days=visitDays(new Date(nowIso),timezone,slots,"phone");
 const [opened,setOpened]=useState(false),[day,setDay]=useState(""),[time,setTime]=useState("");
 const [other,setOther]=useState(false),[confirmed,setConfirmed]=useState(false),[busy,setBusy]=useState(false);
 const [failed,setFailed]=useState(false),[locked,setLocked]=useState(false);
 const ctl=useRef<ReturnType<typeof createPhoneAgreementController>|null>(null);
 const start=day&&time?visitInstant(day,time,timezone):null,choices=visitButtons(day,slots);
 const valid=Boolean(start&&days.some(d=>d.day===day)&&confirmed);
 const blocked=busy||locked;
 function open(){
  if(disabled||busy||opened)return;
  // A closed dialog may be restored, but an exact pending request must not
  // reset the existing form or controller.
  if(ctl.current?.pending){setLocked(true);setOpened(true);onOpenChange?.(true);return;}
  if(locked)return;
  const picked=prefill&&days.some(d=>d.day===prefill.day)?prefill:null;
  setDay(picked?.day??"");setTime(picked?.time??"");setOther(Boolean(picked&&!visitButtons(picked.day,slots).includes(picked.time)));
  setConfirmed(false);setFailed(false);setLocked(false);ctl.current=null;setOpened(true);onOpenChange?.(true);
 }
 async function save(){
  if(!valid||!start||busy)return;
  const active=ctl.current??(ctl.current=createPhoneAgreementController({
   fetch:(a,b)=>globalThis.fetch(a,b),onRecorded:()=>scope.type==="vendor"?window.location.assign(`/v/${encodeURIComponent(scope.token)}?visit=sent`):window.location.reload(),
   onConflict:()=>window.location.reload(),
  }));
  setBusy(true);setFailed(false);
  const result=await active.submit(scope,start,confirmed);
  setBusy(false);setLocked(active.pending);
  if(result==="invalid"||result==="retry")setFailed(true);
 }
 return <>
  <button type="button" className="v-case-text b095-phone-trigger" onClick={open} disabled={disabled||busy||opened||!days.length}>{copy.phoneTitle}</button>
  {opened?<div className="b095-phone-dialog" role="dialog" aria-labelledby={`${id}-title`} data-testid="b095-phone-dialog">
    <h3 id={`${id}-title`}>{copy.phoneTitle}</h3>{subject?<p>{subject}</p>:null}
    <form onSubmit={e=>{e.preventDefault();void save();}}>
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
     <label className="b095-phone-confirm"><input type="checkbox" checked={confirmed} disabled={blocked}
      onChange={e=>setConfirmed(e.target.checked)} /> {copy.phoneConfirm}</label>
     {failed?<p role="alert">{copy.unavailable}</p>:null}
     <div className="b095-phone-actions">
      <button type="button" className="v-case-text" disabled={blocked} onClick={()=>{if(blocked||ctl.current?.pending)return;setOpened(false);onOpenChange?.(false);}}>{copy.cancel}</button>
      <button type="submit" className="v-token-primary" disabled={!valid||busy}>{failed?copy.retry:copy.phoneSave}</button>
     </div>
    </form>
  </div>:null}
 </>;
}
