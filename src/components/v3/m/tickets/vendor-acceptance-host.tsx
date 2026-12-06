"use client";

import React, {useRef,useState} from "react";
import {useRouter} from "next/navigation";
import {RecordOnBehalfDialog,type RecordResult,type VendorRecordInput} from "../record-on-behalf/dialog";

export const VENDOR_ACCEPTANCE_ENDPOINT="/api/ticket-vendor-acceptance";
type Fetch=(input:string,init:RequestInit)=>Promise<Pick<Response,"ok"|"status"|"json">>;

/** The B3 save: posts the frozen attempt (same requestId on retry) and maps the gateway answer onto the dialog's
 * four outcomes. The server owns the time; an absent source/date is null. Evidence is not sent before B2.
 * Only an unknown outcome is "retry": a request the server refused as malformed or too large (400/413/415) is
 * "invalid", so the dialog releases it for editing instead of re-sending it for ever. */
export async function saveVendorAcceptance(ticketId:string,jobId:string,attempt:VendorRecordInput,fetcher:Fetch=fetch):Promise<RecordResult>{
 let response;
 try{
  response=await fetcher(VENDOR_ACCEPTANCE_ENDPOINT,{method:"POST",headers:{"content-type":"application/json"},credentials:"same-origin",
   body:JSON.stringify({ticketId,jobId,requestId:attempt.requestId,source:attempt.source,agreedOn:attempt.completionOn,
    note:attempt.note.trim()?attempt.note:null})});
 }catch{return "retry";}
 const result=await response.json().catch(()=>null) as {status?:unknown}|null;
 if(response.ok&&result?.status==="recorded")return "recorded";
 if(result?.status==="rejected_invalid"||[400,413,415].includes(response.status))return "invalid";
 if(["rejected_state","rejected_closed","rejected_conflict"].includes(String(result?.status))||[401,403,404].includes(response.status))return "changed";
 return "retry";
}

type Uncertain={ticketId:string;jobId:string;attempt:VendorRecordInput};
/** MGT-152-AC4 host on /m/tickets/[id] (brand_v3; shown only from the authoritative eligibility read; the page keys it
 * by ticket and job). An uncertain attempt is pinned to its ticket and job and settled by re-sending the same request
 * before the dialog can open again; one for another ticket or job is never sent here. */
export function VendorAcceptanceHost({ticketId,jobId,vendorName,place,save=saveVendorAcceptance}:{
 ticketId:string;jobId:string;vendorName:string;place:string;save?:typeof saveVendorAcceptance;
}){
 const router=useRouter();
 const [open,setOpen]=useState(false),[checking,setChecking]=useState(false);
 const [notice,setNotice]=useState<"retry"|"changed"|null>(null),[done,setDone]=useState(false);
 const uncertain=useRef<Uncertain|null>(null),busy=useRef(false);
 function finish(outcome:"recorded"|"changed"){
  setDone(true);setNotice(outcome==="changed"?"changed":null);router.refresh();
 }
 async function start(){
  if(busy.current||done)return;
  const held=uncertain.current;
  if(held&&(held.ticketId!==ticketId||held.jobId!==jobId))uncertain.current=null;
  const pending=uncertain.current;
  if(!pending){setNotice(null);setOpen(true);return;}
  busy.current=true;setChecking(true);
  let outcome:RecordResult;
  try{outcome=await save(ticketId,jobId,pending.attempt);}catch{outcome="retry";}
  finally{busy.current=false;setChecking(false);}
  if(outcome==="retry"){setNotice("retry");return;}
  uncertain.current=null;
  if(outcome==="recorded"||outcome==="changed"){finish(outcome);return;}
  setNotice(null);setOpen(true);
 }
 return <>
  {/* eslint-disable-next-line @next/next/no-css-tags -- approved Brand 3.0 vendor acceptance entry (the dialog's own link loads only while open) */}
  <link rel="stylesheet" href="/brand/v3/b119-vendor-acceptance.css"/>
  {done?null:<p className="v3-b119-vendor-entry">
   <button type="button" className="v3-b119-vendor-text" disabled={checking||open} onClick={()=>void start()} data-testid="b119-vendor-acceptance-open">師傅已接（代記錄）</button>
  </p>}
  {notice==="retry"?<p className="v3-b119-vendor-error" role="alert">沒有存成功，請再試一次。</p>
   :notice==="changed"?<p className="v3-b119-vendor-error" role="alert">狀態已變更，請重新整理。</p>:null}
  {open?<RecordOnBehalfDialog mode="vendor" recordKey={`vendor-acceptance:${ticketId}:${jobId}`} contextText={`${vendorName}・${place}`}
   vendorName={vendorName} evidence={false} save={attempt=>save(ticketId,jobId,attempt)}
   onClose={pending=>{uncertain.current=pending?{ticketId,jobId,attempt:pending}:null;setOpen(false);if(!pending)router.refresh();}}
   onSaved={()=>{uncertain.current=null;setOpen(false);finish("recorded");}}/>:null}
 </>;
}
