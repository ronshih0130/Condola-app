import { withFlagGate } from '@/server/flag-gate';
import { guardEffectiveSession } from '@/server/b017-custom-role-governance';
import { r3moEnabled, r3moAction, loadR3mo, uploadR3mo, readR3moEvidence, receiveR3moBytes, uploadR3moRefundProof, readR3moRefundProof, type R3moCommand } from '@/server/b011-r3mo';
import { FlowError } from '@/server/errors';
import { readCappedJson } from '@/server/read-capped-json';

const headers = { 'Cache-Control': 'private, no-store', Vary: 'Cookie' };
/** MGT-168: JSON adapter only; the existing management page is not changed. */
export const GET = withFlagGate({ flagKey: 'deposit_settlement', flag: s => r3moEnabled(s), tag: 'r3mo_read' }, async (request, input) => {
 let session;
 try { session = await guardEffectiveSession(input, 'pay.record'); }
 catch (e) { if(e instanceof FlowError && e.key === 'errors.forbidden') return Response.json({ok:false,reason:'forbidden',message:{key:'noPermission'}},{status:403,headers}); throw e; }
 if (new URL(request.url).searchParams.get('action') === 'refundProof') {
  const result = await readR3moRefundProof(session, async () => {
   const q=new URL(request.url).searchParams;
   return {leaseId:q.get('leaseId')??'',settlementId:q.get('settlementId')??'',paymentId:q.get('paymentId')??''};
  });
  if ('bytes' in result) return new Response(new Uint8Array(result.bytes), {headers:{...headers,'Content-Type':result.mime,'X-Content-Type-Options':'nosniff','Content-Disposition':'attachment'}});
  return Response.json(result,{status:result.reason==='forbidden'?403:404,headers});
 }
 if (new URL(request.url).searchParams.get('action') === 'evidence') {
  const result = await readR3moEvidence(session, async () => {
   const q=new URL(request.url).searchParams;
   return { leaseId:q.get('leaseId')??'', settlementId:q.get('settlementId')??'', lineId:q.get('lineId')??'', evidenceId:q.get('evidenceId')??'', versionNo:Number(q.get('versionNo')) };
  });
  if ('bytes' in result) return new Response(new Uint8Array(result.bytes), {headers:{...headers,'Content-Type':result.mime,'X-Content-Type-Options':'nosniff','Content-Disposition':'attachment'}});
  return Response.json(result,{status:result.reason==='disabled'?404:result.reason==='forbidden'?403:404,headers});
 }
 const result = await loadR3mo(session, async () => new URL(request.url).searchParams.get('leaseId') ?? '');
 return Response.json(result, { status: result.state === 'off' ? 404 : result.state === 'forbidden' ? 403 : result.state === 'invalid' ? 400 : result.state === 'ready' || result.state === 'none' ? 200 : 503, headers });
});
export const POST = withFlagGate({ flagKey: 'deposit_settlement', flag: s => r3moEnabled(s), tag: 'r3mo_write', sameOrigin: true }, async (request, input) => {
 // MGT-170: route discrimination is outside the JSON payload, so the full-bill OFF decision precedes admission and body reads.
 if (new URL(request.url).searchParams.get('action') === 'addElectricity') {
  const result=await r3moAction(input,async()=>{
   const body=await readCappedJson(request,512*1024);
   return (body.ok?body.value:null) as R3moCommand;
  },{},'addElectricity');
  return Response.json(result,{status:'reason' in result&&result.reason==='disabled'?404:'reason' in result&&result.reason==='forbidden'?403:200,headers});
 }
 let session;
 try { session = await guardEffectiveSession(input, 'pay.record'); }
 catch (e) { if(e instanceof FlowError && e.key === 'errors.forbidden') return Response.json({ok:false,reason:'forbidden',message:{key:'noPermission'}},{status:403,headers}); throw e; }
 if (request.headers.get('content-type') === 'application/octet-stream') {
  const upload = new URL(request.url).searchParams.get('action') === 'refundProof' ? uploadR3moRefundProof : uploadR3mo;
  const result=await upload(session,async()=>{
   const q=new URL(request.url).searchParams;
   return {leaseId:q.get('leaseId')??'',settlementId:q.get('settlementId')??'',lineId:q.get('lineId')??'',intentId:q.get('intentId')??''};
  }, signal=>receiveR3moBytes(request,signal));
  return Response.json(result,{status:'reason' in result && result.reason==='disabled'?404:'reason' in result && result.reason==='forbidden'?403:200,headers});
 }
 const result = await r3moAction(session, async () => {
  const body = await readCappedJson(request, 512*1024);
  return (body.ok ? body.value : null) as R3moCommand;
 });
 return Response.json(result, { status: 'reason' in result && result.reason === 'disabled' ? 404 : 'reason' in result && result.reason === 'forbidden' ? 403 : 200, headers });
});
