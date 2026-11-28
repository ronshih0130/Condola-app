import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SettlementEditor } from '../components/v3/settlement-r3mo/editor';
import { validateLines, editableLines, mergeLatest, conflictBanner, type R3moView } from '../lib/r3mo-ui';
import { launchListBrowser } from './b131-render-fixtures';
const id='10000000-0000-4000-8000-000000000001';
const fixture={settlementId:id,revision:'1',currency:'TWD',minorUnit:0,draftVersion:1,sentVersion:0,lines:[{lineId:id,category:'清潔',amountMinor:'500',note:null,evidence:[],evidenceCount:0}],versions:[],totals:{depositMinor:'1000',totalMinor:'500',refundedMinor:'0',toppedUpMinor:'0',remainingRefundMinor:'500',remainingTopupMinor:'0'},publishedPosition:null,refunds:[],topups:[],actualDeposit:{state:'ready',amountMinor:'1000'},canPickHandover:true} satisfies R3moView;
test('MGT-168 AC2/4 exact view mapping, validation and dirty edits preserved',()=>{
 const local=editableLines(fixture);assert.equal(local[0].amount,'500');
 const invalid=validateLines([{...local[0],category:'',amount:'0'}],0);assert.deepEqual(invalid.fields[id],{category:'請填類別。',amount:'金額要大於 0。'});
 assert.equal(validateLines([{...local[0],amount:'1.1'}],0).fields[id].amount,'此幣別的金額不可有小數。');
 assert.equal(validateLines([{...local[0],amount:'1.111'}],2).fields[id].amount,'此幣別的金額最多 2 位小數。');
 assert.equal(validateLines([{...local[0],amount:''}],0).fields[id].amount,'請填金額。');
 assert.equal(validateLines([{...local[0],amount:'2000'}],0).total,'2000');
 assert.equal(mergeLatest(fixture,[{...local[0],dirty:true,amount:'1200'}])[0].amount,'1200');
});
test('MGT-168-AC4 named copy is exact; unavailable attribution never invents a name',()=>{
 assert.equal(conflictBanner({reason:'stale',lastEditorName:'王怡君'}),'王怡君剛才修改了此份結算。請先查看最新內容，你尚未儲存的修改會保留。');
 assert.equal(conflictBanner({reason:'stale',lastEditorName:' '}),'沒有存成功，請再試一次。');
 assert.equal(conflictBanner({reason:'conflict',lastEditorName:'王怡君'}),'沒有存成功，請再試一次。');
});
test('R30-MO-PAGE verified owner appears in both header and shared version card',()=>{
 const runtime=globalThis as typeof globalThis & {React?:typeof React};const previous=runtime.React;runtime.React=React;
 try {
  const html=renderToStaticMarkup(<SettlementEditor leaseId={id} address="信義路 2 樓" tenant="林小美" owner="張先生" initial={{state:'ready',view:fixture}}/>);
  assert.match(html,/<h1>退租結算・林小美<\/h1><p class="r3mo-muted">屋主：張先生<\/p>/);
  assert.match(html,/<aside[^>]*>.*<span>屋主<\/span><b>張先生<\/b>/);
 } finally {runtime.React=previous;}
});
const source=`import React from 'react'; import {createRoot} from 'react-dom/client'; import {SettlementEditor} from './src/components/v3/settlement-r3mo/editor';
const fixture=${JSON.stringify(fixture)};
const scenario=new URL(location.href).searchParams.get('scenario');
const attached={evidenceId:fixture.settlementId,fileName:'proof.pdf',mime:'application/pdf',kind:'settlement_upload'};
if(scenario==='detach')fixture.lines[0].evidence=[attached];
if(scenario==='accountant')fixture.canPickHandover=false;
if(['correction','refund'].includes(scenario)){fixture.draftVersion=null;fixture.sentVersion=1;fixture.versions=[{versionNo:1,sentAt:'2026-11-27T00:00:00Z',depositMinor:'1000',totalMinor:'500',lines:fixture.lines,removed:[]}];}
if(scenario==='usd'){fixture.currency='USD';fixture.minorUnit=2;fixture.draftVersion=null;fixture.sentVersion=1;}

window.calls=[];window.response='success';
window.fetch=async (url,init)=>{if(init?.method==='POST'){if(init.headers['Content-Type']==='application/octet-stream'){window.calls.push({action:'bytes'});return Response.json({status:'uploaded'});}
const command=JSON.parse(init.body);window.calls.push(command);
if(command.action==='prepareUpload'||command.action==='prepareRefundProof')return Response.json({ok:true,status:'prepared',intentId:fixture.settlementId});
if(command.action==='attach'){await new Promise(resolve=>{window.finishAttach=resolve});fixture.revision=String(Number(fixture.revision)+1);return Response.json({ok:true,revision:fixture.revision});}
if(command.action==='evidenceLink'){fixture.lines[0].evidence=command.form.op==='detach_evidence'?[]:[attached];fixture.revision=String(Number(fixture.revision)+1);return Response.json({ok:true,revision:fixture.revision});}
if(command.action==='picker')return Response.json({ok:true,items:[{recordId:fixture.settlementId,versionId:fixture.settlementId,attachmentId:fixture.settlementId,fileName:'點交.jpg',mime:'image/jpeg',size:3}]});
if(command.action==='edit'){fixture.draftVersion=command.form.op==='begin_correction'?2:null;fixture.revision=String(Number(fixture.revision)+1);return Response.json({ok:true,revision:fixture.revision});}
if(command.action==='refund'){if(window.response==='lost'){window.response='success';throw Error('lost reply');}return Response.json({ok:true});}
if(command.action==='saveDraft'){const rows=command.lines.map((l,i)=>({clientId:l.clientId,result:['stale','unnamedStale'].includes(window.response)?{ok:false,reason:'stale',...(window.response==='stale'?{lastEditorName:'王怡君'}:{})}:window.response==='partial'&&i===1?{ok:false,reason:'failed'}:{ok:true,lineId:l.form.lineId??crypto.randomUUID(),settlementId:fixture.settlementId,revision:'2'}}));return Response.json({ok:window.response==='success',revision:'2',rows});}if(command.action==='send')return Response.json(window.response==='sendStale'?{ok:false,reason:'stale',lastEditorName:'王怡君'}:{ok:true});}return Response.json({state:'ready',view:fixture});};
createRoot(document.getElementById('root')).render(<SettlementEditor leaseId={fixture.settlementId} address="信義路 2 樓" tenant="林小美" owner="張先生" initial={{state:'ready',view:fixture}}/>);`;
let shared:Promise<{code:string;browser:Awaited<ReturnType<typeof launchListBrowser>>}>|undefined;
let bundled:Promise<string>|undefined;
const bundle=()=>bundled??=(async()=>{const {build}=await import('esbuild');const result=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:'tsx'},bundle:true,write:false,platform:'browser',jsx:'automatic',banner:{js:'var process = { env: { NODE_ENV: "test" } };'},define:{'process.env.NODE_ENV':'"test"'}});return result.outputFiles[0].text;})();
const mount=()=>shared??=(async()=>({code:await bundle(),browser:await launchListBrowser()}))();
test('MGT-168 mounted bundle compiles with shared stubs and browser banner',async()=>{assert.match(await bundle(),/NODE_ENV/);});

after(async()=>{if(shared)await (await shared).browser.close();});
for(const mode of ['validation','partial','conflict','unnamedConflict','sendConflict','send'] as const)test(`MGT-168 mounted ${mode}`,{timeout:120000},async t=>{
 const {chromium}=await import('playwright');if(!existsSync(chromium.executablePath())&&!existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')){t.skip('No local Chromium or Chrome');return;}
 const {code,browser}=await mount();const page=await browser.newPage();t.after(()=>page.close());
 await page.route('**/*',route=>route.request().url()==='http://127.0.0.1/'?route.fulfill({contentType:'text/html',body:'<html><body><div id="root"></div></body></html>'}):route.abort());await page.goto('http://127.0.0.1/');await page.addScriptTag({content:code});
 const root=page.locator('#root');await root.getByRole('heading',{name:'退租結算・林小美'}).waitFor();await root.getByText('屋主：張先生',{exact:true}).waitFor();await root.locator('aside').getByText('張先生',{exact:true}).waitFor();const click=(name:string)=>root.getByRole('button',{name,exact:true}).click();const inputs=root.locator('input:not([type=file])');
 const calls=()=>page.evaluate(()=> (window as unknown as {calls:unknown[]}).calls);
 if(mode==='validation'){await inputs.nth(0).fill('');await inputs.nth(1).fill('0');await inputs.nth(1).press('Enter');assert.deepEqual(await calls(),[]);await click('先存草稿');await root.getByText('還有欄位要修正。').waitFor();assert.equal(await inputs.nth(1).inputValue(),'0');assert.deepEqual(await calls(),[]);}
 if(mode==='partial'){await page.evaluate(()=>{(window as unknown as {response:string}).response='partial';});await inputs.nth(1).fill('300');await click('＋ 新增扣款');await inputs.nth(2).fill('鑰匙');await inputs.nth(3).fill('500');await click('先存草稿');await root.getByText('此項沒有存成功，請再試一次。').waitFor();assert.equal(await inputs.nth(3).inputValue(),'500');assert.equal((await calls()).length,1);}
 if(mode==='conflict'){await page.evaluate(()=>{(window as unknown as {response:string}).response='stale';});await inputs.nth(1).fill('600');await click('先存草稿');await root.getByRole('button',{name:'查看最新內容'}).waitFor();await root.getByText('王怡君剛才修改了此份結算。請先查看最新內容，你尚未儲存的修改會保留。',{exact:false}).waitFor();await click('送出給租客和屋主');assert.equal(await root.getByRole('dialog').count(),0);assert.equal((await calls()).length,1);assert.equal(await inputs.nth(1).inputValue(),'600');}
 if(mode==='unnamedConflict'){await page.evaluate(()=>{(window as unknown as {response:string}).response='unnamedStale';});await inputs.nth(1).fill('600');await click('先存草稿');const banner=root.locator('.r3mo-banner').filter({hasText:'查看最新內容'});await banner.waitFor();assert.match(await banner.innerText(),/沒有存成功，請再試一次。/);assert.doesNotMatch(await banner.innerText(),/王怡君|\{名字\}/);assert.equal(await inputs.nth(1).inputValue(),'600');}
 if(mode==='sendConflict'){await page.evaluate(()=>{(window as unknown as {response:string}).response='sendStale';});await click('送出給租客和屋主');await root.getByRole('dialog').waitFor();await click('送出');await root.getByText('王怡君剛才修改了此份結算。請先查看最新內容，你尚未儲存的修改會保留。',{exact:false}).waitFor();await click('送出給租客和屋主');assert.equal(await root.getByRole('dialog').count(),0);assert.equal((await calls()).length,1);}
 if(mode==='send'){await inputs.nth(1).fill('1500');await root.getByText('租客應補').waitFor();await click('送出給租客和屋主');await root.getByRole('dialog').waitFor();assert.deepEqual(await calls(),[]);await click('取消');assert.deepEqual(await calls(),[]);await click('送出給租客和屋主');await click('送出');await root.getByText('已送出給租客和屋主').waitFor();assert.equal((await calls()).length,2);}
});

// MGT-168 slice 2: same shared bundle/browser and #root render barrier as slice 1.
for(const scenario of ['evidence','accountant','picker','correction','refund','usd'] as const)test(`MGT-168 slice2 mounted ${scenario}`,{timeout:120000},async t=>{
 const {chromium}=await import('playwright');if(!existsSync(chromium.executablePath())&&!existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')){t.skip('No local Chromium or Chrome');return;}
 const {code,browser}=await mount();const page=await browser.newPage();t.after(()=>page.close());
 await page.route('**/*',route=>route.request().resourceType()==='document'?route.fulfill({contentType:'text/html',body:'<html><body><div id="root"></div></body></html>'}):route.abort());
 await page.goto(`http://127.0.0.1/?scenario=${scenario}`);await page.addScriptTag({content:code});
 const root=page.locator('#root');await root.getByRole('heading',{name:'退租結算・林小美'}).waitFor();
 const click=(name:string)=>root.getByRole('button',{name,exact:true}).click();
 const calls=()=>page.evaluate(()=>(window as unknown as {calls:Array<{action:string;form?:Record<string,unknown>}>}).calls);
 if(scenario==='accountant'){assert.equal(await root.getByRole('button',{name:'從點交照片選取'}).count(),0);assert.equal(await root.getByRole('button',{name:'上傳照片或檔案'}).count(),1);}
 if(scenario==='evidence'){
  const input=root.locator('input[type=file]');await input.setInputFiles({name:'bad.gif',mimeType:'image/gif',buffer:Buffer.from('gif')});await root.getByText('僅能上傳 JPG、PNG、WebP 或 PDF。').waitFor();assert.deepEqual(await calls(),[]);
  await input.setInputFiles({name:'proof.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.4')});
  await page.waitForFunction(()=>(window as unknown as {calls:Array<{action:string}>}).calls.some(c=>c.action==='attach'));
  await root.getByText('上傳中…').waitFor();await click('送出給租客和屋主');await root.getByText('仍有檔案上傳中，上傳完成後才能送出。').waitFor();assert.equal(await root.getByRole('dialog').count(),0);
  assert.deepEqual((await calls()).map(c=>c.action),['prepareUpload','bytes','attach']);
  await page.evaluate(()=>(window as unknown as {finishAttach:()=>void}).finishAttach());await root.getByText('上傳中…').waitFor({state:'hidden'});
  await click('送出給租客和屋主');await root.getByRole('dialog').waitFor();
 }
 if(scenario==='picker'){
  await click('從點交照片選取');const dialog=root.getByRole('dialog',{name:'選取點交照片'});await dialog.waitFor();await dialog.getByRole('button',{name:'點交.jpg'}).click();await dialog.getByRole('button',{name:'加入 1 張'}).click();
  await page.waitForFunction(()=>(window as unknown as {calls:Array<{action:string}>}).calls.some(c=>c.action==='attach'));const attach=(await calls()).find(c=>c.action==='attach');assert.equal((attach?.form?.source as {kind:string}).kind,'handover_attachment');
  await page.evaluate(()=>(window as unknown as {finishAttach:()=>void}).finishAttach());await dialog.waitFor({state:'hidden'});
 }
 if(scenario==='correction'){
  await click('更正');await root.getByText('正在更正版本 1。送出後將成為版本 2，版本 1 會保留在更正紀錄。',{exact:false}).waitFor();await click('取消更正');await root.getByRole('button',{name:'更正',exact:true}).waitFor();assert.deepEqual((await calls()).map(c=>c.form?.op),['begin_correction','cancel_correction']);
 }
 if(scenario==='refund'||scenario==='usd'){
  await click('記錄已退');const dialog=root.getByRole('dialog',{name:'記錄已退'});await dialog.waitFor();const amount=dialog.locator('input[inputmode=decimal]');await amount.fill('999');await amount.press('Enter');assert.deepEqual(await calls(),[]);await dialog.getByRole('button',{name:'記錄已退',exact:true}).click();await dialog.getByText(scenario==='usd'?'退回金額不能超過剩餘的 USD 5。':'退回金額不能超過剩餘的 NT$500。').waitFor();assert.deepEqual(await calls(),[]);
  if(scenario==='refund'){
   await amount.fill('100');await dialog.locator('input[type=file]').setInputFiles({name:'proof.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.4')});await page.waitForFunction(()=>(window as unknown as {calls:Array<{action:string}>}).calls.some(c=>c.action==='bytes'));
   await page.evaluate(()=>{(window as unknown as {response:string}).response='lost';});await dialog.getByRole('button',{name:'記錄已退',exact:true}).click();await root.getByText('已記錄退款').waitFor();const refunds=(await calls()).filter(c=>c.action==='refund');assert.equal(refunds.length,2);assert.deepEqual(refunds[0],refunds[1]);assert.equal(refunds[0].form?.proofIntentId,id);
  }
 }
});

import {evidenceProblem,uploadR3moFile} from '../lib/r3mo-files';
import {refundError} from '../components/v3/settlement-r3mo/refund';
test('MGT-168 AC3 file limits and AC6 lease-currency errors are exact',()=>{
 for(const type of ['image/jpeg','image/png','image/webp','application/pdf'])assert.equal(evidenceProblem({type,size:5*1024*1024}),null);
 assert.equal(evidenceProblem({type:'image/gif',size:1}),'僅能上傳 JPG、PNG、WebP 或 PDF。');
 assert.equal(evidenceProblem({type:'image/png',size:5*1024*1024+1}),'檔案超過 5 MB，請改用較小的檔案。');
 assert.equal(evidenceProblem({type:'image/png',size:1},8),'每個項目最多附 8 個檔案。');
 assert.equal(refundError('8000','TWD',0),'退回金額不能超過剩餘的 NT$8,000。');
 assert.equal(refundError('8050','USD',2),'退回金額不能超過剩餘的 USD 80.50。');
});
test('MGT-168 AC3/6 upload transport uses prepare and binary routes, including refund intent',async()=>{
 const prior=globalThis.fetch;const calls:Array<{url:string;init?:RequestInit}>=[];
 globalThis.fetch=async(url,init)=>{calls.push({url:String(url),init});return Response.json(init?.headers&&'Content-Type' in init.headers&&init.headers['Content-Type']==='application/octet-stream'?{status:'uploaded'}:{ok:true,status:'prepared',intentId:id});};
 try{const file=new File(['%PDF-1.4'],'proof.pdf',{type:'application/pdf'}),signal=new AbortController().signal;
  assert.equal(await uploadR3moFile(file,{leaseId:id,settlementId:id,lineId:id,expectedRevision:'3'},id,signal),id);
  const command=JSON.parse(String(calls[0].init?.body));assert.equal(command.action,'prepareUpload');assert.equal(command.form.expectedRevision,'3');assert.equal(calls[1].init?.body,file);
  assert.equal(await uploadR3moFile(file,{leaseId:id,settlementId:id},id,signal),id);assert.equal(JSON.parse(String(calls[2].init?.body)).action,'prepareRefundProof');assert.match(calls[3].url,/action=refundProof/);
 }finally{globalThis.fetch=prior;}
});
test('MGT-168 AC5 history renders removed old lines struck through with canonical mute tag',()=>{
 const runtime=globalThis as typeof globalThis & {React?:typeof React};const previous=runtime.React;runtime.React=React;
 try{const view:R3moView={...fixture,draftVersion:3,sentVersion:2,versions:[{versionNo:1,sentAt:'2026-11-20T00:00:00Z',depositMinor:'1000',totalMinor:'500',lines:fixture.lines,removed:[]},{versionNo:2,sentAt:'2026-11-21T00:00:00Z',depositMinor:'1000',totalMinor:'0',lines:[],removed:[{copiedFromLineId:id}]}]};
  const html=renderToStaticMarkup(<SettlementEditor leaseId={id} address="信義路 2 樓" tenant="林小美" owner="張先生" initial={{state:'ready',view}}/>);
  assert.match(html,/正在更正版本 2。送出後將成為版本 3，版本 2 會保留在更正紀錄。/);assert.match(html,/<s>清潔<\/s>/);assert.match(html,/v3-wide-mute[^>]*data-manager-status="已刪除"/);assert.match(html,/<s>NT\$500<\/s>/);
 }finally{runtime.React=previous;}
});
import {removedInLaterVersion} from '../lib/r3mo-ui';
test('MGT-168 AC5 history follows line ancestry through multiple corrections',()=>{
 const copy='10000000-0000-4000-8000-000000000002';
 const base={sentAt:'2026-11-20T00:00:00Z',depositMinor:'1000',totalMinor:'500',removed:[]};
 const view:R3moView={...fixture,versions:[{...base,versionNo:1,lines:fixture.lines},{...base,versionNo:2,lines:[{...fixture.lines[0],lineId:copy,copiedFromLineId:id}]},{...base,versionNo:3,lines:[],removed:[{copiedFromLineId:copy}]}]};
 assert.equal(removedInLaterVersion(view,1,id),true);assert.equal(removedInLaterVersion(view,2,copy),true);assert.equal(removedInLaterVersion(view,1,'unrelated'),false);
});

// MGT-168-AC3 mounted remove -> toast -> restore; upload pending semantics stay untouched.
test('MGT-168 slice2b mounted detach and restore', {timeout:120000},async t=>{
 const {code,browser}=await mount();const page=await browser.newPage();t.after(()=>page.close());
 await page.route('**/*',route=>route.request().resourceType()==='document'?route.fulfill({contentType:'text/html',body:'<div id="root"></div>'}):route.abort());
 await page.goto('http://127.0.0.1/?scenario=detach');await page.addScriptTag({content:code});const root=page.locator('#root');
 await root.getByRole('heading',{name:'退租結算・林小美'}).waitFor();
 await root.getByRole('button',{name:'移除此檔案',exact:true}).click();
 await root.getByText('已移除檔案',{exact:false}).waitFor();assert.equal(await root.getByRole('link',{name:'proof.pdf'}).count(),0);
 await root.getByRole('button',{name:'復原',exact:true}).click();await root.getByRole('link',{name:'proof.pdf'}).waitFor();
 assert.equal(await root.getByRole('button',{name:'復原',exact:true}).count(),0);
 const calls=await page.evaluate(()=>(window as unknown as {calls:Array<{action:string;form:{op:string;evidenceId:string;expectedRevision:string;requestId:string}}>}).calls);
 assert.deepEqual(calls.map(c=>[c.action,c.form.op]),[['evidenceLink','detach_evidence'],['evidenceLink','restore_evidence']]);
 assert.equal(calls[0].form.evidenceId,calls[1].form.evidenceId);assert.notEqual(calls[0].form.requestId,calls[1].form.requestId);
 assert.equal(BigInt(calls[1].form.expectedRevision),BigInt(calls[0].form.expectedRevision)+BigInt(1));
});
