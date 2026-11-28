import { FlowError } from '@/server/errors';
import { withFlagGate } from '@/server/flag-gate';
import { guardEffectiveSession } from '@/server/b017-custom-role-governance';
import { receiptsEnabled, receiptAction, readReceipts, prepareReceiptProof, receiptProofIO, type ReceiptAnswer, type ReceiptForm, type ReceiptCommand } from '@/server/b011-receipts';
import { receiveR3moBytes } from '@/server/b011-r3mo';
import { readCappedJson } from '@/server/read-capped-json';
const headers={'Cache-Control':'private, no-store',Vary:'Cookie'};
function response(r:ReceiptAnswer) {
 const code:Record<string,number>={disabled:404,not_found:404,forbidden:403,invalid:422,state:422,limit:422,stale:409,conflict:409,unavailable:503};
 return Response.json(r,{status:code[r.status]??200,headers});
}
/** PR-097(a), MGT-110-AC1..4/AC6/AC7. No portal reads or outbound. */
export const GET=withFlagGate({flagKey:'deposit_settlement',flag:s=>receiptsEnabled(s),tag:'receipt_read'},async(request,input)=>{
 let session;
 try {session=await guardEffectiveSession(input,'pay.record');} catch(e) {if(e instanceof FlowError && e.key==='errors.forbidden')return response({status:'forbidden'});throw e;}
 if(session.kind!=='staff' || !['admin','manager','accountant'].includes(session.role??''))return response({status:'forbidden'});
 const q=new URL(request.url).searchParams;
 if(q.get('action')==='proof') {
 const r=await receiptProofIO(session,async()=>({leaseId:q.get('leaseId')??'',intentId:q.get('intentId')??''}),null);
 if(r.bytes) return new Response(new Uint8Array(r.bytes),{headers:{...headers,'Content-Type':r.mime!,'X-Content-Type-Options':'nosniff','Content-Disposition':'attachment'}});
 return response(r);
 }
 return response(await readReceipts(session,async()=>q.get('leaseId')??''));
});
export const POST=withFlagGate({flagKey:'deposit_settlement',flag:s=>receiptsEnabled(s),tag:'receipt_write',sameOrigin:true},async(request,input)=>{
 let session;
 try {session=await guardEffectiveSession(input,'pay.record');} catch(e) {if(e instanceof FlowError && e.key==='errors.forbidden')return response({status:'forbidden'});throw e;}
 if(session.kind!=='staff' || !['admin','manager','accountant'].includes(session.role??''))return response({status:'forbidden'});
 if(request.headers.get('content-type')==='application/octet-stream') return response(await receiptProofIO(session,async()=>{
 const q=new URL(request.url).searchParams; return {leaseId:q.get('leaseId')??'',intentId:q.get('intentId')??''};
 },signal=>receiveR3moBytes(request,signal)));
 const body=await readCappedJson(request,16384); if(!body.ok) return response({status:'invalid'});
 const command=body.value as ReceiptCommand | {action:'prepare';form:ReceiptForm & {fileName:string;mime:string;size:number}};
 if(command?.action==='prepare') return response(await prepareReceiptProof(session,async()=>command.form));
 // AC11: forward the displayed expectedSourceRevision unchanged; never replace it with a fresh read.
 return response(await receiptAction(session,async()=>command));
});
