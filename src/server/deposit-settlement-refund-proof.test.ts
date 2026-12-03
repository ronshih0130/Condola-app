import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { prepareRefundProofUpload, uploadRefundProofBytes, openRefundProof } from './deposit-settlement-refund-proof';
import { addOrUpdateLine, recordPayment } from './deposit-settlement';
import { r3moAction, uploadR3moRefundProof, readR3moRefundProof } from './b011-r3mo';
import type { Session } from './types';
const id='10000000-0000-4000-8000-000000000001';
const session={kind:'staff',role:'accountant',orgId:id,liveOrgId:id,sessionId:id,userId:id,environment:'live'} as Session;
const target={leaseId:id,settlementId:id,intentId:id};
const bytes=Buffer.from('%PDF-test'), hash=createHash('sha256').update(bytes).digest('hex');
const meta={status:'ready',path:`org/${id}/settlements/${id}/refunds/${id}/sealed`,fileName:'proof.pdf',mime:'application/pdf',size:bytes.length,sha256:null as string|null};
function stub(answers: unknown[]) {
 const calls:{sql:string;args:unknown[]}[]=[]; let active=false;
 const transaction=(async (_:unknown, fn:(c:unknown)=>unknown)=>{
  active=true;try{return await fn({query:async(sql:string,args:unknown[]=[])=>{calls.push({sql,args});return {rows:[{result:sql.includes('set_config')||sql.startsWith('SET ')?null:answers.shift()}]};}});}finally{active=false;}
 }) as never;
 return {transaction,calls,active:()=>active};
}
test('MGT-168-AC5 cancellation accepted and mapped without an invented draft version',async()=>{
 const s=stub([{status:'saved',settlementId:id,revision:5,draftVersion:null,versionNo:1,cancelled:true,replayed:false}]);
 // Spec-Change: 1124b #320 「Split by duty」: cancelling a correction edits the settlement terms, so a manager (leases.edit) does it.
 const r=await addOrUpdateLine({...session,role:'manager'},{...target,requestId:id,expectedRevision:'4',op:'cancel_correction'},s);
 assert.deepEqual(r,{ok:true,settlementId:id,revision:'5',versionNo:1,cancelled:true,replayed:false});
 assert.equal(s.calls.at(-1)?.args[8],'cancel_correction');
});
test('MGT-168-AC6 upload seal/read outside transactions, first hash and fresh authorization',async()=>{
 const s=stub([meta,{...meta,sha256:hash}]);let sealed=0;
 assert.equal((await uploadRefundProofBytes(session,target,async()=>{assert.equal(s.active(),false);return bytes;},{...s,seal:async()=>{assert.equal(s.active(),false);sealed++;}})).status,'uploaded');
 assert.equal(sealed,1);assert.equal(s.calls.at(-1)?.args.at(-1),hash);
 const r=stub([{...meta,sha256:hash},{...meta,sha256:hash}]);
 const file=await openRefundProof(session,{...target,paymentId:id},{...r,read:async()=>{assert.equal(r.active(),false);return bytes;}});
 assert.deepEqual(file?.bytes,bytes);
 await assert.rejects(openRefundProof(session,{...target,paymentId:id},{...stub([{...meta,sha256:hash},null]),read:async()=>bytes}));
});
test('MGT-168-AC6 rejects type/size and forged storage descriptors before sealing',async()=>{
 for(const mime of ['text/html','image/svg+xml']) await assert.rejects(prepareRefundProofUpload(session,{...target,requestId:id,fileName:'x',mime,size:10},stub([])));
 for(const size of [0,5242881,1.2]) await assert.rejects(prepareRefundProofUpload(session,{...target,requestId:id,fileName:'x.pdf',mime:'application/pdf',size},stub([])));
 for(const bad of [Buffer.from('not-a-pdf'),Buffer.from('%PDF-too-long')]) await assert.rejects(uploadRefundProofBytes(session,target,bad,{...stub([meta]),seal:async()=>assert.fail('bad bytes sealed')}));
 await assert.rejects(uploadRefundProofBytes(session,target,bytes,{...stub([{...meta,path:meta.path.replace(id,'20000000-0000-4000-8000-000000000001')}]),seal:async()=>assert.fail('bad path sealed')}));
});
test('MGT-168-AC6 staff role matrix and proof ID forwarded only when present',async()=>{
 for(const role of ['admin','manager','accountant'] as const){const s=stub([{status:'prepared',intentId:id,replayed:false}]);assert.equal((await prepareRefundProofUpload({...session,role},{...target,requestId:id,fileName:'proof.pdf',mime:'application/pdf',size:bytes.length},s)).status,'prepared');}
 for(const s of [{...session,role:'maintenance'},{...session,kind:'tenant'},{...session,kind:'owner'}] as Session[]){await assert.rejects(prepareRefundProofUpload(s,{...target,requestId:id,fileName:'proof.pdf',mime:'application/pdf',size:bytes.length},stub([])));}
 const s=stub([{status:'invalid'}]);
 await recordPayment(session,{...target,requestId:id,amountMinor:'1',paidOn:'2026-11-20',method:'cash',proofIntentId:id},s);
 assert.match(s.calls.at(-1)!.sql,/b011_record_refund_with_proof/);assert.equal(s.calls.at(-1)?.args.at(-1),id);
});
test('MGT-168-AC5/AC6 flag OFF and throwing lookup never inspect input or receive bytes',async()=>{
 const die=async():Promise<never>=>assert.fail('OFF read input or bytes');
 for(const enabled of [async()=>false,async():Promise<boolean>=>{throw Error('lookup');}]){
  const deps={v3:async()=>true,enabled};
  for(const r of [await r3moAction(session,die,deps),await uploadR3moRefundProof(session,die,die,deps),await readR3moRefundProof(session,die,deps)]) assert.ok('reason' in r&&r.reason==='disabled');
 }
});
