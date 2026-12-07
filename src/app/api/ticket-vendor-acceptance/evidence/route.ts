import { prepareProxyEvidence } from "@/server/b119-proxy-evidence";
import { readSession } from "@/server/session";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { readCapped } from "@/server/http-body";
import { requireCurrentConsent } from "@/server/consent-gate";
import { FlowError } from "@/server/errors";

export const dynamic="force-dynamic";
const headers={"Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff"};
/** B-119 B2: reserve the optional screenshot's upload for one 「師傅已接（代記錄）」 request. Same guards as the
 * acceptance route, before the body; app.b119_evidence_prepare binds it to the actor, ticket, job and request. */
export async function POST(request:Request){
 if(request.headers.get("origin")!==new URL(request.url).origin)return new Response(null,{status:403,headers});
 if(request.headers.get("content-type")?.split(";")[0].trim().toLowerCase()!=="application/json")
  return new Response(null,{status:415,headers});
 let session;
 try{session=await guardEffectiveSession(await readSession(),"tickets.update");}catch{return new Response(null,{status:403,headers});}
 if(!session)return new Response(null,{status:401,headers});
 const blocked=await requireCurrentConsent(session,"api");
 if(blocked)return blocked;
 if(session.kind!=="staff"||!(session.role==="admin"||session.role==="manager"))return new Response(null,{status:403,headers});
 try{
  const body=await readCapped(request,1024);
  if(body===null)return new Response(null,{status:413,headers});
  const v=JSON.parse(body) as Record<string,unknown>;
  if(!v||typeof v!=="object"||Array.isArray(v)||!Object.keys(v).every(k=>["ticketId","jobId","requestId","mime","size"].includes(k))
   ||typeof v.ticketId!=="string"||typeof v.jobId!=="string"||typeof v.requestId!=="string"||typeof v.mime!=="string"||typeof v.size!=="number")
   return Response.json({status:"rejected_invalid"},{status:400,headers});
  const result=await prepareProxyEvidence(session,{ticketId:v.ticketId,jobId:v.jobId,requestId:v.requestId,mime:v.mime,size:v.size});
  const status=result.status==="prepared"?200:result.status==="rejected_invalid"?400:409;
  return Response.json(result,{status,headers});
 }catch(error){
  if(error instanceof SyntaxError)return Response.json({status:"rejected_invalid"},{status:400,headers});
  if(error instanceof FlowError)return error.key==="errors.busy"?Response.json({status:"busy"},{status:503,headers}):new Response(null,{status:403,headers});
  return Response.json({status:"unavailable"},{status:503,headers});
 }
}
