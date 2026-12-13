import { parseProxyAcceptanceInput, recordProxyAcceptance } from "@/server/b119-vendor-acceptance";
import { readSession } from "@/server/session";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { readCapped } from "@/server/http-body";
import { requireCurrentConsent } from "@/server/consent-gate";
import { FlowError } from "@/server/errors";

export const dynamic="force-dynamic";
const headers={"Cache-Control":"private, no-store"};
/** B-119 B3 (MGT-152-AC4): 「師傅已接（代記錄）」. Strict same-origin, effective tickets.update and current consent
 * before the body; the client never supplies an organization, actor or time. app.b119_staff_record_acceptance
 * re-checks the flag, native admin/manager, the job's state and replay. Nothing here sends a message. */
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
  const body=await readCapped(request,4096);
  if(body===null)return new Response(null,{status:413,headers});
  const input=parseProxyAcceptanceInput(JSON.parse(body));
  if(!input)return Response.json({status:"rejected_invalid"},{status:400,headers});
  const result=await recordProxyAcceptance(session,input);
  const status=result.status==="recorded"?200:result.status==="busy"?503:result.status==="rejected_invalid"?400:409;
  return Response.json(result.status==="recorded"?{status:"recorded",replayed:result.replayed}:{status:result.status},{status,headers});
 }catch(error){
  if(error instanceof SyntaxError)return Response.json({status:"rejected_invalid"},{status:400,headers});
  if(error instanceof FlowError)return new Response(null,{status:403,headers});
  return Response.json({status:"unavailable"},{status:503,headers});
 }
}
