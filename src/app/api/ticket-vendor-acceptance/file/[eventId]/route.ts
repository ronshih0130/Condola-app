import { openProxyEvidence } from "@/server/b119-proxy-evidence";
import { readSession } from "@/server/session";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { requireCurrentConsent } from "@/server/consent-gate";

export const dynamic="force-dynamic";
const headers={"Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff",Vary:"Cookie"};
type Ctx={params:Promise<{eventId:string}>};
/** B-119 B2 (MGT-152-AC5): the file of one recorded 「師傅已接（代記錄）」, for admitted staff only (native admin/manager
 * AND effective tickets.update, the flag). Anything else, including no file, is the same 404. */
export async function GET(_request:Request,ctx:Ctx){
 let session;
 try{session=await guardEffectiveSession(await readSession(),"tickets.update");}catch{return new Response(null,{status:404,headers});}
 // No session or no current consent: the same 404 as everyone else not admitted (Gemini B2 MINOR 1).
 if(!session||await requireCurrentConsent(session,"api"))return new Response(null,{status:404,headers});
 if(session.kind!=="staff"||!(session.role==="admin"||session.role==="manager"))return new Response(null,{status:404,headers});
 try{
  const file=await openProxyEvidence(session,(await ctx.params).eventId);
  if(!file)return new Response(null,{status:404,headers});
  return new Response(Buffer.from(file.bytes),{headers:{...headers,"Content-Type":file.mime,"Content-Disposition":"inline; filename=\"evidence\""}});
 }catch{return new Response(null,{status:503,headers});}
}
