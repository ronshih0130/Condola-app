"use client";

import React,{useEffect,useId,useMemo,useRef,useState,type ReactNode} from "react";
import type { VendorVisit } from "../../../server/b095-vendor-visit";
import { insideVisitSlot,isFutureVisit,visitDays,visitInstant } from "../../../lib/b095-visit-time";
import { vendorVisitCopy as copy } from "../../../i18n/lanes/brand-v3-vendor-visit";
import { staffVisitAnswerCopy } from "../../../i18n/lanes/brand-v3-staff-visit-answer";
import { brandV3TenantVisitCopy, fill } from "../../../i18n/lanes/brand-v3-tenant-visit";
import { PhoneAgreementDialog } from "./vendor-visit-phone";
import { CallTenant } from "./vendor-done";
import type { Locale } from "../../../i18n";
import { createVisitController } from "./vendor-visit-controller";

type Props={ token:string; visit:VendorVisit; nowIso:string; autoAgree:boolean; phone?:string|null; locale?:Locale;
 /** MGT-205-AC3: the company that wrote the tenant's times down; null for the tenant's own answer. */
 recordedBy?:string|null;
 /** Another look for the same form: the choices, the checks and what is sent stay here. */
 draw?:(view:VisitTimeDrawing)=>ReactNode };
export type VisitTimeDrawing={ days:ReturnType<typeof visitDays>; day:string; time:string; other:boolean; blocked:boolean; busy:boolean; valid:boolean;
 available:boolean; inside:boolean; autoAgree:boolean; failed:boolean; locked:boolean; reason:string;
 pick:(day:string,time:string)=>void; pickOther:(day:string,time:string)=>void; clear:()=>void; setReason:(text:string)=>void; submit:()=>void; setPhoneOpened:(opened:boolean)=>void };
export function VendorVisitTimeForm({token,visit,nowIso,autoAgree,phone,locale="zh-TW",recordedBy=null,draw}:Props) {
  const id=useId();
  const [now, setNow] = useState(() => Date.parse(nowIso));
  useEffect(() => {
    // Hydrate from the server snapshot, then follow minute boundaries and tab resumes.
    const snapshot = Date.parse(nowIso);
    let timer: ReturnType<typeof setTimeout>;
    function refresh() {
      clearTimeout(timer);
      const current = Date.now();
      setNow(Math.max(snapshot, current));
      timer = setTimeout(refresh, 60_000 - current % 60_000);
    }
    refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [nowIso]);
  const days = useMemo(() => visitDays(new Date(now), visit.timezone, visit.slots), [now, visit.timezone, visit.slots]);
  const [day,setDay]=useState(""),[time,setTime]=useState(""),[other,setOther]=useState(false);
  const [phoneOpened,setPhoneOpened]=useState(false);
  const [reason,setReason]=useState(""),[busy,setBusy]=useState(false),[failed,setFailed]=useState(false),[locked,setLocked]=useState(false);
  const controller=useRef<ReturnType<typeof createVisitController>|null>(null);
  const selected=days.find(d=>d.day===day);
  const choices=selected?.times??[];
  const start=day&&time?visitInstant(day,time,visit.timezone):null;
  const inside=insideVisitSlot(day,time,visit.slots);
  const available = Boolean(selected) && isFutureVisit(start, now);
  // The locked form can only retry the controller's exact pending payload.
  const valid = locked || (available && [...reason].length <= 500);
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
    if(outcome==="invalid")setNow(Math.max(now,Date.now()));
  }
  if(!days.length)return <section className="v-token-card v-case-card" role="alert"><p>{copy.unavailable}</p><button type="button" className="v-token-secondary" onClick={()=>window.location.reload()}>{copy.retry}</button></section>;
  if(visit.blocker!==null||visit.choice!=="home")return null;
  if(draw)return draw({days,day,time,other,blocked,busy,valid,available,inside,autoAgree,failed,locked,reason,setReason,setPhoneOpened,
    pick:(d,t)=>{setDay(d);setTime(t);setOther(false);setReason("");setFailed(false);},
    pickOther:(d,t)=>{setDay(d);setTime(t);setOther(true);setFailed(false);},clear:()=>pickDay(""),submit:()=>{void submit();}});
  return <section className="v-token-card v-case-card" data-testid="b095-visit-picker">
    {visit.slots.length?<p className="v-case-help">{recordedBy?fill(staffVisitAnswerCopy(locale).vendor,{company:recordedBy,
      slots:visit.slots.map(slot=>brandV3TenantVisitCopy(locale).slots[slot]).join(brandV3TenantVisitCopy(locale).slotJoin)})
      :<>{copy.tenantSlots}：{visit.slots.map(slot=>copy.slot[slot]).join("、")}</>}</p>:null}
    <form onSubmit={event=>{event.preventDefault();void submit();}}>
      <fieldset className="v-visit-group" disabled={blocked}>
        <legend>{copy.day}</legend>
        <div className="v-visit-options">{days.map(d=><button key={d.day} type="button"
          aria-pressed={day===d.day} className={`v-token-secondary v-visit-choice${d.times.length?"":" v-visit-outside"}`}
          onClick={()=>pickDay(d.day)}>{Number(d.day.slice(5,7))}/{Number(d.day.slice(8,10))}（{copy.weekday[d.weekday]}）</button>)}</div>
      </fieldset>
      {selected?<fieldset className="v-visit-group" disabled={blocked}>
        <legend>{copy.time}</legend>
        <div className="v-visit-options">{choices.map(choice=><button key={choice} type="button" aria-pressed={!other&&choice===time}
          className="v-token-secondary v-visit-choice" onClick={()=>{setOther(false);setTime(choice);setReason("");setFailed(false);}}>{choice}</button>)}
          <button type="button" className="v-token-secondary v-visit-choice" aria-pressed={other} onClick={()=>{setOther(true);setTime("");setFailed(false);}}>{copy.other}</button>
        </div>
        {other?<label className="v-case-field" htmlFor={`${id}-time`}>{copy.other}<input id={`${id}-time`} className="v-case-input" type="time" value={time} onChange={e=>{setTime(e.target.value);setFailed(false);}} /></label>:null}
      </fieldset>:null}
      {available&&!inside?<div className="v-visit-reason">{copy.outside}<label className="v-case-field" htmlFor={`${id}-reason`}>{copy.reason}
        <textarea className="v-case-input" id={`${id}-reason`} value={reason} disabled={blocked} onChange={e=>setReason(e.target.value)} /></label><p className="v-case-help">{copy.reasonHelp}</p></div>:null}
      {available&&inside&&autoAgree?<p className="v-case-help">{copy.inside}</p>:null}
      {day&&time&&!locked&&(!available||failed)?<p role="alert">{copy.invalid}</p>:null}
      {failed&&locked?<p role="alert" data-testid="b095-visit-save-failed">{copy.unavailable}</p>:null}
      <button className="v-token-primary v-case-block" type="submit" disabled={!valid||busy||phoneOpened}>{failed&&locked?copy.retry:copy.submit}</button>
    </form>
    {phone?<CallTenant locale={locale} phone={phone}/>:null}
    <PhoneAgreementDialog scope={{type:"vendor",token,reopenId:visit.reopenId}} timezone={visit.timezone} slots={visit.slots} nowIso={nowIso}
      prefill={day&&time?{day,time}:null} disabled={busy||locked} onOpenChange={setPhoneOpened}/>
  </section>;
}
