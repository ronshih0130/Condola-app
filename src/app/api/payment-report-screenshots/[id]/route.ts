import { withFlagGate } from '@/server/flag-gate';
import { screenshotsEnabledForOrg, uploadScreenshot, discardScreenshot, openScreenshot, receiveScreenshot } from '@/server/b086-screenshots';
export const dynamic='force-dynamic';
type Ctx={params:Promise<{id:string}>};
const headers={'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff',Vary:'Cookie'};
export const PUT=withFlagGate<Ctx>({flagKey:'tenant_payment_screenshots',flag:s=>screenshotsEnabledForOrg(s.orgId),tag:'b086',headers},async(request,session,ctx)=>{
  try {
    if(request.headers.get('origin')!==new URL(request.url).origin) return new Response(null,{status:403,headers});
    const {id}=await ctx.params;
    return Response.json(await uploadScreenshot(session,id,()=>receiveScreenshot(request)),{headers});
  } catch { return new Response(null,{status:403,headers}); }
});
export const DELETE=withFlagGate<Ctx>({flagKey:'tenant_payment_screenshots',flag:s=>screenshotsEnabledForOrg(s.orgId),tag:'b086',headers},async(request,session,ctx)=>{
  try {
    if(request.headers.get('origin')!==new URL(request.url).origin) return new Response(null,{status:403,headers});
    return Response.json(await discardScreenshot(session,(await ctx.params).id),{headers});
  } catch { return new Response(null,{status:403,headers}); }
});
export const GET=withFlagGate<Ctx>({flagKey:'tenant_payment_screenshots',flag:s=>screenshotsEnabledForOrg(s.orgId),tag:'b086',headers},async(request,session,ctx)=>{
  try {
    const query=new URL(request.url).searchParams, view=query.get('view');
    if(view!=='own'&&view!=='confirm'&&view!=='history'&&view!=='owner') return new Response(null,{status:403,headers});
    const file=await openScreenshot(session,{paymentId:(await ctx.params).id,view,statementId:query.get('statement')??undefined});
    if(!file) return new Response(null,{status:403,headers});
    return new Response(Buffer.from(file.bytes),{headers:{...headers,'Content-Type':file.mime,'Content-Disposition':'inline; filename="screenshot"'}});
  } catch { return new Response(null,{status:403,headers}); }
});
