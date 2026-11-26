import { withFlagGate } from '@/server/flag-gate';
import { screenshotsEnabledForOrg, prepareScreenshot } from '@/server/b086-screenshots';
import { readHandoverJson } from '@/server/handover-input';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control':'private, no-store', 'X-Content-Type-Options':'nosniff', Vary:'Cookie' };
export const POST = withFlagGate({flagKey:'tenant_payment_screenshots',flag:s=>screenshotsEnabledForOrg(s.orgId),tag:'b086',headers},async(request,session)=>{
  try {
    if(request.headers.get('origin')!==new URL(request.url).origin) return new Response(null,{status:403,headers});
    const b=await readHandoverJson(request);
    if(typeof b.requestId!=='string'||typeof b.leaseId!=='string'||typeof b.mime!=='string'||typeof b.size!=='number'
      || (b.editPaymentId!==undefined && typeof b.editPaymentId!=='string')) return new Response(null,{status:400,headers});
    return Response.json(await prepareScreenshot(session,{requestId:b.requestId,leaseId:b.leaseId,mime:b.mime,size:b.size,editPaymentId:b.editPaymentId as string|undefined}),{headers});
  } catch { return new Response(null,{status:403,headers}); }
});
