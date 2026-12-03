type Fetch = (input:string,init:RequestInit)=>Promise<Response>;
type Fields = { start:string; reason:string|null };
export type VisitOutcome = "recorded" | "conflict" | "invalid" | "unavailable" | "retry" | "busy";

export function createVisitController(deps:{fetch:Fetch; onRecorded:()=>void; onConflict:()=>void; newId?:()=>string}) {
  let busy=false;
  let pending: { requestId:string; payload:string } | null=null;
  return {
    get pending() { return pending!==null; },
    async submit(token:string,fields:Fields):Promise<VisitOutcome> {
      if (busy) return "busy";
      const payload=JSON.stringify({start:fields.start,reason:fields.reason?.trim()||null});
      if (pending&&pending.payload!==payload) return "retry";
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
