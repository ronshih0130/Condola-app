import { withFlagGate } from "@/server/flag-gate";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { m176Admitted, m176Call, m176Enabled, type M176Answer } from "@/server/mgt176-payee";
import { readCappedJson } from "@/server/read-capped-json";

export const dynamic="force-dynamic";
const headers = {"Cache-Control":"private, no-store", Vary:"Cookie"};
function response(r:M176Answer) {
  const codes:Record<string,number> = {ok:200,disabled:404,forbidden:403,invalid:422,conflict:409,confirmation_required:409,unavailable:503};
  return Response.json(r,{status:codes[r.status] ?? 503,headers});
}
export const GET = withFlagGate({flagKey:"mgt176_payee_s1",flag:async s=>await brandV3EnabledForOrg(s.orgId) && await m176Enabled(s),tag:"m176_read"},async (request,s)=>{
  if (!m176Admitted(s,false)) return response({status:"forbidden"});
  const q=new URL(request.url).searchParams;
  if(s.kind==="owner" && (q.has("kind")||q.has("target"))) return response({status:"forbidden"});
  return response(s.kind==="owner" ? await m176Call(s,"portal","",null) : await m176Call(s,"read",q.get("kind")??"",q.get("target")??""));
});
export const POST = withFlagGate({flagKey:"mgt176_payee_s1",flag:async s=>await brandV3EnabledForOrg(s.orgId) && await m176Enabled(s),tag:"m176_write",sameOrigin:true},async (request,s)=>{
  if (!m176Admitted(s,true)) return response({status:"forbidden"});
  const body=await readCappedJson(request,4096);
  if (!body.ok) return response({status:"invalid"});
  const f=body.value as Record<string,unknown> | null;
  if (!f || typeof f.target!=="string" || (f.op!=="save" && f.op!=="add") || typeof f.kind!=="string") return response({status:"invalid"});
  return response(await m176Call(s,f.op,f.kind,f.target,f));
});
