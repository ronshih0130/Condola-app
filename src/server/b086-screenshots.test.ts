import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { openScreenshot, uploadScreenshot, receiveScreenshot, screenshotsEnabledForOrg } from './b086-screenshots';
import type { Session } from './types';
const id='10000000-0000-4000-8000-000000000001';
const s:Session={userId:id,sessionId:id,orgId:id,liveOrgId:id,environment:'live',kind:'tenant',role:null,email:'',name:'',locale:'en',calendar:'gregorian',leaseId:id};
const bytes=Buffer.from([137,80,78,71,13,10,26,10,0]);
const hash=createHash('sha256').update(bytes).digest('hex');
const meta={status:'ready',path:`org/${id}/payment-reports/${id}/sealed`,mime:'image/png',size:bytes.length,sha256:hash};
function stub(answers:unknown[]) {
 return { transaction:(async(_user:unknown,fn:(c:unknown)=>Promise<unknown>)=>fn({query:async(sql:string)=>({rows:[{result:sql.includes('set_config')?null:answers.shift()}]})})) as never };
}
test('TEN-53-AC2 upload checks authorization before body, seals matching hash and rechecks',async()=>{
 let receives=0,seals=0;
 const receive=async()=>{receives++;return bytes;};
 await assert.rejects(uploadScreenshot(s,id,receive,{...stub([{status:'disabled'}]),seal:async()=>{seals++;}}));
 assert.equal(receives,0);assert.equal(seals,0);
 assert.equal((await uploadScreenshot(s,id,receive,{...stub([{...meta,sha256:null},meta]),seal:async(p,b,m,h)=>{seals++;assert.equal(p,meta.path);assert.deepEqual(b,bytes);assert.equal(m,meta.mime);assert.equal(h,hash);}})).status,'verified');
 await assert.rejects(uploadScreenshot(s,id,receive,{...stub([{...meta,sha256:'a'.repeat(64)}]),seal:async()=>{assert.fail('different hash sealed');}}));
 await assert.rejects(uploadScreenshot(s,id,receive,{...stub([meta,{status:'disabled'}]),seal:async()=>undefined}));
});
test('MGT-156-AC4/5 bytes are returned only after hash and fresh authorization match',async()=>{
 const form={paymentId:id,view:'own' as const};
 assert.deepEqual((await openScreenshot(s,form,{...stub([meta,meta]),read:async()=>bytes}))?.bytes,bytes);
 assert.equal(await openScreenshot(s,form,{...stub([null]),read:async()=>{assert.fail('unauthorized storage read');}}),null);
 await assert.rejects(openScreenshot(s,form,{...stub([meta,null]),read:async()=>bytes}));
 await assert.rejects(openScreenshot(s,form,{...stub([meta,{...meta,sha256:'b'.repeat(64)}]),read:async()=>bytes}));
 await assert.rejects(openScreenshot(s,form,{...stub([meta]),read:async()=>Buffer.from('corrupt')}));
 await assert.rejects(openScreenshot(s,form,{...stub([{...meta,path:meta.path.replace(id,'20000000-0000-4000-8000-000000000001')}]),read:async()=>{assert.fail('foreign path read');}}));
});
test('TEN-53-AC6 bounded body rejects lied lengths and flag lookup errors fail closed',async()=>{
 const request=(body:Uint8Array,n:number)=>new Request('https://example.test',{method:'PUT',body:Buffer.from(body),headers:{'content-length':String(n)}});
 assert.deepEqual(await receiveScreenshot(request(bytes,bytes.length)),new Uint8Array(bytes));
 await assert.rejects(receiveScreenshot(request(bytes,bytes.length-1)));
 await assert.rejects(receiveScreenshot(request(bytes,bytes.length+1)));
 await assert.rejects(receiveScreenshot(request(bytes,5242881)));
 assert.equal(await screenshotsEnabledForOrg(id,async()=>{throw new Error('unavailable');}),false);
 assert.equal(await screenshotsEnabledForOrg(id,async()=>false),false);
 assert.equal(await screenshotsEnabledForOrg(id,async()=>true),true);
});
