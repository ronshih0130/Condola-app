"use client";

import React, {useRef,useState} from "react";
import {useRouter} from "next/navigation";
import {RecordOnBehalfDialog,type RecordResult,type VendorRecordInput} from "../record-on-behalf/dialog";

export const VENDOR_ACCEPTANCE_ENDPOINT="/api/ticket-vendor-acceptance";
export const VENDOR_EVIDENCE_ENDPOINT="/api/ticket-vendor-acceptance/evidence";
const EVIDENCE_TYPES=["image/jpeg","image/png","image/webp"],EVIDENCE_MAX=5*1024*1024;
type Fetch=(input:string,init:RequestInit)=>Promise<Pick<Response,"ok"|"status"|"json">>;
type Step={ok:true;value:string}|{ok:false;outcome:RecordResult};

/** B2: reserve and upload the optional screenshot for this attempt (bound to its requestId, so a retry reuses the
 * same intent and re-sends the same file). A refused or oversized file is "invalid"; an unknown outcome is "retry". */
async function uploadEvidence(ticketId:string,jobId:string,attempt:VendorRecordInput,fetcher:Fetch):Promise<Step>{
 const file=attempt.evidence!;
 if(!EVIDENCE_TYPES.includes(file.type)||file.size<1||file.size>EVIDENCE_MAX)return {ok:false,outcome:"invalid"};
 let response;
 try{
  response=await fetcher(VENDOR_EVIDENCE_ENDPOINT,{method:"POST",headers:{"content-type":"application/json"},credentials:"same-origin",
   body:JSON.stringify({ticketId,jobId,requestId:attempt.requestId,mime:file.type,size:file.size})});
 }catch{return {ok:false,outcome:"retry"};}
 const prepared=await response.json().catch(()=>null) as {status?:unknown;intentId?:unknown}|null;
 if(!(response.ok&&prepared?.status==="prepared"&&typeof prepared.intentId==="string"))return {ok:false,outcome:outcome(response.status,prepared?.status)};
 try{
  response=await fetcher(`${VENDOR_EVIDENCE_ENDPOINT}/${encodeURIComponent(prepared.intentId)}`,{method:"PUT",credentials:"same-origin",
   headers:{"content-type":file.type},body:file});
 }catch{return {ok:false,outcome:"retry"};}
 const uploaded=await response.json().catch(()=>null) as {status?:unknown}|null;
 if(!(response.ok&&uploaded?.status==="verified"))return {ok:false,outcome:outcome(response.status,uploaded?.status)};
 return {ok:true,value:prepared.intentId};
}
function outcome(status:number,answer:unknown):RecordResult{
 if(answer==="rejected_invalid"||[400,413,415].includes(status))return "invalid";
 if(["rejected_state","rejected_closed","rejected_conflict"].includes(String(answer))||[401,403,404].includes(status))return "changed";
 return "retry";
}

/** The B3 save: posts the frozen attempt (same requestId on retry) and maps the gateway answer onto the dialog's
 * four outcomes. The server owns the time; an absent source/date is null. An optional file is uploaded first (B2).
 * Only an unknown outcome is "retry": a request the server refused as malformed or too large (400/413/415) is
 * "invalid", so the dialog releases it for editing instead of re-sending it for ever. */
export async function saveVendorAcceptance(ticketId:string,jobId:string,attempt:VendorRecordInput,fetcher:Fetch=fetch):Promise<RecordResult>{
 let evidenceId:string|null=null;
 if(attempt.evidence){
  const step=await uploadEvidence(ticketId,jobId,attempt,fetcher);
  if(!step.ok)return step.outcome;
  evidenceId=step.value;
 }
 let response;
 try{
  response=await fetcher(VENDOR_ACCEPTANCE_ENDPOINT,{method:"POST",headers:{"content-type":"application/json"},credentials:"same-origin",
   body:JSON.stringify({ticketId,jobId,requestId:attempt.requestId,source:attempt.source,agreedOn:attempt.completionOn,
    note:attempt.note.trim()?attempt.note:null,...(evidenceId?{evidenceId}:{})})});
 }catch{return "retry";}
 const result=await response.json().catch(()=>null) as {status?:unknown}|null;
 if(response.ok&&result?.status==="recorded")return "recorded";
 return outcome(response.status,result?.status);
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
   vendorName={vendorName} save={attempt=>save(ticketId,jobId,attempt)}
   onClose={pending=>{uncertain.current=pending?{ticketId,jobId,attempt:pending}:null;setOpen(false);if(!pending)router.refresh();}}
   onSaved={()=>{uncertain.current=null;setOpen(false);finish("recorded");}}/>:null}
 </>;
}
