"use client";

import React, {useEffect,useId,useRef,useState} from "react";
import {recordOnBehalfSources as SOURCES} from "../../../../i18n/lanes/brand-v3-record-on-behalf";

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
export type RecordInput=Readonly<RecordFields>&{requestId:string};
export type RecordSubmit=(input:RecordInput)=>Promise<RecordResult>;
type RecordAttempt<T> = Readonly<T>&{requestId:string};
type AttemptSubmit<T> = (input:RecordAttempt<T>)=>Promise<RecordResult>;
export function createRecordController<T extends object=RecordFields>(newId=()=>globalThis.crypto.randomUUID()){
 let pending:RecordAttempt<T>|null=null,busy=false,terminal=false;
 return {
  get editable(){return !busy&&!pending&&!terminal;},
  get busy(){return busy;},
  async submit(fields:T,save:AttemptSubmit<T>):Promise<RecordResult|"busy">{
   if(busy||terminal)return "busy";
   busy=true;
   try{
    try{pending??=Object.freeze({...fields,requestId:newId()});}catch{return "invalid";}
    let outcome:RecordResult;
    try{outcome=await save(pending);}catch{outcome="retry";}
    if(outcome==="recorded"||outcome==="changed")terminal=true;
    if(outcome!=="retry")pending=null;
    return outcome;
   }finally{busy=false;}
  },
  // Explicit dismissal makes no new write. The parent must retain any
  // uncertain attempt and recheck the exact current item before reopening.
  dismiss():{allowed:boolean;uncertain:RecordAttempt<T>|null}{
   if(busy)return {allowed:false,uncertain:null};
   terminal=true;return {allowed:true,uncertain:pending};
  },
 };
}
const TITLES={owner:"屋主已同意（代記錄）",tenant:"記錄租客當場確認",vendor:"師傅已接（代記錄）"} as const;

// Local form completeness only. The integration must recheck authoritative
// identity, time zone, current item and finalized private evidence transactionally.
export function recordReady(mode:Exclude<RecordMode,"vendor">,fields:RecordFields){
 return SOURCES.some(s=>s.value===fields.source)&&Boolean(fields.occurredLocal.trim())&&
  (mode!=="tenant"||(fields.source==="in_person"&&Boolean(fields.evidence)));
}

/** R8 RM-REC-OWN/RM-REC-HO/RM-REC-VEN form only. It owns no route or
 * upload. The admitted page supplies the authoritative save callback; a
 * retry keeps the same request and exact file object, not a second action. */
type OtherDialogProps={
 mode:"owner"|"tenant";recordKey:string;initialLocalTime:string;
 save:RecordSubmit;onClose:(uncertain:RecordInput|null)=>void;onSaved:()=>void;
};
// 12/03 Ron-approved vendor acceptance. The server will record the actual
// operation timestamp. An absent source/date is null, not guessed by the UI.
export type VendorRecordFields={
 source:RecordSource|null;completionOn:string|null;note:string;evidence:File|null;
};
export type VendorRecordInput=RecordAttempt<VendorRecordFields>;
type VendorDialogProps={
 mode:"vendor";recordKey:string;contextText:string;vendorName:string;
 /** B-119 B3 ships before B2 (CoS 12/05): false hides the optional screenshot until private evidence lands. */
 evidence?:boolean;
 save:AttemptSubmit<VendorRecordFields>;onClose:(uncertain:VendorRecordInput|null)=>void;onSaved:()=>void;
};
type DialogProps=OtherDialogProps|VendorDialogProps;
export function RecordOnBehalfDialog(props:DialogProps){
 // recordKey pins the exact admitted version/job. Do not carry local
 // values between records or modes. Parent reconciles uncertain dismissal.
 if(props.mode==="vendor"){
  if(!props.contextText?.trim()||!props.vendorName?.trim()||!props.recordKey?.trim())return null;
  return <>
   {/* eslint-disable-next-line @next/next/no-css-tags -- approved Brand 3.0 vendor acceptance dialog */}
   <link rel="stylesheet" href="/brand/v3/b119-vendor-acceptance.css"/>
   <VendorRecordDialog key={`${props.recordKey}:vendor`} {...props}/>
  </>;
 }
 return <RecordDialog key={`${props.recordKey}:${props.mode}`} {...props}/>;
}
function RecordDialog({mode,initialLocalTime,save,onClose,onSaved}:OtherDialogProps){
 const id=useId();
 const [fields,setFields]=useState<RecordFields>({source:mode==="tenant"?"in_person":"",occurredLocal:initialLocalTime,note:"",evidence:null,completionOn:""});
 const [result,setResult]=useState<RecordResult|null>(null),[busy,setBusy]=useState(false);
 const [controller]=useState(()=>createRecordController());
 const fileInput=useRef<HTMLInputElement>(null);
 const locked=busy||result==="retry"||result==="changed"||result==="recorded";
 const valid=recordReady(mode,fields);
 function set<K extends keyof RecordFields>(key:K,value:RecordFields[K]){
  if(locked||!controller.editable)return;
  setFields(old=>({...old,[key]:value}));setResult(null);
 }
 async function submit(){
  if(!valid||controller.busy||result==="changed"||result==="recorded")return;
  setBusy(true);
  const outcome=await controller.submit(fields,save);
  setBusy(false);
  if(outcome==="busy")return;
  setResult(outcome);
  if(outcome==="recorded")onSaved();
 }
 return <section className="card pad" role="dialog" aria-labelledby={`${id}-title`} data-testid="b119-record-dialog">
  <h2 id={`${id}-title`}>{TITLES[mode]}</h2>
  <form onSubmit={event=>{event.preventDefault();void submit();}}>
   <fieldset disabled={locked}>
    <legend>來源</legend>
    {mode==="tenant"?<p>當面</p>:SOURCES.map(s=><label key={s.value}>
     <input type="radio" name={`${id}-source`} value={s.value} required checked={fields.source===s.value}
      onChange={()=>set("source",s.value)}/> {s.label}
    </label>)}
   </fieldset>
   <label htmlFor={`${id}-time`}>時間</label>
   <input id={`${id}-time`} type="datetime-local" required value={fields.occurredLocal} disabled={locked}
    onChange={event=>set("occurredLocal",event.target.value)}/>
   <label htmlFor={`${id}-note`}>說明（選填）</label>
   <textarea id={`${id}-note`} rows={3} disabled={locked} value={fields.note}
    onChange={event=>set("note",event.target.value)}/>
   <label htmlFor={`${id}-evidence`}>{mode==="tenant"?"簽名照片":"截圖或照片（選填）"}</label>
   <input id={`${id}-evidence`} ref={fileInput} type="file" accept="image/jpeg,image/png,image/webp" required={mode==="tenant"} disabled={locked}
    onChange={event=>set("evidence",event.target.files?.[0]??null)}/>
   {fields.evidence?<p>{fields.evidence.name}{mode!=="tenant"?<button type="button" className="btn text" disabled={locked} onClick={()=>{if(!controller.editable||locked)return;if(fileInput.current)fileInput.current.value="";set("evidence",null);}}>移除</button>:null}</p>:null}
   {result==="changed"?<p role="alert">狀態已變更，請重新整理。</p>:result==="retry"||result==="invalid"?<p role="alert">沒有存成功，請再試一次。</p>:null}
   <button type="submit" className="btn primary" disabled={!valid||busy||result==="changed"||result==="recorded"}>{result==="retry"?"再試一次":"記下來"}</button>
   <button type="button" className="btn text" disabled={busy} onClick={()=>{const close=controller.dismiss();if(close.allowed)onClose(close.uncertain);}}>取消</button>
  </form>
 </section>;
}

// Local completeness only; the future staff-proxy writer must revalidate
// current job, actual actor, evidence, optional supplied dates and provenance.
export const VENDOR_NOTE_MAX=500;
export function vendorRecordReady(fields:VendorRecordFields){
 if(fields.source!==null&&!SOURCES.some(s=>s.value===fields.source))return false;
 if(fields.note.length>VENDOR_NOTE_MAX)return false;
 if(fields.completionOn===null)return true;
 if(!/^\d{4}-\d{2}-\d{2}$/.test(fields.completionOn))return false;
 const [year,month,day]=fields.completionOn.split("-").map(Number);
 const date=new Date(0);date.setUTCFullYear(year,month-1,day);date.setUTCHours(0,0,0,0);
 return year>=1&&date.getUTCFullYear()===year&&date.getUTCMonth()+1===month&&date.getUTCDate()===day;
}

function VendorRecordDialog({contextText,vendorName,evidence=true,save,onClose,onSaved}:VendorDialogProps){
 const id=useId(),dialog=useRef<HTMLDialogElement>(null),file=useRef<HTMLInputElement>(null);
 const mounted=useRef(false),finished=useRef(false);
 const [fields,setFields]=useState<VendorRecordFields>({source:null,completionOn:null,note:"",evidence:null});
 const [result,setResult]=useState<RecordResult|null>(null),[busy,setBusy]=useState(false);
 const [controller]=useState(()=>createRecordController<VendorRecordFields>());
 const locked=busy||result==="retry"||result==="changed"||result==="recorded";
 const valid=vendorRecordReady(fields);
 useEffect(()=>{
  mounted.current=true;
  const node=dialog.current;
  if(node&&!node.open)node.showModal();
  return ()=>{mounted.current=false;if(node?.open)node.close();};
 },[]);
 function set<K extends keyof VendorRecordFields>(key:K,value:VendorRecordFields[K]){
  if(locked||!controller.editable)return;
  setFields(old=>({...old,[key]:value}));setResult(null);
 }
 function dismiss(){
  if(finished.current)return;
  const close=controller.dismiss();
  if(close.allowed){finished.current=true;dialog.current?.close();onClose(close.uncertain);}
 }
 function nativeClosed(){
  const node=dialog.current;
  if(!mounted.current||finished.current||!node||node.open)return;
  // Browsers may force a native close after repeated Escape. While the
  // action is pending, reopen; otherwise reconcile the same attempt with
  // the parent. Never leave a mounted but unreachable uncertain attempt.
  if(controller.busy){node.showModal();return;}
  dismiss();
 }
 async function submit(){
  if(!valid||controller.busy||finished.current||result==="changed"||result==="recorded")return;
  setBusy(true);const outcome=await controller.submit(fields,save);
  setBusy(false);if(outcome==="busy")return;
  setResult(outcome);
  if(outcome==="recorded"&&!finished.current){
   finished.current=true;dialog.current?.close();onSaved();
  }
 }
 return <dialog ref={dialog} className="v3-b119-vendor-dialog" aria-labelledby={`${id}-title`} aria-describedby={`${id}-context`} aria-modal="true"
  onCancel={event=>{event.preventDefault();dismiss();}} onClose={nativeClosed} data-testid="b119-vendor-acceptance">
  <h2 id={`${id}-title`}>記下師傅已接單</h2>
  <p id={`${id}-context`} className="v3-b119-vendor-context">{contextText}</p>
  <p className="v3-b119-vendor-question">確認{vendorName}已同意接下這件維修？</p>
  <form aria-busy={busy} onSubmit={event=>{event.preventDefault();void submit();}}>
   <details className="v3-b119-vendor-extra">
    <summary><span className="v3-b119-chevron" aria-hidden="true"/>補充資料（選填）</summary>
    <div className="v3-b119-vendor-fields">
     <fieldset className="v3-b119-vendor-field" disabled={locked}>
      <legend>來源 <span>（選填）</span></legend>
      <div className="v3-b119-vendor-options">{SOURCES.map(source=><label className="v3-b119-option" key={source.value}>
       <input type="radio" name={`${id}-source`} value={source.value} checked={fields.source===source.value} onChange={()=>set("source",source.value)}/>
       <span>{source.label}</span></label>)}</div>
     </fieldset>
     <div className="v3-b119-vendor-field">
      <label htmlFor={`${id}-completion`}>約定完工日 <span>（選填）</span></label>
      <input id={`${id}-completion`} type="date" disabled={locked} value={fields.completionOn??""} onChange={event=>set("completionOn",event.target.value||null)}/>
      <p>尚未約定，無需填寫。</p>
     </div>
     <div className="v3-b119-vendor-field">
      <label htmlFor={`${id}-note`}>說明 <span>（選填）</span></label>
      <textarea id={`${id}-note`} rows={2} maxLength={VENDOR_NOTE_MAX} disabled={locked} value={fields.note} onChange={event=>set("note",event.target.value)}/>
     </div>
     {evidence?<div className="v3-b119-vendor-field">
      <label id={`${id}-evidence-label`}>截圖或照片 <span>（選填）</span></label>
      <div className="v3-b119-vendor-file">
       <input ref={file} id={`${id}-evidence`} type="file" accept="image/jpeg,image/png,image/webp" disabled={locked} aria-labelledby={`${id}-evidence-label`}
        onChange={event=>set("evidence",event.target.files?.[0]??null)}/>
       <label htmlFor={`${id}-evidence`}>選擇檔案</label>
       <span>{fields.evidence?.name??"尚未選擇"}</span>
       {fields.evidence?<button type="button" className="v3-b119-vendor-text" disabled={locked} onClick={()=>{if(locked||!controller.editable)return;if(file.current)file.current.value="";set("evidence",null);}}>移除</button>:null}
      </div>
     </div>:null}
    </div>
   </details>
   {result==="changed"?<p className="v3-b119-vendor-error" role="alert">狀態已變更，請重新整理。</p>:result==="retry"||result==="invalid"?<p className="v3-b119-vendor-error" role="alert">沒有存成功，請再試一次。</p>:null}
   <div className="v3-b119-vendor-actions">
    <button type="button" className="v3-b119-vendor-text" disabled={busy} onClick={dismiss}>取消</button>
    <button type="submit" className="v3-b119-vendor-primary" disabled={!valid||busy||result==="changed"||result==="recorded"}>{result==="retry"?"再試一次":"記下來"}</button>
   </div>
  </form>
 </dialog>;
}
