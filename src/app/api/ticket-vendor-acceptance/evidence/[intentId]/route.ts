import { receiveEvidence, uploadProxyEvidence } from "@/server/b119-proxy-evidence";
import { readSession } from "@/server/session";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { requireCurrentConsent } from "@/server/consent-gate";
import { FlowError } from "@/server/errors";

export const dynamic="force-dynamic";
const headers={"Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff"};
type Ctx={params:Promise<{intentId:string}>};
/** B-119 B2: the screenshot's bytes for a prepared intent. Guards before the body; the server checks the declared
 * size, the type signature and the hash, seals the bytes and only then claims the intent. Same bytes: idempotent. */
export async function PUT(request:Request,ctx:Ctx){
 if(request.headers.get("origin")!==new URL(request.url).origin)return new Response(null,{status:403,headers});
 let session;
 try{session=await guardEffectiveSession(await readSession(),"tickets.update");}catch{return new Response(null,{status:403,headers});}
 if(!session)return new Response(null,{status:401,headers});
 const blocked=await requireCurrentConsent(session,"api");
 if(blocked)return blocked;
 if(session.kind!=="staff"||!(session.role==="admin"||session.role==="manager"))return new Response(null,{status:403,headers});
 try{
  const {intentId}=await ctx.params;
  const result=await uploadProxyEvidence(session,intentId,()=>receiveEvidence(request));
  return Response.json(result,{status:result.status==="verified"?200:409,headers});
 }catch(error){
  if(error instanceof FlowError){
   if(error.key==="errors.photoSize")return Response.json({status:"too_large"},{status:413,headers});
   if(error.key==="errors.photoType")return Response.json({status:"rejected_invalid"},{status:400,headers});
   if(error.key==="errors.busy"||error.key==="errors.photoStorage")return Response.json({status:"unavailable"},{status:503,headers});
   return new Response(null,{status:403,headers});
  }
  return Response.json({status:"unavailable"},{status:503,headers});
 }
}
