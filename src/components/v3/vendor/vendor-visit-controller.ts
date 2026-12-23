import { isFutureVisit } from "../../../lib/b095-visit-time";

type Fetch = (input:string,init:RequestInit)=>Promise<Response>;
type Fields = { start:string; reason:string|null };
export type VisitOutcome = "recorded" | "conflict" | "invalid" | "unavailable" | "retry" | "busy" | "refused";

export function createVisitController(deps:{fetch:Fetch; onRecorded:()=>void; onConflict:()=>void; newId?:()=>string}) {
  let busy=false;
  let pending: { requestId:string; payload:string } | null=null;
  return {
    get pending() { return pending!==null; },
    async submit(token:string,fields:Fields):Promise<VisitOutcome> {
      if (busy) return "busy";
      const payload=JSON.stringify({start:fields.start,reason:fields.reason?.trim()||null});
      if (pending&&pending.payload!==payload) return "retry";
      // Recheck at send even if a background tab missed its minute timer.
      if (!pending && !isFutureVisit(fields.start, Date.now())) return "invalid";
      pending??={requestId:(deps.newId??(()=>globalThis.crypto.randomUUID()))(),payload};
      busy=true;
      try {
        const response=await deps.fetch("/api/vendor-jobs/visit-propose",{
          method:"POST",headers:{"content-type":"application/json"},
          body:JSON.stringify({token,requestId:pending.requestId,...JSON.parse(pending.payload)}),
        });
        const result=await response.json().catch(()=>null) as {status?:string}|null;
        if(response.ok&&result?.status==="recorded"){
          pending=null;deps.onRecorded();return "recorded";
        }
        if(result?.status==="rejected_conflict"||result?.status==="rejected_state"||result?.status==="rejected_closed"){
          pending=null;deps.onConflict();return "conflict";
        }
        if(result?.status==="rejected_invalid"){pending=null;return "invalid";}
        if(response.status===404){pending=null;deps.onConflict();return "unavailable";}
        return "retry"; // uncertain or busy: same exact request id and payload
      }catch{return "retry";}
      finally{busy=false;}
    },
  };
}

/** reopenId: the repair's latest reopen when the page was read; the server refuses the record after another one. */
export type PhoneAgreementScope=({type:"vendor";token:string}|{type:"staff";ticketId:string})&{reopenId?:string};
/** The tenant staff called and when that tenant is home, saved together with the time (MGT-205-AC8). */
export type PhoneAgreementAnswer={contactId:string;slots:readonly string[]};
/** Phone agreement has a separate exact request identity and explicit confirmation.
 * A retry is the same action, not another appointment. onRefused: the server said why no time can be agreed; nothing is saved. */
export function createPhoneAgreementController(deps:{fetch:Fetch;onRecorded:()=>void;onConflict:()=>void;onRefused?:(reason:string)=>void;newId?:()=>string}){
 let busy=false,pending:{requestId:string;payload:string}|null=null;
 return {
  get pending(){return pending!==null;},
  async submit(scope:PhoneAgreementScope,start:string,confirmed:boolean,answer?:PhoneAgreementAnswer):Promise<VisitOutcome>{
   if(!confirmed)return "invalid";
   if(busy)return "busy";
   const target=scope.type==="vendor"?{token:scope.token}:{ticketId:scope.ticketId};
   const payload=JSON.stringify({...target,...(scope.reopenId?{reopenId:scope.reopenId}:{}),start,confirmed:true,...(answer?{answer}:{})});
   if(pending&&pending.payload!==payload)return "retry";
   pending??={requestId:(deps.newId??(()=>globalThis.crypto.randomUUID()))(),payload};
   busy=true;
   try{
    const response=await deps.fetch(scope.type==="vendor"?"/api/vendor-jobs/visit-phone":"/api/repair-visit-phone",
      {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({...JSON.parse(pending.payload),requestId:pending.requestId})});
    const result=await response.json().catch(()=>null) as {status?:string;reason?:string}|null;
    if(response.ok&&result?.status==="recorded"){pending=null;deps.onRecorded();return "recorded";}
    if(result?.status==="rejected_state"&&result.reason&&deps.onRefused){pending=null;deps.onRefused(result.reason);return "refused";}
    if(["rejected_conflict","rejected_state","rejected_closed"].includes(result?.status??"")){pending=null;deps.onConflict();return "conflict";}
    if(result?.status==="rejected_invalid"){pending=null;return "invalid";}
    if(response.status===401||response.status===403||response.status===404){pending=null;deps.onConflict();return "unavailable";}
    return "retry";
   }catch{return "retry";}finally{busy=false;}
  },
 };
}
