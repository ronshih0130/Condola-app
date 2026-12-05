"use client";

import React,{useId,useRef,useState} from "react";
import type { VendorVisit } from "../../../server/b095-vendor-visit";
import { insideVisitSlot,visitButtons,visitDays,visitInstant } from "../../../lib/b095-visit-time";
import { vendorVisitCopy as copy } from "../../../i18n/lanes/brand-v3-vendor-visit";
import { PhoneAgreementDialog } from "./vendor-visit-phone";
import { CallTenant } from "./vendor-done";
import type { Locale } from "../../../i18n";
import { createVisitController } from "./vendor-visit-controller";

type Props={ token:string; visit:VendorVisit; nowIso:string; autoAgree:boolean; phone?:string|null; locale?:Locale };
export function VendorVisitTimeForm({token,visit,nowIso,autoAgree,phone,locale="zh-TW"}:Props) {
  const id=useId(), days=visitDays(new Date(nowIso),visit.timezone,visit.slots);
  const [day,setDay]=useState(""),[time,setTime]=useState(""),[other,setOther]=useState(false);
  const [phoneOpened,setPhoneOpened]=useState(false);
  const [reason,setReason]=useState(""),[busy,setBusy]=useState(false),[failed,setFailed]=useState(false),[locked,setLocked]=useState(false);
  const controller=useRef<ReturnType<typeof createVisitController>|null>(null);
  const choices=visitButtons(day,visit.slots);
  const start=day&&time?visitInstant(day,time,visit.timezone):null;
  const inside=insideVisitSlot(day,time,visit.slots);
  const valid=Boolean(start&&days.some(d=>d.day===day)&&[...reason].length<=500);
  const blocked=busy||locked||phoneOpened;
  function pickDay(next:string){setDay(next);setTime("");setOther(false);setReason("");setFailed(false);}
  async function submit(){
    if(!valid||!start||busy||phoneOpened)return;
    const base=`/v/${encodeURIComponent(token)}`;
    const active=controller.current??(controller.current=createVisitController({
      fetch:(input,init)=>globalThis.fetch(input,init),
      onRecorded:()=>window.location.assign(`${base}?visit=sent`),
      onConflict:()=>window.location.reload(),
    }));
    setBusy(true);setFailed(false);
    const outcome=await active.submit(token,{start,reason:inside?null:reason});
    setBusy(false);
    setLocked(active.pending);
    if(outcome==="retry"||outcome==="invalid")setFailed(true);
  }
  if(!days.length)return <section className="v-token-card v-case-card" role="alert"><p>{copy.unavailable}</p><button type="button" className="v-token-secondary" onClick={()=>window.location.reload()}>{copy.retry}</button></section>;
  if(visit.blocker!==null||visit.choice!=="home")return null;
  return <section className="v-token-card v-case-card" data-testid="b095-visit-picker">
    <p className="v-case-help">{copy.tenantSlots}：{visit.slots.map(slot=>copy.slot[slot]).join("、")}</p>
    <form onSubmit={event=>{event.preventDefault();void submit();}}>
      <fieldset className="v-visit-group" disabled={blocked}>
        <legend>{copy.day}</legend>
        <div className="v-visit-options">{days.map(d=><button key={d.day} type="button"
          aria-pressed={day===d.day} className={`v-token-secondary v-visit-choice${d.times.length?"":" v-visit-outside"}`}
          onClick={()=>pickDay(d.day)}>{Number(d.day.slice(5,7))}/{Number(d.day.slice(8,10))}（{copy.weekday[d.weekday]}）</button>)}</div>
      </fieldset>
      {day?<fieldset className="v-visit-group" disabled={blocked}>
        <legend>{copy.time}</legend>
        <div className="v-visit-options">{choices.map(choice=><button key={choice} type="button" aria-pressed={!other&&choice===time}
          className="v-token-secondary v-visit-choice" onClick={()=>{setOther(false);setTime(choice);setReason("");setFailed(false);}}>{choice}</button>)}
          <button type="button" className="v-token-secondary v-visit-choice" aria-pressed={other} onClick={()=>{setOther(true);setTime("");setFailed(false);}}>{copy.other}</button>
        </div>
        {other?<label className="v-case-field" htmlFor={`${id}-time`}>{copy.other}<input id={`${id}-time`} className="v-case-input" type="time" value={time} onChange={e=>setTime(e.target.value)} /></label>:null}
      </fieldset>:null}
      {start&&!inside?<div className="v-visit-reason">{copy.outside}<label className="v-case-field" htmlFor={`${id}-reason`}>{copy.reason}
        <textarea className="v-case-input" id={`${id}-reason`} value={reason} disabled={blocked} onChange={e=>setReason(e.target.value)} /></label><p className="v-case-help">{copy.reasonHelp}</p></div>:null}
      {start&&inside&&autoAgree&&Date.parse(start)>Date.parse(nowIso)?<p className="v-case-help">{copy.inside}</p>:null}
      {day&&time&&!start?<p role="alert">{copy.invalid}</p>:null}
      {failed?<p role="alert" data-testid="b095-visit-save-failed">{copy.unavailable}</p>:null}
      <button className="v-token-primary v-case-block" type="submit" disabled={!valid||busy||phoneOpened}>{failed?copy.retry:copy.submit}</button>
    </form>
    {phone?<CallTenant locale={locale} phone={phone}/>:null}
    <PhoneAgreementDialog scope={{type:"vendor",token}} timezone={visit.timezone} slots={visit.slots} nowIso={nowIso}
      prefill={day&&time?{day,time}:null} disabled={busy||locked} onOpenChange={setPhoneOpened}/>
  </section>;
}
