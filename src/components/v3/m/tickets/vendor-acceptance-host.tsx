"use client";

import React, {useRef,useState} from "react";
import {useRouter} from "next/navigation";
import {RecordOnBehalfDialog,type RecordResult,type VendorRecordInput} from "../record-on-behalf/dialog";

export const VENDOR_ACCEPTANCE_ENDPOINT="/api/ticket-vendor-acceptance";
type Fetch=(input:string,init:RequestInit)=>Promise<Pick<Response,"ok"|"status"|"json">>;

/** The B3 save: posts the frozen attempt (same requestId on retry) and maps the gateway answer onto the dialog's
 * four outcomes. The server owns the time; an absent source/date is null. Evidence is not sent before B2. */
export async function saveVendorAcceptance(ticketId:string,jobId:string,attempt:VendorRecordInput,fetcher:Fetch=fetch):Promise<RecordResult>{
 let response;
 try{
  response=await fetcher(VENDOR_ACCEPTANCE_ENDPOINT,{method:"POST",headers:{"content-type":"application/json"},credentials:"same-origin",
   body:JSON.stringify({ticketId,jobId,requestId:attempt.requestId,source:attempt.source,agreedOn:attempt.completionOn,
    note:attempt.note.trim()?attempt.note:null})});
 }catch{return "retry";}
 const result=await response.json().catch(()=>null) as {status?:unknown}|null;
 if(response.ok&&result?.status==="recorded")return "recorded";
 if(result?.status==="rejected_invalid")return "invalid";
 if(["rejected_state","rejected_closed","rejected_conflict"].includes(String(result?.status))||[401,403,404].includes(response.status))return "changed";
 return "retry";
}

/** MGT-152-AC4 host on /m/tickets/[id] (brand_v3; shown only from the authoritative eligibility read). The record key
 * pins this job; an uncertain attempt is settled by re-sending the same request before the dialog can open again. */
export function VendorAcceptanceHost({ticketId,jobId,vendorName,place,save=saveVendorAcceptance}:{
 ticketId:string;jobId:string;vendorName:string;place:string;save?:typeof saveVendorAcceptance;
}){
 const router=useRouter();
 const [open,setOpen]=useState(false),[checking,setChecking]=useState(false),[failed,setFailed]=useState(false);
 const uncertain=useRef<VendorRecordInput|null>(null);
 async function start(){
  if(checking)return;
  const pending=uncertain.current;
  if(!pending){setFailed(false);setOpen(true);return;}
  setChecking(true);
  const outcome=await save(ticketId,jobId,pending);
  setChecking(false);
  if(outcome==="retry"){setFailed(true);return;}
  uncertain.current=null;setFailed(false);
  if(outcome==="recorded"||outcome==="changed"){router.refresh();return;}
  setOpen(true);
 }
 return <>
  {/* eslint-disable-next-line @next/next/no-css-tags -- approved Brand 3.0 vendor acceptance entry */}
  <link rel="stylesheet" href="/brand/v3/b119-vendor-acceptance.css"/>
  <p className="v3-b119-vendor-entry">
   <button type="button" className="v3-b119-vendor-text" disabled={checking} onClick={()=>void start()} data-testid="b119-vendor-acceptance-open">師傅已接（代記錄）</button>
  </p>
  {failed?<p className="v3-b119-vendor-error" role="alert">沒有存成功，請再試一次。</p>:null}
  {open?<RecordOnBehalfDialog mode="vendor" recordKey={`vendor-acceptance:${ticketId}:${jobId}`} contextText={`${vendorName}・${place}`}
   vendorName={vendorName} evidence={false} save={attempt=>save(ticketId,jobId,attempt)}
   onClose={pending=>{uncertain.current=pending;setOpen(false);if(!pending)router.refresh();}}
   onSaved={()=>{uncertain.current=null;setOpen(false);router.refresh();}}/>:null}
 </>;
}
