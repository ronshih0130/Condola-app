import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { validateReceipt, validReceiptDate, receiptAction, readReceipts, prepareReceiptProof, receiptProofIO } from './b011-receipts';
import type { Session } from './types';
const id=randomUUID();
const s:Session={userId:id,sessionId:id,orgId:id,liveOrgId:id,kind:'staff',role:'admin',environment:'live',locale:'zh-TW',calendar:'gregorian',name:'',email:'',leaseId:null};
const f={requestId:id,leaseId:id,amountMinor:'1',receivedOn:'2024-02-29'};
test('PR-097(a) MGT-110-AC2/AC7 strict dates and exact integer minor-unit amounts',()=>{
 assert.equal(validateReceipt(f),null);
 for(const date of ['2023-02-29','2024-04-31','infinity','0000-01-01','2024-1-01','2024-02-29T00:00:00Z']) assert.equal(validReceiptDate(date),false,date);
 for(const date of ['0001-01-01','9999-12-31','2000-02-29']) assert.equal(validReceiptDate(date),true,date);
 assert.equal(validateReceipt({...f,amountMinor:''})?.message,'請填金額。');
 for(const amountMinor of ['0','-1','-0']) assert.equal(validateReceipt({...f,amountMinor})?.message,'金額要大於 0。');
 for(const amountMinor of ['1.1','NaN','Infinity','1000000000000001','01','1e2']) assert.equal(validateReceipt({...f,amountMinor})?.status,'invalid');
 assert.equal(validateReceipt({...f,amountMinor:'1000000000000000'}),null);
 assert.equal(validateReceipt({...f,method:null}),null);
 assert.equal(validateReceipt({...f,receiptId:id,expectedRevision:0})?.status,'invalid');
 assert.equal(validateReceipt({...f,confirm:{allowOver:true,sourceRevision:'0',agreedMinor:'0'}}),null);
});
test('PR-097(a) MGT-110-AC7 OFF and lookup failure never read lazy input or bytes',async()=>{
 const never=async():Promise<never>=>{assert.fail('input or bytes read');};
 for(const enabled of [async()=>false,async()=>{throw Error('lookup');}]) {
 const d={enabled};
 assert.equal((await receiptAction(s,never,d)).status,'disabled');
 assert.equal((await readReceipts(s,never,d)).status,'disabled');
 assert.equal((await prepareReceiptProof(s,never,d)).status,'disabled');
 assert.equal((await receiptProofIO(s,never,never,d)).status,'disabled');
 }
});
test('PR-097(a) MGT-110-AC7 maintenance cannot enter receipt/proof operations',async()=>{
 const never=async():Promise<never>=>{assert.fail('input read');},d={enabled:async()=>true}, m={...s,role:'maintenance' as const};
 for(const r of [await receiptAction(m,never,d),await readReceipts(m,never,d),await prepareReceiptProof(m,never,d),await receiptProofIO(m,never,never,d)]) assert.equal(r.status,'forbidden');
});
