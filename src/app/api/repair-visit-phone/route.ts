import { parseStaffPhoneInput,recordStaffPhone } from "@/server/b095-vendor-visit";
import { readSession } from "@/server/session";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { readCapped } from "@/server/http-body";
import { requireCurrentConsent } from "@/server/consent-gate";
import { FlowError } from "@/server/errors";

export const dynamic="force-dynamic";
const headers={"Cache-Control":"private, no-store"};
/** R13 D1 staff dialog. Current session, consent and S1's effective authority
 * are rechecked; the client never supplies an organization or actor. */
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
  const body=await readCapped(request,2048);
  if(body===null)return new Response(null,{status:413,headers});
  const v=JSON.parse(body) as Record<string,unknown>|null;
  if(!v||Array.isArray(v)||typeof v!=="object"||Object.keys(v).sort().join()!==["confirmed","requestId","start","ticketId"].join()||v.confirmed!==true)
   return Response.json({status:"rejected_invalid"},{status:400,headers});
  const input=parseStaffPhoneInput({ticketId:v.ticketId,requestId:v.requestId,start:v.start});
  if(!input)return Response.json({status:"rejected_invalid"},{status:400,headers});
  const result=await recordStaffPhone(session,input);
  const status=result.status==="recorded"?200:result.status==="busy"?503:result.status==="rejected_invalid"?400:409;
  return Response.json(result,{status,headers});
 }catch(error){
  if(error instanceof SyntaxError)return Response.json({status:"rejected_invalid"},{status:400,headers});
  if(error instanceof FlowError)return new Response(null,{status:403,headers});
  return Response.json({status:"unavailable"},{status:503,headers});
 }
}
