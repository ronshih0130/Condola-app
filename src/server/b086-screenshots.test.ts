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
 assert.equal((await uploadScreenshot(s,id,receive,{...stub([{...meta,sha256:null},meta,meta]),seal:async(p,b,m,h)=>{seals++;assert.equal(p,meta.path);assert.deepEqual(b,bytes);assert.equal(m,meta.mime);assert.equal(h,hash);}})).status,'verified');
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

test('TEN-53-AC2/6 slow body expires with no transaction held',async()=>{
 let active=0,transactions=0,cancelled=false;
 const transaction=(async(_u:unknown,fn:(c:unknown)=>Promise<unknown>)=>{
  active++;transactions++;try{return await fn({query:async(sql:string)=>({rows:[{result:sql.includes('set_config')?null:{...meta,sha256:null}}]})});}finally{active--;}
 }) as never;
 const body=new ReadableStream<Uint8Array>({pull(){assert.equal(active,0,'body read holds transaction');return new Promise(()=>{});},cancel(){cancelled=true;}});
 const request=new Request('https://example.test',{method:'PUT',body,duplex:'half',headers:{'content-length':String(bytes.length)}} as RequestInit);
 await assert.rejects(uploadScreenshot(s,id,()=>receiveScreenshot(request,20),{transaction,seal:async()=>assert.fail('slow body sealed')}));
 assert.equal(active,0);assert.equal(transactions,1);assert.equal(cancelled,true);
});

test('TEN-53/MGT-156 SQL edge contracts: staff pause, shared session lock, local calendar and error precedence',async()=>{
 const {readFileSync}=await import('node:fs');
 const sql=readFileSync('supabase/migrations/20261126130000_b086_payment_report_screenshots.sql','utf8');
 const admit=sql.split('CREATE FUNCTION app.b086_admit')[1].split('END $$;')[0];
 assert.match(admit,/FOR SHARE/);
 assert.doesNotMatch(admit,/b056_member_paused/);
 assert.match(sql,/p_view IN \('confirm','history'\) THEN\s+IF app.b056_member_paused/);
 assert.doesNotMatch(sql,/current_date/);
 assert.match(sql,/errors.noInvoice/);assert.match(sql,/errors.amountTooHigh/);
 assert.match(sql,/p_env_v2 IS TRUE OR o.feature_flags->'brand_v2'/);
});

test('TEN-53 reset snapshots screenshot rows before removing links/assets/intents',async()=>{
 const {captureHandoverBeforeDemoReset}=await import('./handover-demo-reset');
 const statements:string[]=[];
 const client={query:async(sql:string)=>{statements.push(sql);return {rows:[{present:sql.includes('b086_upload_intents')} ]};}} as never;
 const saved=process.env.DEMO_MODE;process.env.DEMO_MODE='true';
 try{await captureHandoverBeforeDemoReset(client);}finally{if(saved===undefined)delete process.env.DEMO_MODE;else process.env.DEMO_MODE=saved;}
 const tombstone=statements.findIndex(q=>q.includes("SELECT storage_path,'demo_reset' FROM app.b086_upload_intents"));
 assert.ok(tombstone>0);
 let previous=tombstone;
 for(const name of ['b086_report_screenshot_links','b086_report_screenshots','b086_upload_intents']) {
  const disable=statements.indexOf(`ALTER TABLE app.${name} DISABLE TRIGGER USER`),remove=statements.indexOf(`DELETE FROM app.${name}`),enable=statements.indexOf(`ALTER TABLE app.${name} ENABLE TRIGGER USER`);
  assert.ok(previous<disable && disable<remove && remove<enable);previous=enable;
 }
});

test('TEN-53 GC records unsafe attempts and dispatches safe screenshots to their bucket',async()=>{
 const {reconcileHandoverTombstones}=await import('./handover-demo-reset');
 const rows=[{id:'unsafe',storage_path:meta.path},{id:'safe',storage_path:meta.path.replace('/sealed','2/sealed')},{id:'handover',storage_path:`org/${id}/handover/key`}];
 const attempts:unknown[][]=[],screenshots:string[]=[],handovers:string[]=[];
 const client={query:async(sql:string,args:unknown[])=>{
  if(sql.startsWith('SELECT t.id'))return {rows,rowCount:rows.length};
  if(sql.includes('b086_gc_safe'))return {rows:[{safe:args[0]!==meta.path}]};
  if(sql.includes('INSERT INTO'))attempts.push(args);
  return {rows:[]};
 }} as never;
 assert.equal(await reconcileHandoverTombstones(client,3,{screenshot:async p=>{screenshots.push(p);},handover:async p=>{handovers.push(p);}}),3);
 assert.deepEqual(screenshots,[rows[1].storage_path]);assert.deepEqual(handovers,[rows[2].storage_path]);
 assert.deepEqual(attempts,[['unsafe','skipped_unsafe'],['safe','delete_accepted'],['handover','delete_accepted']]);
 attempts.length=0;
 await reconcileHandoverTombstones(client,3,{screenshot:async()=>{throw new Error('storage unavailable');},handover:async()=>undefined});
 assert.deepEqual(attempts[1],['safe','storage_unavailable']);
});
