"use client";

import React, {useId,useRef,useState} from "react";

export type RecordMode="owner"|"tenant"|"vendor";
export type RecordSource="phone"|"line"|"in_person"|"other";
export type RecordFields={
 source:RecordSource|"";
 occurredLocal:string;
 note:string;
 evidence:File|null;
 completionOn:string;
};
export type RecordResult="recorded"|"changed"|"invalid"|"retry";
export type RecordSubmit=(input:Readonly<RecordFields>&{requestId:string})=>Promise<RecordResult>;
const SOURCES:ReadonlyArray<{value:RecordSource;label:string}>=[
 {value:"phone",label:"電話"},{value:"line",label:"LINE"},{value:"in_person",label:"當面"},{value:"other",label:"其他"},
];
const TITLES={owner:"屋主已同意（代記錄）",tenant:"記錄租客當場確認",vendor:"師傅已接（代記錄）"} as const;

// Local form completeness only. The integration must recheck authoritative
// identity, time zone, current item and finalized private evidence transactionally.
export function recordReady(mode:RecordMode,fields:RecordFields,requiresCompletionDate:boolean){
 return SOURCES.some(s=>s.value===fields.source)&&Boolean(fields.occurredLocal)&&
  (mode!=="tenant"||(fields.source==="in_person"&&Boolean(fields.evidence)))&&
  (mode!=="vendor"||!requiresCompletionDate||Boolean(fields.completionOn));
}

/** R8 RM-REC-OWN/RM-REC-HO/RM-REC-VEN form only. It owns no route or
 * upload. The admitted page supplies the authoritative save callback; a
 * retry keeps the same request and exact file object, not a second action. */
export function RecordOnBehalfDialog({mode,initialLocalTime,requiresCompletionDate=false,save,onClose,onSaved}:{
 mode:RecordMode;initialLocalTime:string;requiresCompletionDate?:boolean;save:RecordSubmit;onClose:()=>void;onSaved:()=>void;
}){
 const id=useId();
 const [fields,setFields]=useState<RecordFields>({source:mode==="tenant"?"in_person":"",occurredLocal:initialLocalTime,note:"",evidence:null,completionOn:""});
 const [result,setResult]=useState<RecordResult|null>(null),[busy,setBusy]=useState(false);
 const pending=useRef<(Readonly<RecordFields>&{requestId:string})|null>(null);
 const inFlight=useRef(false);
 const locked=busy||result==="retry"||result==="changed"||result==="recorded";
 const valid=recordReady(mode,fields,requiresCompletionDate);
 function set<K extends keyof RecordFields>(key:K,value:RecordFields[K]){
  if(locked||inFlight.current||pending.current)return;
  setFields(old=>({...old,[key]:value}));setResult(null);
 }
 async function submit(){
  if(!valid||inFlight.current||result==="changed"||result==="recorded")return;
  inFlight.current=true;setBusy(true);
  const input=pending.current??(pending.current={...fields,requestId:globalThis.crypto.randomUUID()});
  let outcome:RecordResult;
  try{outcome=await save(input);}catch{outcome="retry";}
  if(outcome!=="retry")pending.current=null;
  setResult(outcome);setBusy(false);inFlight.current=false;
  if(outcome==="recorded")onSaved();
 }
 return <section className="card pad" role="dialog" aria-labelledby={`${id}-title`} data-testid="b119-record-dialog">
  <h2 id={`${id}-title`}>{TITLES[mode]}</h2>
  <form onSubmit={event=>{event.preventDefault();void submit();}}>
   <fieldset disabled={locked}>
    <legend>來源</legend>
    {mode==="tenant"?<p>當面</p>:SOURCES.map(s=><label key={s.value}>
     <input type="radio" name={`${id}-source`} value={s.value} checked={fields.source===s.value}
      onChange={()=>set("source",s.value)}/> {s.label}
    </label>)}
   </fieldset>
   <label htmlFor={`${id}-time`}>時間</label>
   <input id={`${id}-time`} type="datetime-local" required value={fields.occurredLocal} disabled={locked}
    onChange={event=>set("occurredLocal",event.target.value)}/>
   {mode==="vendor"&&requiresCompletionDate?<><label htmlFor={`${id}-completion`}>約定完工日</label>
    <input id={`${id}-completion`} type="date" required disabled={locked} value={fields.completionOn}
     onChange={event=>set("completionOn",event.target.value)}/></>:null}
   <label htmlFor={`${id}-note`}>說明（選填）</label>
   <textarea id={`${id}-note`} rows={3} disabled={locked} value={fields.note}
    onChange={event=>set("note",event.target.value)}/>
   <label htmlFor={`${id}-evidence`}>{mode==="tenant"?"簽名照片":"截圖或照片（選填）"}</label>
   <input id={`${id}-evidence`} type="file" accept="image/jpeg,image/png,image/webp" required={mode==="tenant"} disabled={locked}
    onChange={event=>set("evidence",event.target.files?.[0]??null)}/>
   {fields.evidence?<p>{fields.evidence.name}</p>:null}
   {result==="changed"?<p role="alert">狀態已經變了，請重新整理。</p>:result==="retry"||result==="invalid"?<p role="alert">沒有存成功，請再試一次。</p>:null}
   <button type="submit" className="btn primary" disabled={!valid||busy||result==="changed"||result==="recorded"}>{result==="retry"?"再試一次":"記下來"}</button>
   <button type="button" className="btn text" disabled={busy||result==="retry"} onClick={()=>{if(inFlight.current||pending.current)return;onClose();}}>取消</button>
  </form>
 </section>;
}
