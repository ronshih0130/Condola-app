import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { validateReceipt, validateReceiptVoid, validReceiptDate, receiptAction, readReceipts, prepareReceiptProof, receiptProofIO } from './b011-receipts';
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

test('Round 33 MGT-110-AC9 date errors use approved field copy',()=>{
 for(const receivedOn of ['', '  ', undefined, null]) assert.deepEqual(validateReceipt({...f,receivedOn:receivedOn as string}),{status:'invalid',field:'receivedOn',key:'dateRequired',message:'請填日期。'});
 for(const receivedOn of ['2023-02-29','0000-01-01','2024-04-31',42]) assert.deepEqual(validateReceipt({...f,receivedOn:receivedOn as string}),{status:'invalid',field:'receivedOn',key:'dateInvalid',message:'日期格式不正確，請再檢查一次。'});
});

test('Round 33 MGT-110-AC10 void validates lineage, revision and 1–500 code-point reason',()=>{
 const v={requestId:id,leaseId:id,receiptId:id,expectedRevision:1,reason:'重複記錄'};
 assert.equal(validateReceiptVoid(v),null);
 assert.equal(validateReceiptVoid({...v,reason:'😀'.repeat(500)}),null);
 for(const reason of ['', ' \t\n', '字'.repeat(501), null, 42]) assert.deepEqual(validateReceiptVoid({...v,reason:reason as string}),{status:'invalid',field:'reason'});
 for(const expectedRevision of [0,-1,1.5,2147483648])assert.equal(validateReceiptVoid({...v,expectedRevision})?.status,'invalid');
 for(const key of ['requestId','leaseId','receiptId'])assert.equal(validateReceiptVoid({...v,[key]:'bad'})?.status,'invalid');
});
test('Round 33 MGT-110-AC10 void gateway pins identity and arguments; role and flag gates precede input',async()=>{
 const form={requestId:id,leaseId:id,receiptId:id,expectedRevision:2,reason:'重複記錄'};
 const calls:{sql:string;args:unknown[]|undefined}[]=[];
 const transaction=(async(user:string,run:(c:unknown)=>Promise<unknown>)=>{
 assert.equal(user,s.userId);
 return run({query:async(sql:string,args?:unknown[])=>{calls.push({sql,args});return {rows:[{result:{status:'saved',replayed:true}}]};}});
 }) as never;
 for(const role of ['admin','manager','accountant'] as const){
 assert.deepEqual(await receiptAction({...s,role},async()=>({action:'void',form}),{enabled:async()=>true,transaction}),{status:'saved',replayed:true});
 }
 assert.equal(calls.filter(x=>x.sql.includes('app.b011_receipt_void')).length,3);
 assert.deepEqual(calls.find(x=>x.sql.includes('app.b011_receipt_void'))?.args,[id,id,'live',id,id,id,id,2,'重複記錄']);
 for(const actor of [{...s,role:'maintenance' as const},{...s,kind:'owner' as const},{...s,kind:'tenant' as const}]){
 assert.equal((await receiptAction(actor,async()=>{assert.fail('denied actor read input');},{enabled:async()=>true,transaction})).status,'forbidden');
 }
 const before=calls.length;
 assert.equal((await receiptAction(s,async()=>({action:'void',form:{...form,reason:''}}),{enabled:async()=>true,transaction})).status,'invalid');
 for(const enabled of [async()=>false,async()=>{throw Error('lookup');}])assert.equal((await receiptAction(s,async()=>{assert.fail('void input read while OFF');},{enabled,transaction})).status,'disabled');
 assert.equal(calls.length,before);
});
test('Round 33 MGT-110-AC9 SQL date keys map through the same approved copy',async()=>{
 for(const [key,message] of [['dateRequired','請填日期。'],['dateInvalid','日期格式不正確，請再檢查一次。']]){
 const transaction=(async(_user:string,run:(c:unknown)=>Promise<unknown>)=>run({query:async()=>({rows:[{result:{status:'invalid',field:'receivedOn',key}}]})})) as never;
 assert.deepEqual(await receiptAction(s,async()=>({action:'record',form:f}),{enabled:async()=>true,transaction}),{status:'invalid',field:'receivedOn',key,message});
 }
});

test('Round 33 build-session regressions: scope precedes early flag checks; guard resolves overloaded open',async()=>{
 const {readFileSync}=await import('node:fs');
 const sql=readFileSync('supabase/migrations/20261127100000_b011_mgt110_receipts.sql','utf8');
 assert.match(sql,/oid='app\.b011_open'::regproc/);
 for(const name of ['receipt_write','receipt_void','receipt_access','open','edit_draft','send','view']){
 const bodies=[...sql.matchAll(new RegExp(`CREATE (?:OR REPLACE )?FUNCTION app\\.b011_${name}\\([\\s\\S]*?END \\$\\$;`,'g'))];
 assert.ok(bodies.length,name);
 for(const [body] of bodies){
 assert.ok(body.indexOf('PERFORM app.b011_scope')<body.indexOf('IF NOT app.b011_enabled'),`${name}: scope before flag`);
 }
 }
});

test('MGT-110-AC1/AC8/AC10 read metadata stays behind authorized gateway and binds org/lease/actor ids',async()=>{
 const actor=randomUUID(), lease=randomUUID();
 for(const role of ['admin','manager','accountant'] as const){
  const calls:{sql:string;args:unknown[]|undefined}[]=[];
  const transaction=(async(_user:string,run:(c:unknown)=>Promise<unknown>)=>run({
   query:async(sql:string,args?:unknown[])=>{
    calls.push({sql,args});
    if(sql.includes('app.b011_receipt_access')) return {rows:[{result:{status:'ready',currency:'USD',amountMinor:'100',agreedMinor:'200',sourceRevision:'1',receipts:[{createdBy:actor}]}}]};
    if(sql.includes('app.mgt224_deposit_state')) return {rows:[{recordedMinor:'100',unrecordedMinor:'0',openMinor:'100',rest:false}]};
    if(sql.includes('public.leases l')) return {rows:[{companyZone:'Asia/Taipei',address:'A',tenant:'T',start:'2026-11-28',state:'active',minorUnit:2}]};
    if(sql.includes('public.profiles p')) return {rows:[{id:actor,name:'王怡君'}]};
    return {rows:[]};
   },
  })) as never;
  const result=await readReceipts({...s,role},async()=>lease,{enabled:async()=>true,transaction});
  assert.equal(result.status,'ready');
  assert.equal(result.companyZone,'Asia/Taipei');
  assert.deepEqual(result.lease,{address:'A',tenant:'T',start:'2026-11-28',state:'active',minorUnit:2});
  assert.deepEqual(result.receipts,[{createdBy:actor,actorName:'王怡君'}]);
  assert.deepEqual(calls.find(c=>c.sql.includes('public.leases l'))?.args,[s.orgId,lease]);
  assert.deepEqual(calls.find(c=>c.sql.includes('public.profiles p'))?.args,[s.orgId,[actor]]);
  assert.ok(calls.findIndex(c=>c.sql.includes('app.b011_receipt_access'))<calls.findIndex(c=>c.sql.includes('public.leases l')));
 }
 const transaction=(async(_user:string,run:(c:unknown)=>Promise<unknown>)=>run({
  query:async(sql:string)=>{
   assert.doesNotMatch(sql,/public\.leases l|public\.profiles p/);
   return {rows:[{result:{status:'not_found'}}]};
  },
 })) as never;
 assert.deepEqual(await readReceipts(s,async()=>lease,{enabled:async()=>true,transaction}),{status:'not_found'});
});

test('MGT-110-AC11 ordinary record forwards displayed source revision independently of confirmation',async()=>{
 const calls:{sql:string;args:unknown[]|undefined}[]=[];
 const transaction=(async(_user:string,run:(c:unknown)=>Promise<unknown>)=>run({query:async(sql:string,args?:unknown[])=>{calls.push({sql,args});return {rows:[{result:{status:'stale'}}]};}})) as never;
 assert.deepEqual(await receiptAction(s,async()=>({action:'record',form:{...f,expectedSourceRevision:'7'}}),{enabled:async()=>true,transaction}),{status:'stale'});
 const call=calls.find(c=>c.sql.includes('app.b011_receipt_write'));
 assert.match(call!.sql,/\$16::bigint/);
 assert.equal(call!.args![15],'7');
 assert.equal(call!.args![13],null);
});

test('MGT-110-AC11 overload preserves merged lock order, validation and writes byte-for-byte except source contract',async()=>{
 const {readFileSync}=await import('node:fs');
 const original=readFileSync('supabase/migrations/20261127100000_b011_mgt110_receipts.sql','utf8').match(/CREATE FUNCTION app\.b011_receipt_write\([\s\S]*?END \$\$;/)![0];
 const sql=readFileSync('supabase/migrations/20261127200000_b011_receipt_record_stale.sql','utf8');
 const current=sql.match(/CREATE FUNCTION app\.b011_receipt_write\([\s\S]*?END \$\$;/)![0];
 const check=" IF p_receipt IS NULL AND p_expected_source IS NOT NULL AND p_expected_source IS DISTINCT FROM total.revision THEN RETURN '{\"status\":\"stale\"}'; END IF;\n";
 assert.ok(current.includes(check));
 assert.ok(current.indexOf('pg_advisory_xact_lock(hashtextextended(\'b011/lease/')<current.indexOf(check));
 assert.ok(current.indexOf('prior:=app.b011_replay')<current.indexOf(check));
 assert.ok(current.indexOf(check)<current.indexOf('INSERT INTO app.deposit_receipts'));
 assert.equal(current.replace(',p_expected_source bigint)',')')
 .replace(",'expectedSourceRevision',p_expected_source","")
 .replace(' -- MGT-110-AC11: compare the displayed source under the existing lease lock, after exact replay.\n','')
 .replace(' -- MGT-110-AC11: the check applies when the caller sends the revision it displayed (the 押金 page always does); server callers without it keep the merged #363 behaviour.\n','')
 .replace(check,''),original);
});
test('MGT-110-AC11 malformed source cannot reach bigint cast',()=>{
 for(const expectedSourceRevision of ['-1','01','1.5','9223372036854775808','1e3',42,null]) {
  assert.equal(validateReceipt({...f,expectedSourceRevision:expectedSourceRevision as string})?.status,'invalid');
 }
 assert.equal(validateReceipt({...f,expectedSourceRevision:'9223372036854775807'}),null);
});
