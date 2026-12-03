import { parsePhoneInput, recordVendorPhone } from "@/server/b095-vendor-visit";
import { readCapped } from "@/server/http-body";
import { FlowError } from "@/server/errors";
import { vendorTokenAcceptable } from "@/server/vendor-repair-rules";

export const dynamic="force-dynamic";
const headers={"Cache-Control":"private, no-store"};
/** R13 D1: explicit phone confirmation plus existing admitted vendor gateway. */
export async function POST(request:Request){
 const origin=request.headers.get("origin");
 if(origin&&origin!==new URL(request.url).origin)return new Response(null,{status:403,headers});
 if(request.headers.get("content-type")?.split(";")[0].trim().toLowerCase()!=="application/json")
  return new Response(null,{status:415,headers});
 try{
  const body=await readCapped(request,8000);
  if(body===null)return new Response(null,{status:413,headers});
  const v=JSON.parse(body) as Record<string,unknown>|null;
  if(!v||Array.isArray(v)||typeof v!=="object"||Object.keys(v).sort().join()!==["confirmed","requestId","start","token"].join()
   ||v.confirmed!==true||typeof v.token!=="string"||!vendorTokenAcceptable(v.token))
    return Response.json({status:"rejected_invalid"},{status:400,headers});
  const input=parsePhoneInput({requestId:v.requestId,start:v.start});
  if(!input)return Response.json({status:"rejected_invalid"},{status:400,headers});
  const result=await recordVendorPhone(v.token,input);
  const status=result.status==="recorded"?200:result.status==="busy"?503:
   result.status==="rejected_invalid"?400:409;
  return Response.json(result,{status,headers});
 }catch(error){
  if(error instanceof SyntaxError)return Response.json({status:"rejected_invalid"},{status:400,headers});
  if(error instanceof FlowError)return new Response(null,{status:404,headers});
  return Response.json({status:"unavailable"},{status:503,headers});
 }
}
