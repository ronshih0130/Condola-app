import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SettlementEditor,dispatchFailedAttempt } from '../components/v3/settlement-r3mo/editor';
import { RefundSheet } from '../components/v3/settlement-r3mo/refund';
import { validateLines, editableLines, mergeLatest, conflictBanner, type R3moView } from '../lib/r3mo-ui';
import { launchListBrowser } from './b131-render-fixtures';
import { R3MO_COPY } from '../i18n/lanes/brand-v3-r3mo';
const id='10000000-0000-4000-8000-000000000001';
const fixture={settlementId:id,revision:'1',currency:'TWD',minorUnit:0,receiptSourceRevision:'1',draftVersion:1,sentVersion:0,lines:[{lineId:id,category:'清潔',amountMinor:'500',note:null,evidence:[],evidenceCount:0}],versions:[],totals:{depositMinor:'1000',totalMinor:'500',refundedMinor:'0',toppedUpMinor:'0',remainingRefundMinor:'500',remainingTopupMinor:'0'},publishedPosition:null,refunds:[],topups:[],actualDeposit:{state:'ready',amountMinor:'1000',keeper:null},canPickHandover:true,canEditTerms:true} satisfies R3moView;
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
test('1124b #320 Split by duty: static role views retain reads and published refunds',()=>{
 const runtime=globalThis as typeof globalThis & {React?:typeof React};const previous=runtime.React;runtime.React=React;
 try{
  const render=(view:R3moView)=>renderToStaticMarkup(<SettlementEditor leaseId={id} address="信義路 2 樓" tenant="林小美" owner="張先生" initial={{state:'ready',view}}/>);
  const draft:R3moView={...fixture,lines:[{...fixture.lines[0],evidence:[{evidenceId:id,fileName:'proof.pdf',mime:'application/pdf',kind:'settlement_upload'}],evidenceCount:1}]};
  const accountant={...draft,canEditTerms:false,canPickHandover:false};
  const sent={...accountant,draftVersion:null,sentVersion:1};
  const correcting={...sent,draftVersion:2};
  for(const view of [accountant,sent,correcting]){
   const html=render(view);
   assert.match(html,/<span>清潔<\/span><b>NT\$500<\/b>/);
   assert.match(html,new RegExp('versionNo='+ (view.draftVersion??view.sentVersion)+'&amp;'));
   assert.match(html,/>proof\.pdf<\/a>/);
   assert.doesNotMatch(html,/上傳照片或檔案|從點交照片選取|移除此檔案|先存草稿|送出給租客和屋主|新增扣款|>更正<|>取消更正<|inputmode="decimal"/);
   assert.equal(html.includes('>記錄已退</button>'),view.draftVersion===null);
  }
  const manager=render(draft);
  assert.match(manager,/上傳照片或檔案/);assert.match(manager,/先存草稿/);assert.match(manager,/送出給租客和屋主/);
  assert.match(render({...sent,canEditTerms:true}),/>更正<\/button>/);
  assert.match(render({...correcting,canEditTerms:true}),/>取消更正<\/button>/);
 }finally{runtime.React=previous;}
});
test('MGT-168-AC13: while a deduction is written, the form says who reads its text and files; where it is only read, nothing is added',()=>{
 const runtime=globalThis as typeof globalThis & {React?:typeof React};const previous=runtime.React;runtime.React=React;
 try{
  const render=(view:R3moView)=>renderToStaticMarkup(<SettlementEditor leaseId={id} address="信義路 2 樓" tenant="林小美" owner="張先生" initial={{state:'ready',view}}/>);
  const evidence=[{evidenceId:id,fileName:'proof.pdf',mime:'application/pdf',kind:'settlement_upload'}];
  // Only an electricity deduction has its own text.
  const draft:R3moView={...fixture,lines:[{...fixture.lines[0],sourceElectricityRegistrationId:id,evidence,evidenceCount:1}]};
  const form=render(draft);
  assert.match(form,/<label>說明（租客和屋主看得到）<input/);assert.match(form,/<span>佐證（租客和屋主看得到）<\/span>/);
  for(const view of [{...draft,draftVersion:null,sentVersion:1},{...draft,canEditTerms:false,canPickHandover:false}]){
   const read=render(view);assert.match(read,/<span>佐證<\/span>/);assert.doesNotMatch(read,/租客和屋主看得到/);
  }
 }finally{runtime.React=previous;}
});
test('1124b #320 Split by duty: no settlement renders existing no-permission message for accountant',()=>{
 const runtime=globalThis as typeof globalThis & {React?:typeof React};const previous=runtime.React;runtime.React=React;
 try{
  const html=renderToStaticMarkup(<SettlementEditor leaseId={id} address="信義路 2 樓" tenant="林小美" owner="張先生" initial={{state:'none',canEditTerms:false}}/>);
  // Spec-Change: 1124b #320 「Split by duty」 UI follow-up
  assert.ok(html.includes(R3MO_COPY.noPermission));
  assert.ok(!html.includes(R3MO_COPY.readFailed));
  assert.doesNotMatch(html,/aria-busy="true"/);
 }finally{runtime.React=previous;}
});
const source=`import React from 'react'; import {createRoot} from 'react-dom/client'; import {SettlementEditor} from './src/components/v3/settlement-r3mo/editor';
const fixture=${JSON.stringify(fixture)};
const scenario=new URL(location.href).searchParams.get('scenario');
const attached={evidenceId:fixture.settlementId,fileName:'proof.pdf',mime:'application/pdf',kind:'settlement_upload'};
if(['detach','r1-link','accountant','manager','accountant-refund','accountant-correction'].includes(scenario))fixture.lines[0].evidence=[attached];
if(scenario?.startsWith('accountant')){fixture.canPickHandover=false;fixture.canEditTerms=false;}
if(['correction','refund','r1-correction','r1-refund','accountant-refund','accountant-correction'].includes(scenario)){fixture.draftVersion=null;fixture.sentVersion=1;fixture.versions=[{versionNo:1,sentAt:'2026-11-27T00:00:00Z',depositMinor:'1000',totalMinor:'500',lines:fixture.lines,removed:[]}];}
if(scenario==='accountant-correction')fixture.draftVersion=2;
if(scenario?.startsWith('mgt170'))fixture.postLeaseElectricity=[{registrationId:'10000000-0000-4000-8000-000000000123',periodStart:'2026-12-01',periodEnd:'2026-12-20',amountMinor:'861',currency:'TWD',kwh:'210',rateMinor:'4.1',shared:false,state:'unbilled'}];
if(scenario==='mgt170-two')fixture.lines.push({...fixture.lines[0],lineId:'10000000-0000-4000-8000-000000000124',category:'鑰匙'});
// MGT-170-AC8: the next lease starts inside the period. Saving a line that carries the registration links it, as the server does.
if(scenario==='mgt170-changed'){Object.assign(fixture.lines[0],{category:'電費',amountMinor:'861',sourceElectricityRegistrationId:fixture.postLeaseElectricity[0].registrationId});Object.assign(fixture.postLeaseElectricity[0],{byHand:true,ownShare:true,daysChanged:true,otherSettled:true});}
const hand=['mgt170-changed','mgt170-hand','mgt170-replaced-hand'].includes(scenario);if(hand)fixture.postLeaseElectricity[0].byHand=true;
if(scenario?.startsWith('mgt170-replaced')){Object.assign(fixture.lines[0],{category:'電費',amountMinor:'600',sourceElectricityRegistrationId:'10000000-0000-4000-8000-000000000299'});fixture.postLeaseElectricity[0].replaced={lineId:fixture.lines[0].lineId,byHand:true,periodStart:'2026-12-01',periodEnd:'2026-12-20'};}
if(scenario==='mgt170-correction'){
 fixture.draftVersion=null;fixture.sentVersion=1;fixture.postLeaseElectricity[0].state='deducted';
 fixture.lines=[{...fixture.lines[0],category:'電費',amountMinor:'861',note:'12/1–12/20，210 度',sourceElectricityRegistrationId:fixture.postLeaseElectricity[0].registrationId}];
 fixture.totals.totalMinor='861';
}

// MGT-157-AC9: the server adds the line itself, and MGT-168-AC10: it refuses the first sending because the bill changed.
if(scenario==='bills')fixture.unpaidBills=[{invoiceId:'10000000-0000-4000-8000-000000000201',month:'2026-10',charge:'rent',amountMinor:'300',owed:true,state:'open'},{invoiceId:'10000000-0000-4000-8000-000000000202',month:'2026-11',charge:'utility',amountMinor:'80',owed:true,state:'open'}];
if(scenario?.startsWith('unrecorded')){fixture.agreedDepositMinor='24000';fixture.actualDeposit.amountMinor='0';fixture.totals={...fixture.totals,depositMinor:'0',totalMinor:'0',remainingRefundMinor:'0'};fixture.lines=[];if(scenario==='unrecorded-reader')fixture.canEditTerms=false;if(scenario==='unrecorded-late')fixture.agreedDepositMinor='0';}
if(scenario==='paid-extra'){fixture.draftVersion=null;fixture.sentVersion=2;fixture.actualDeposit.amountMinor='24000';fixture.lines[0].amountMinor='20000';fixture.totals={depositMinor:'24000',totalMinor:'20000',toppedUpMinor:'3000',refundedMinor:'4000',remainingRefundMinor:'3000',remainingTopupMinor:'0'};}
if(scenario==='usd'){fixture.currency='USD';fixture.minorUnit=2;fixture.draftVersion=null;fixture.sentVersion=1;}

let missing=scenario==='accountant-none'||scenario==='manager-none'||scenario==='manager-none-revoked'||!!scenario?.startsWith('start');
if(missing){fixture.lines=[];fixture.totals={...fixture.totals,totalMinor:'0',remainingRefundMinor:'1000'};}
// MGT-193-AC4: without a draft the server answers with an unsaved view (editors) and, when nobody is leaving, the start sign.
const absent=()=>({...(fixture.canEditTerms?{state:'ready',view:{...fixture,settlementId:'',revision:'1',unsaved:true}}:{state:'none',canEditTerms:false}),...(scenario?.startsWith('start')?{start:{canStart:fixture.canEditTerms}}:{})});
if(scenario==='start-reader')fixture.canEditTerms=false;
const initial=missing?absent():{state:'ready',view:fixture};
window.reads=0;window.calls=[];window.response='success';window.serverView=fixture;window.refusals={};window.prepared=0;
window.fetch=async (url,init)=>{if(init?.method==='POST'){if(init.headers['Content-Type']==='application/octet-stream'){window.calls.push({action:'bytes'});return Response.json({status:'uploaded'});}
const command=JSON.parse(init.body);window.calls.push(command);
if(command.action==='open'){if(!fixture.canEditTerms||scenario==='manager-none-revoked')return Response.json({ok:false,reason:'forbidden'},{status:403});missing=false;
 const answer=window.refusals.open?.shift();if(answer==='lost')throw Error('lost reply');if(answer==='exists')return Response.json({ok:false,reason:'exists',settlementId:fixture.settlementId});
 return Response.json({ok:true,settlementId:fixture.settlementId,revision:'1',draftVersion:1,replayed:false});}
const refusal=window.refusals[command.action]?.shift();if(refusal==='lost')throw Error('lost reply');if(refusal)return Response.json({ok:false,reason:refusal});
if(command.action==='prepareUpload'||command.action==='prepareRefundProof')return Response.json({ok:true,status:'prepared',intentId:scenario==='r1-refund'?'10000000-0000-4000-8000-'+String(++window.prepared).padStart(12,'0'):fixture.settlementId});
if(command.action==='attach'){await new Promise(resolve=>{window.finishAttach=resolve});fixture.revision=String(Number(fixture.revision)+1);return Response.json({ok:true,revision:fixture.revision});}
if(command.action==='evidenceLink'){fixture.lines[0].evidence=command.form.op==='detach_evidence'?[]:[attached];fixture.revision=String(Number(fixture.revision)+1);return Response.json({ok:true,revision:fixture.revision});}
if(command.action==='picker')return Response.json({ok:true,items:[{recordId:fixture.settlementId,versionId:fixture.settlementId,attachmentId:fixture.settlementId,fileName:'點交.jpg',mime:'image/jpeg',size:3}]});
if(command.action==='edit'&&command.form.op==='remove_line'){
 const line=fixture.lines.find(l=>l.lineId===command.form.lineId);
 fixture.lines=fixture.lines.filter(l=>l.lineId!==command.form.lineId);
 const taken=line?.sourceElectricityRegistrationId&&fixture.postLeaseElectricity.find(p=>p.registrationId===line.sourceElectricityRegistrationId);if(taken)taken.state='unbilled';
 fixture.totals.totalMinor=String(fixture.lines.reduce((total,l)=>total+BigInt(l.amountMinor),0n));
 fixture.revision=String(Number(fixture.revision)+1);return Response.json({ok:true,revision:fixture.revision});
}
if(command.action==='edit'){if(fixture.postLeaseElectricity)for(const p of fixture.postLeaseElectricity)if(p.state==='sent_locked')p.state='unbilled';else if(p.state==='deducted')p.state='added';fixture.draftVersion=command.form.op==='begin_correction'?2:null;fixture.revision=String(Number(fixture.revision)+1);return Response.json({ok:true,revision:fixture.revision});}
if(command.action==='refund'){if(window.response==='lost'){window.response='success';throw Error('lost reply');}return Response.json({ok:true});}
if(command.action==='addBill'){
  const bill=fixture.unpaidBills.find(b=>b.invoiceId===command.form.invoiceId);bill.state='added';
  fixture.lines.push({lineId:crypto.randomUUID(),category:'尚未繳清的租金',note:Number(bill.month.slice(5))+' 月',amountMinor:bill.amountMinor,evidence:[],evidenceCount:0,sourceInvoiceId:bill.invoiceId});
  fixture.revision=String(Number(fixture.revision)+1);return Response.json({ok:true,revision:fixture.revision});
}
if(scenario==='bills'&&command.action==='send'&&!fixture.unpaidBills[0].problem){
  fixture.unpaidBills[0].problem='changed';return Response.json({ok:false,reason:'bills',lines:[{lineId:fixture.lines.at(-1).lineId,problem:'changed'}],revision:fixture.revision});
}
if(command.action==='addElectricity'){
  fixture.postLeaseElectricity[0].state='added';fixture.lines.push({lineId:crypto.randomUUID(),category:'電費',note:'12/1–12/20，210 度',amountMinor:'861',evidence:[],evidenceCount:0,sourceElectricityRegistrationId:command.form.registrationId});
  fixture.revision='3';return Response.json({ok:true,revision:'3'});
}
if(hand&&command.action==='saveDraft'&&window.response==='success')for(const row of command.lines)if(row.form.registrationId){
 row.form.lineId=crypto.randomUUID();fixture.postLeaseElectricity[0].state='added';
 fixture.lines.push({lineId:row.form.lineId,category:row.form.category,amountMinor:row.form.amountMinor,note:row.form.note,evidence:[],evidenceCount:0,sourceElectricityRegistrationId:row.form.registrationId});
}
if(command.action==='saveDraft'){if(scenario?.startsWith('mgt170')&&window.response==='success'){for(const row of command.lines){const line=fixture.lines.find(l=>l.lineId===row.form.lineId);if(line)line.amountMinor=row.form.amountMinor;}fixture.revision=String(Number(fixture.revision)+1);}const rows=command.lines.map((l,i)=>({clientId:l.clientId,result:['stale','unnamedStale'].includes(window.response)?{ok:false,reason:'stale',...(window.response==='stale'?{lastEditorName:'王怡君'}:{})}:window.response==='partial'&&i===1?{ok:false,reason:'failed'}:{ok:true,lineId:l.form.lineId??crypto.randomUUID(),settlementId:fixture.settlementId,revision:'2'}}));return Response.json({ok:window.response==='success',revision:'2',rows});}if(command.action==='send'){
 if(window.response==='sendStale')return Response.json({ok:false,reason:'stale',lastEditorName:'王怡君'});
 const saved=window.calls.filter(c=>c.action==='saveDraft').at(-1);
 if(saved)for(const row of saved.lines){
  const index=fixture.lines.findIndex(l=>l.lineId===row.form.lineId);
  const prior=fixture.lines[index];
  const line={...prior,lineId:row.form.lineId??crypto.randomUUID(),category:row.form.category,amountMinor:row.form.amountMinor,note:row.form.note,evidence:prior?.evidence??[],evidenceCount:prior?.evidenceCount??0};
  if(index<0)fixture.lines.push(line);else fixture.lines[index]=line;
 }
 fixture.totals.totalMinor=command.form.expectedTotalDeductionMinor;
 fixture.revision=String(Number(command.form.expectedRevision)+1);fixture.sentVersion=fixture.draftVersion;fixture.draftVersion=null;
 window.sendCommitted=true;return Response.json({ok:true});}}if(window.holdSentRead&&window.sendCommitted){await new Promise(resolve=>{window.releaseSentRead=resolve});window.holdSentRead=false;}if(window.refusals.read?.shift())throw Error('lost read');window.reads++;return Response.json(missing?absent():{state:'ready',view:fixture});};
createRoot(document.getElementById('root')).render(<SettlementEditor leaseId={fixture.settlementId} address="信義路 2 樓" tenant="林小美" owner="張先生" initial={initial}/>);`;
let shared:Promise<{code:string;browser:Awaited<ReturnType<typeof launchListBrowser>>}>|undefined;
let bundled:Promise<string>|undefined;
const bundle=()=>bundled??=(async()=>{const {build}=await import('esbuild');const result=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:'tsx'},bundle:true,write:false,platform:'browser',plugins:[appReact],jsx:'automatic',banner:{js:'var process = { env: { NODE_ENV: "test" } };'},define:{'process.env.NODE_ENV':'"test"'}});return result.outputFiles[0].text;})();
const mount=()=>shared??=(async()=>({code:await bundle(),browser:await launchListBrowser()}))();
test('MGT-168 mounted bundle compiles with shared stubs and browser banner',async()=>{assert.match(await bundle(),/NODE_ENV/);});

after(async()=>{if(shared)await (await shared).browser.close();});
for(const scenario of ['accountant-none','manager-none','manager-none-revoked'] as const)test(`1124b #320 Split by duty: mounted ${scenario}`,{timeout:120000},async t=>{
 const {chromium}=await import('playwright');if(!existsSync(chromium.executablePath())&&!existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')){t.skip('No local Chromium or Chrome');return;}
 const {code,browser}=await mount();const page=await browser.newPage();t.after(()=>page.close());
 await page.route('**/*',route=>route.request().resourceType()==='document'?route.fulfill({contentType:'text/html',body:'<html><body><div id="root"></div></body></html>'}):route.abort());
 await page.goto(`http://127.0.0.1/?scenario=${scenario}`);await page.addScriptTag({content:code});
 const root=page.locator('#root');
 const calls=()=>page.evaluate(()=>(window as unknown as {calls:Array<{action:string}>}).calls.map(c=>c.action));
 // Spec-Change: 1124b #320 「Split by duty」 UI follow-up
 // Spec-Change: MGT-193-AC4 — opening saves nothing (it used to send `open`); 「先存草稿」 creates the draft.
 if(scenario==='manager-none'||scenario==='manager-none-revoked'){
  await root.getByRole('button',{name:R3MO_COPY.sendAction,exact:true}).waitFor();
  assert.deepEqual(await calls(),[]);
  assert.equal(await root.getByText(R3MO_COPY.noPermission,{exact:true}).count(),0);
  await root.getByRole('button',{name:R3MO_COPY.draft,exact:true}).click();
  await root.getByText(scenario==='manager-none'?R3MO_COPY.draftSaved:R3MO_COPY.saveFailed,{exact:false}).waitFor();
  assert.deepEqual(await calls(),['open']);
 }else{
  await root.getByRole('alert').filter({hasText:R3MO_COPY.noPermission}).waitFor();
  assert.deepEqual(await calls(),[]);
  assert.equal(await root.getByText(R3MO_COPY.readFailed,{exact:true}).count(),0);
 }
});
// MGT-193-AC4: the start page and the first save.
const mounted=async(t:import('node:test').TestContext,scenario:string)=>{
 const {chromium}=await import('playwright');if(!existsSync(chromium.executablePath())&&!existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')){t.skip('No local Chromium or Chrome');return null;}
 const {code,browser}=await mount();const page=await browser.newPage();t.after(()=>page.close());
 await page.route('**/*',route=>route.request().resourceType()==='document'?route.fulfill({contentType:'text/html',body:'<html><body><div id="root"></div></body></html>'}):route.abort());
 await page.goto(`http://127.0.0.1/?scenario=${scenario}`);await page.addScriptTag({content:code});
 type Call={action:string;form?:Record<string,unknown>;lines?:Array<{form:Record<string,unknown>}>};
 const root=page.locator('#root');
 return {page,root,click:(name:string)=>root.getByRole('button',{name,exact:true}).click(),calls:()=>page.evaluate(()=>(window as unknown as {calls:Call[]}).calls),
  answers:(open:string[])=>page.evaluate(o=>{(window as unknown as {refusals:Record<string,string[]>}).refusals.open=o;},open)};
};
const typeLine=async(m:NonNullable<Awaited<ReturnType<typeof mounted>>>)=>{await m.click(R3MO_COPY.add);const inputs=m.root.locator('.r3mo-fields input');await inputs.nth(0).fill('清潔');await inputs.nth(1).fill('300');return inputs;};
test('MGT-193-AC4 mounted: nobody leaving shows one sentence and one button; neither opening nor pressing saves',{timeout:120000},async t=>{
 const m=await mounted(t,'start');if(!m)return;
 await m.root.getByText('尚未有退租通知。',{exact:true}).waitFor();
 assert.deepEqual(await m.root.getByRole('button').allInnerTexts(),['開始退租結算']);
 assert.doesNotMatch(await m.root.innerText(),/NT\$|扣款|實收押金|送出給租客和屋主|三方看到的版本/);
 await m.click('開始退租結算');await m.root.getByRole('button',{name:'先存草稿',exact:true}).waitFor();
 await m.root.getByText('NT$1,000').first().waitFor();assert.deepEqual(await m.calls(),[]);
 const inputs=await typeLine(m);await inputs.nth(1).fill('');await m.click('先存草稿');await m.root.getByText('還有欄位要修正。').waitFor();
 assert.deepEqual(await m.calls(),[],'an invalid first line creates no draft');
 await inputs.nth(1).fill('300');await m.click('先存草稿');await m.root.getByText('草稿已儲存').waitFor();
 const calls=await m.calls();assert.deepEqual(calls.map(c=>c.action),['open','saveDraft']);
 assert.deepEqual([calls[1].lines![0].form.settlementId,calls[1].lines![0].form.expectedRevision],[id,'1']);
});
test('MGT-193-AC4 mounted: a viewer who cannot edit sees the sentence without a button',{timeout:120000},async t=>{
 const m=await mounted(t,'start-reader');if(!m)return;
 await m.root.getByText('尚未有退租通知。',{exact:true}).waitFor();assert.equal(await m.root.getByRole('button').count(),0);
 assert.equal(await m.root.getByText(R3MO_COPY.noPermission,{exact:true}).count(),0);assert.deepEqual(await m.calls(),[]);
});
test('MGT-193-AC4 mounted: a lost first reply is retried with the same request; the send dialog alone creates nothing',{timeout:120000},async t=>{
 const m=await mounted(t,'start');if(!m)return;await m.click('開始退租結算');
 await m.click('送出給租客和屋主');await m.root.getByRole('dialog').waitFor();await m.click('取消');assert.deepEqual(await m.calls(),[]);
 await typeLine(m);await m.answers(['lost']);await m.click('先存草稿');await m.root.getByText(R3MO_COPY.saveFailed,{exact:false}).waitFor();
 await m.click('再試一次');await m.root.getByText('草稿已儲存').waitFor();
 const calls=await m.calls();assert.deepEqual(calls.map(c=>c.action),['open','open','saveDraft']);assert.equal(calls[0].form!.requestId,calls[1].form!.requestId);
});
test('MGT-193-AC4 mounted: two people start at once; an empty draft is shared, a filled one asks to look first and keeps what was typed',{timeout:120000},async t=>{
 const empty=await mounted(t,'start');if(!empty)return;await empty.click('開始退租結算');await typeLine(empty);await empty.answers(['exists']);
 await empty.click('先存草稿');await empty.root.getByText('草稿已儲存').waitFor();
 assert.equal((await empty.calls()).at(-1)!.lines![0].form.settlementId,id);
 const filled=await mounted(t,'start');assert.ok(filled);await filled.click('開始退租結算');const inputs=await typeLine(filled);await filled.answers(['exists']);
 await filled.page.evaluate(()=>{const view=(window as unknown as {serverView:R3moView}).serverView;view.revision='2';view.lines.push({lineId:'10000000-0000-4000-8000-000000000009',category:'鑰匙',amountMinor:'100',note:null,evidence:[],evidenceCount:0});});
 await filled.click('先存草稿');await filled.root.getByRole('button',{name:'查看最新內容',exact:true}).waitFor();
 assert.deepEqual((await filled.calls()).map(c=>c.action),['open'],'nothing is written over the other draft');
 await filled.click('查看最新內容');await filled.root.getByRole('button',{name:'查看最新內容',exact:true}).waitFor({state:'hidden'});
 assert.deepEqual(await inputs.evaluateAll(els=>els.map(e=>(e as HTMLInputElement).value)),['鑰匙','100','清潔','300']);
 await filled.click('先存草稿');await filled.root.getByText('草稿已儲存').waitFor();
 const last=(await filled.calls()).at(-1)!;assert.equal(last.action,'saveDraft');assert.deepEqual([last.lines!.length,last.lines![0].form.expectedRevision],[1,'2']);
});
/** What the server holds after someone else acted: new objects, so the view already on screen keeps its own figures. */
const serverNow=(m:NonNullable<Awaited<ReturnType<typeof mounted>>>,change:{deposit?:string;line?:boolean;draftVersion?:number|null;sentVersion?:number})=>m.page.evaluate(({deposit,line,...rest})=>{
 const view=(window as unknown as {serverView:R3moView}).serverView;
 if(deposit)Object.assign(view,{totals:{...view.totals,depositMinor:deposit},actualDeposit:{state:'ready',amountMinor:deposit},receiptSourceRevision:'2'});
 if(line)view.lines=[{lineId:'10000000-0000-4000-8000-000000000009',category:'鑰匙',amountMinor:'100',note:null,evidence:[],evidenceCount:0}] as unknown as R3moView['lines'];
 Object.assign(view,rest);
},change);
const lineValues=(m:NonNullable<Awaited<ReturnType<typeof mounted>>>)=>m.root.locator('.r3mo-line input:not([type=file])').evaluateAll(els=>els.map(e=>[(e as HTMLInputElement).value,(e as HTMLInputElement).readOnly]));
test('MGT-193-AC4 mounted: a deposit recorded after opening shows with the first save; what was typed stays',{timeout:120000},async t=>{
 const m=await mounted(t,'start');if(!m)return;await m.click('開始退租結算');await typeLine(m);
 const money=()=>m.root.locator('.r3mo-kv').filter({hasText:/^(實收押金|應退)/}).allInnerTexts();
 assert.match((await money()).join(' '),/NT\$1,000[\s\S]*NT\$700/);
 await serverNow(m,{deposit:'1500'});await m.click('先存草稿');await m.root.getByText('草稿已儲存').waitFor();
 assert.match((await money()).join(' '),/NT\$1,500[\s\S]*NT\$1,200/);assert.deepEqual(await lineValues(m),[['清潔',false],['300',false]]);
 assert.deepEqual((await m.calls()).map(c=>c.action),['open','saveDraft']);
});
test('MGT-193-AC4 mounted: sending as the first save carries the deposit that was confirmed, never one not yet shown',{timeout:120000},async t=>{
 const m=await mounted(t,'start');if(!m)return;await m.click('開始退租結算');await typeLine(m);
 await m.page.evaluate(()=>{(window as unknown as {refusals:Record<string,string[]>}).refusals.send=['conflict'];});
 await m.click('送出給租客和屋主');await m.root.getByRole('dialog').waitFor();await serverNow(m,{deposit:'1500'});await m.click('送出');
 await m.root.getByRole('button',{name:'查看最新內容',exact:true}).waitFor();
 const send=(await m.calls()).at(-1)!;assert.equal(send.action,'send');assert.equal(send.form!.expectedDepositMinor,'1000');
 await m.root.getByText('NT$1,500').first().waitFor();
});
test('MGT-193-AC4 mounted: the draft was created but could not be read back: nothing is lost, and the retry finishes the save',{timeout:120000},async t=>{
 const m=await mounted(t,'start');if(!m)return;await m.click('開始退租結算');await typeLine(m);await serverNow(m,{deposit:'1500'});
 await m.page.evaluate(()=>{(window as unknown as {refusals:Record<string,string[]>}).refusals.read=['lost'];});
 await m.click('先存草稿');await m.root.getByText(R3MO_COPY.saveFailed,{exact:false}).waitFor();assert.deepEqual(await lineValues(m),[['清潔',false],['300',false]]);
 await m.answers(['exists']);await m.click('再試一次');await m.root.getByText('草稿已儲存').waitFor();
 await m.root.getByText('NT$1,500').first().waitFor();assert.deepEqual((await m.calls()).map(c=>c.action),['open','open','saveDraft']);
});
test('MGT-193-AC4 mounted: someone adds a line right after the draft is created: nothing is saved past it unseen',{timeout:120000},async t=>{
 const m=await mounted(t,'start');if(!m)return;await m.click('開始退租結算');await typeLine(m);await serverNow(m,{line:true});
 await m.click('先存草稿');await m.root.getByRole('button',{name:'查看最新內容',exact:true}).waitFor();
 assert.deepEqual((await m.calls()).map(c=>c.action),['open']);
 await m.click('查看最新內容');await m.root.getByRole('button',{name:'查看最新內容',exact:true}).waitFor({state:'hidden'});
 assert.deepEqual(await lineValues(m),[['鑰匙',false],['100',false],['清潔',false],['300',false]]);
});
for(const [name,over,own] of [['sent',{draftVersion:null,sentVersion:1},[]],['sent and under correction',{draftVersion:2,sentVersion:1},[['鑰匙',false],['100',false]]]] as const)
test(`MGT-193-AC4 mounted: someone else's settlement is already ${name}: what was typed stays readable`,{timeout:120000},async t=>{
 const m=await mounted(t,'start');if(!m)return;await m.click('開始退租結算');await typeLine(m);await m.answers(['exists']);await serverNow(m,{line:true,...over});
 await m.click('先存草稿');await m.click('查看最新內容');await m.root.getByRole('button',{name:'查看最新內容',exact:true}).waitFor({state:'hidden'});
 assert.deepEqual(await lineValues(m),[...own,['清潔',true],['300',true]]);
 assert.deepEqual((await m.calls()).map(c=>c.action),['open']);
});
test('MGT-193-AC4: 「記下退租通知」 is a text link under the button, only when the server says the feature is on',()=>{
 const runtime=globalThis as typeof globalThis & {React?:typeof React};const previous=runtime.React;runtime.React=React;
 try{
  const render=(start:{canStart:boolean;recordNotice?:true})=>renderToStaticMarkup(<SettlementEditor leaseId={id} address="信義路 2 樓" tenant="林小美" owner="張先生" initial={{state:'ready',start,view:{...fixture,lines:[],settlementId:'',unsaved:true}}}/>);
  assert.match(render({canStart:true,recordNotice:true}),new RegExp(`開始退租結算</button><a class="r3mo-text" href="/m/handover/${id}">記下退租通知</a>`));
  assert.doesNotMatch(render({canStart:true}),/記下退租通知/);assert.doesNotMatch(render({canStart:false,recordNotice:true}),/記下退租通知/);
 }finally{runtime.React=previous;}
});
// The agreed deposit was never recorded as received: the page says so, and sending waits for an answer.
test('MGT-168-AC11 mounted: sending waits until it is recorded or said not to have been received; a line typed first is saved before leaving',{timeout:120000},async t=>{
 const m=await mounted(t,'unrecorded');if(!m)return;
 const notice=m.root.getByTestId('r3mo-unrecorded');await notice.waitFor();
 assert.match(await notice.innerText(),/NT\$24,000/);assert.equal(await m.root.getByText(R3MO_COPY.empty,{exact:true}).count(),0,'not said while it is an open question');
 await m.click(R3MO_COPY.sendAction);await notice.getByRole('alert').waitFor();
 assert.equal(await m.root.getByRole('dialog').count(),0);assert.deepEqual(await m.calls(),[]);
 // The draft doesn't wait: it goes to nobody.
 await notice.getByRole('checkbox').check();assert.equal(await notice.getByRole('alert').count(),0);await m.root.getByText(R3MO_COPY.empty,{exact:true}).waitFor();
 await m.click(R3MO_COPY.sendAction);await m.root.getByRole('dialog').getByText('尚未記錄收到押金。送出後，實收押金會是 NT$0。',{exact:true}).waitFor();await m.click('取消');
 await notice.getByRole('checkbox').uncheck();await typeLine(m);
 const link=notice.getByRole('link');assert.equal(await link.getAttribute('href'),`/m/leases/${id}/deposit`);
 // The new page forgets window.calls, so the session keeps the order.
 await m.page.evaluate(()=>{const ask=window.fetch;window.fetch=async(url,init)=>{if(init?.method==='POST')sessionStorage.setItem('sent',(sessionStorage.getItem('sent')??'')+JSON.parse(String(init.body)).action+' ');return ask(url,init);};});
 await link.click({noWaitAfter:true});await m.page.waitForURL(/\/deposit$/);
 assert.equal(await m.page.evaluate(()=>sessionStorage.getItem('sent')),'saveDraft ');
});
test('MGT-168-AC11 mounted: an answer taken back stops the retry of a lost send as well; the sent answer is part of the command',{timeout:120000},async t=>{
 const m=await mounted(t,'unrecorded');if(!m)return;
 const box=m.root.getByTestId('r3mo-unrecorded').getByRole('checkbox'),send=async()=>{await m.click(R3MO_COPY.sendAction);await m.root.getByRole('dialog').getByRole('button',{name:R3MO_COPY.send,exact:true}).click();};
 await box.check();await m.page.evaluate(()=>{(window as unknown as {refusals:Record<string,string[]>}).refusals.send=['lost'];});await send();
 await m.root.getByText(R3MO_COPY.saveFailed,{exact:false}).waitFor();await box.uncheck();
 await m.click('再試一次');await m.root.getByTestId('r3mo-unrecorded').getByRole('alert').waitFor();
 assert.equal((await m.calls()).filter(c=>c.action==='send').length,1,'nothing goes out without the answer');
 assert.equal(await box.evaluate(e=>e===document.activeElement),true);
 await box.check();await send();await m.root.getByText('系統不會另外通知，請自行告知租客和屋主。').waitFor();
 const sent=(await m.calls()).filter(c=>c.action==='send') as unknown as Array<{notReceived?:boolean;form:{requestId:string}}>;
 assert.deepEqual(sent.map(c=>c.notReceived),[true,true]);
 // A correction is a new version: it is asked again.
 await m.click('更正');await box.waitFor();assert.equal(await box.isChecked(),false);
});
test('MGT-168-AC11 mounted: the agreed deposit came after the page was opened: the refusal says what is missing and leads to the question',{timeout:120000},async t=>{
 const m=await mounted(t,'unrecorded-late');if(!m)return;
 await m.page.evaluate(()=>{const w=window as unknown as {refusals:Record<string,string[]>;serverView:{agreedDepositMinor:string}};w.refusals.send=['deposit_unrecorded'];});
 await m.click(R3MO_COPY.sendAction);await m.root.getByRole('dialog').getByRole('button',{name:R3MO_COPY.send,exact:true}).click();
 await m.root.getByRole('alert').filter({hasText:R3MO_COPY.unrecordedAsk}).waitFor();
 assert.equal(await m.root.getByText(R3MO_COPY.saveFailed,{exact:false}).count(),0);
 await m.page.evaluate(()=>{(window as unknown as {serverView:{agreedDepositMinor:string}}).serverView.agreedDepositMinor='24000';});
 await m.click(R3MO_COPY.latest);await m.root.getByTestId('r3mo-unrecorded').getByRole('checkbox').waitFor();
 assert.equal((await m.calls()).filter(c=>c.action==='send').length,1);
});
test('MGT-168 mounted: a part is refunded already: the sheet takes what is left, NT$3,000, and not one more; unsaved deductions count in the rows',{timeout:120000},async t=>{
 const m=await mounted(t,'paid-extra');if(!m)return;
 await m.root.getByText('應退 NT$7,000・已退 NT$4,000',{exact:true}).waitFor();
 await m.click('記錄已退');const sheet=m.root.getByRole('dialog',{name:'記錄已退'}),record=sheet.getByRole('button',{name:'記錄已退',exact:true});
 await sheet.getByText('應退 NT$7,000・已退 NT$4,000',{exact:true}).waitFor();
 await sheet.locator('input[inputmode=decimal]').fill('3001');await record.click();await sheet.getByText('退回金額不能超過剩餘的 NT$3,000。').waitFor();assert.deepEqual(await m.calls(),[]);
 await sheet.locator('input[inputmode=decimal]').fill('3000');await record.click();await m.root.getByText('已記錄退款').waitFor();
 assert.deepEqual((await m.calls()).map(c=>[c.action,c.form?.amountMinor]),[['refund','3000']]);
 // In a correction the rows follow what is typed: 24,000 − 21,000 + 3,000.
 await m.click('更正');const line=m.root.locator('.r3mo-fields input').nth(1);await line.waitFor();await line.fill('21000');
 await m.page.waitForFunction(()=>document.querySelector('#root')!.textContent!.includes('扣款合計−NT$21,000租客已補NT$3,000應退給租客NT$6,000'));
});
test('MGT-168: what the tenant paid on top goes back too, with rows that add up, on the page and in the refund sheet',()=>{
 const runtime=globalThis as typeof globalThis & {React?:typeof React};const previous=runtime.React;runtime.React=React;
 try{
  const text=(node:React.ReactElement)=>renderToStaticMarkup(node).replace(/<[^>]+>/g,'');
  // The server's figures: deposit, deductions, paid by the tenant, refunded, still to refund, still owed.
  const shown=(figures:string,lines=fixture.lines)=>{
   const [depositMinor,totalMinor,toppedUpMinor,refundedMinor,remainingRefundMinor,remainingTopupMinor]=figures.split(' ');
   const view={...fixture,draftVersion:null,sentVersion:1,lines:lines.map(l=>({...l,amountMinor:totalMinor})),actualDeposit:{state:'ready',amountMinor:depositMinor,keeper:null},totals:{depositMinor,totalMinor,toppedUpMinor,refundedMinor,remainingRefundMinor,remainingTopupMinor}} as unknown as R3moView;
   return [text(<SettlementEditor leaseId={id} address="信義路 2 樓" tenant="林小美" owner="張先生" initial={{state:'ready',view}}/>),text(<RefundSheet leaseId={id} view={view} context="x" close={()=>{}} saved={async()=>{}}/>)];
  };
  const corrected='實收押金NT$24,000扣款合計−NT$20,000租客已補NT$3,000應退給租客NT$7,000';
  for(const {figures,rows,due} of [
   // A correction lowered the deductions after the tenant had paid; the same with a part refunded; more was paid than owed.
   {figures:'24000 20000 3000 0 7000 0',rows:corrected,due:'應退 NT$7,000・已退 NT$0'},
   {figures:'24000 20000 3000 4000 3000 0',rows:corrected,due:'應退 NT$7,000・已退 NT$4,000'},
   {figures:'24000 27000 3500 0 500 0',rows:'實收押金NT$24,000扣款合計−NT$27,000租客已補NT$3,500應退給租客NT$500',due:'應退 NT$500・已退 NT$0'},
   // Everything was refunded, a correction added a deduction, the tenant paid a part of it back.
   {figures:'10000 3000 1000 10000 0 2000',rows:'實收押金NT$10,000扣款合計−NT$3,000租客已補NT$1,000應退給租客NT$8,000',due:'應退 NT$8,000・已退 NT$10,000'}]){
   const [page,sheet]=shown(figures);assert.ok(page.includes(rows),page);assert.ok(page.includes(due),page);assert.ok(sheet.includes(due),sheet);assert.ok(!page.includes('租客應補'));
  }
  assert.ok(shown('0 0 3000 0 3000 0',[])[0].includes('租客已補NT$3,000應退給租客NT$3,000'),'also without a deposit and deductions');
  // Nothing goes back, or the tenant paid nothing on top: no such row.
  for(const [paid,owed] of [['0','3000'],['1000','2000'],['3000','0']]){const [page,sheet]=shown(`24000 27000 ${paid} 0 0 ${owed}`);assert.ok(page.includes('租客應補NT$3,000')&&!page.includes('租客已補'));assert.ok(sheet.includes('應退 NT$0・'));}
  const plain=shown('24000 20000 0 0 4000 0')[0];assert.ok(plain.includes('扣款合計−NT$20,000應退給租客NT$4,000')&&!plain.includes('租客已補'));
 }finally{runtime.React=previous;}
});
test('MGT-168-AC11: only where it is asked: an agreed deposit, nothing received; a reader sees it without the box',async()=>{
 const runtime=globalThis as typeof globalThis & {React?:typeof React};const previous=runtime.React;runtime.React=React;
 try{
  const open={...fixture,agreedDepositMinor:'24000',lines:[],totals:{...fixture.totals,depositMinor:'0',totalMinor:'0',remainingRefundMinor:'0'},actualDeposit:{state:'ready',amountMinor:'0'}} as unknown as R3moView;
  const render=(view:R3moView)=>renderToStaticMarkup(<SettlementEditor leaseId={id} address="信義路 2 樓" tenant="林小美" owner="張先生" initial={{state:'ready',view}}/>);
  assert.match(render(open),/data-testid="r3mo-unrecorded"/);
  for(const [name,over] of Object.entries({nothingAgreed:{agreedDepositMinor:'0'},unknown:{agreedDepositMinor:undefined},sent:{draftVersion:null,sentVersion:1},
   received:{totals:{...open.totals,depositMinor:'1000'},actualDeposit:{state:'ready',amountMinor:'1000'}}}))
   assert.doesNotMatch(render({...open,...over} as unknown as R3moView),/r3mo-unrecorded/,name);
  const reader=render({...open,canEditTerms:false});assert.match(reader,/約定押金 NT\$24,000，尚未記錄收到/);assert.match(reader,/記錄收到押金/);assert.doesNotMatch(reader,/type="checkbox"/);
  // MGT-168-AC12: who pays it back follows the keeper stored with the deposit.
  const kept=(keeper:'owner'|'company'|null)=>render({...fixture,actualDeposit:{state:'ready',amountMinor:'1000',keeper}});
  assert.match(kept('owner'),/>退款由屋主直接匯給租客，不會從屋主預付扣。實際退了多少，送出後另外記。</);
  assert.match(kept('company'),/>押金由公司保管，退款由公司匯給租客。實際退了多少，送出後另外記。</);
  assert.match(kept(null),/>實際退了多少，送出後另外記。</);
 }finally{runtime.React=previous;}
});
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
 if(mode==='send'){await inputs.nth(1).fill('1500');await root.getByText('租客應補').waitFor();await click('送出給租客和屋主');await root.getByRole('dialog').waitFor();assert.deepEqual(await calls(),[]);await click('取消');assert.deepEqual(await calls(),[]);await click('送出給租客和屋主');await page.evaluate(()=>{(window as unknown as {holdSentRead:boolean}).holdSentRead=true;});await click('送出');await page.waitForFunction(()=>(window as unknown as {releaseSentRead?:unknown}).releaseSentRead!=null);await root.locator('[aria-busy=true]').waitFor({state:'attached'});assert.equal(await root.getByText('NT$500',{exact:true}).count(),0);assert.equal(await root.getByRole('button',{name:'記錄已退',exact:true}).count(),0);await page.evaluate(()=>(window as unknown as {releaseSentRead:()=>void}).releaseSentRead());await root.getByText('已送出給租客和屋主').waitFor();await root.getByText('NT$1,500',{exact:true}).first().waitFor();assert.equal(await root.getByRole('button',{name:'送出給租客和屋主',exact:true}).count(),0);assert.equal((await calls()).length,2);}
});

// MGT-168 slice 2: same shared bundle/browser and #root render barrier as slice 1.
for(const scenario of ['evidence','accountant','manager','accountant-correction','accountant-refund','picker','correction','refund','usd'] as const)test(`MGT-168 slice2 mounted ${scenario}`,{timeout:120000},async t=>{
 const {chromium}=await import('playwright');if(!existsSync(chromium.executablePath())&&!existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')){t.skip('No local Chromium or Chrome');return;}
 const {code,browser}=await mount();const page=await browser.newPage();t.after(()=>page.close());
 await page.route('**/*',route=>route.request().resourceType()==='document'?route.fulfill({contentType:'text/html',body:'<html><body><div id="root"></div></body></html>'}):route.abort());
 await page.goto(`http://127.0.0.1/?scenario=${scenario}`);await page.addScriptTag({content:code});
 const root=page.locator('#root');await root.getByRole('heading',{name:'退租結算・林小美'}).waitFor();
 const click=(name:string)=>root.getByRole('button',{name,exact:true}).click();
 const calls=()=>page.evaluate(()=>(window as unknown as {calls:Array<{action:string;form?:Record<string,unknown>}>}).calls);
 if(scenario.startsWith('accountant')){
  // Spec-Change: 1124b #320 「Split by duty」 UI follow-up
  for(const name of ['從點交照片選取','上傳照片或檔案','移除此檔案','復原','＋ 新增扣款','先存草稿','送出給租客和屋主','送出','更正','取消更正']){
   assert.equal(await root.getByRole('button',{name,exact:true}).count(),0,name);
  }
  assert.equal(await root.locator('input[inputmode=decimal]').count(),0);
  assert.equal(await root.locator('input[type=file]').count(),0);
  assert.equal(await root.locator('.r3mo-fields input').count(),0);
  await root.getByText('清潔',{exact:true}).first().waitFor();
  const evidence=root.getByRole('link',{name:'proof.pdf'});await evidence.waitFor();
  assert.match((await evidence.getAttribute('href'))!,new RegExp('versionNo='+ (scenario==='accountant-correction'?2:1)+'&'));
  assert.equal(await root.getByRole('button',{name:'記錄已退',exact:true}).count(),scenario==='accountant-refund'?1:0);
 }
 if(scenario==='manager'){
  for(const name of ['從點交照片選取','上傳照片或檔案','移除此檔案','＋ 新增扣款','先存草稿','送出給租客和屋主']){
   assert.equal(await root.getByRole('button',{name,exact:true}).count(),1,name);
  }
  assert.equal(await root.locator('input[inputmode=decimal]').count(),1);
 }
 // Optional matched draft screenshots for CoS; no filesystem work when the variable is unset.
 if(process.env.R3MO_SCREENSHOT_DIR&&(scenario==='accountant'||scenario==='manager'||scenario==='accountant-refund')){
  const dir=process.env.R3MO_SCREENSHOT_DIR;mkdirSync(dir,{recursive:true});
  await page.addStyleTag({content:readFileSync('public/brand/v3/settlement-r3mo.css','utf8')});
  await page.screenshot({path:join(dir,`${scenario}.png`),fullPage:true});
 }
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
 if(scenario==='refund'||scenario==='accountant-refund'||scenario==='usd'){
  await click('記錄已退');const dialog=root.getByRole('dialog',{name:'記錄已退'});await dialog.waitFor();const amount=dialog.locator('input[inputmode=decimal]');await amount.fill('999');await amount.press('Enter');assert.deepEqual(await calls(),[]);await dialog.getByRole('button',{name:'記錄已退',exact:true}).click();await dialog.getByText(scenario==='usd'?'退回金額不能超過剩餘的 USD 5。':'退回金額不能超過剩餘的 NT$500。').waitFor();assert.deepEqual(await calls(),[]);
  if(scenario==='refund'||scenario==='accountant-refund'){
   assert.equal(await dialog.getByRole('button',{name:'上傳照片或檔案',exact:true}).count(),1);
   await amount.fill('100');await dialog.locator('input[type=file]').setInputFiles({name:'proof.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-1.4')});await page.waitForFunction(()=>(window as unknown as {calls:Array<{action:string}>}).calls.some(c=>c.action==='bytes'));
   await page.evaluate(()=>{(window as unknown as {response:string}).response='lost';});await dialog.getByRole('button',{name:'記錄已退',exact:true}).click();await root.getByText('已記錄退款').waitFor();const requests=await calls();assert.equal(requests.filter(c=>c.action==='prepareRefundProof').length,1);const refunds=requests.filter(c=>c.action==='refund');assert.equal(refunds.length,2);assert.deepEqual(refunds[0],refunds[1]);assert.equal(refunds[0].form?.proofIntentId,id);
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
 try{const view:R3moView={...fixture,draftVersion:3,sentVersion:2,versions:[{receiptSourceRevision:"1",versionNo:1,sentAt:'2026-11-20T00:00:00Z',depositMinor:'1000',totalMinor:'500',lines:fixture.lines,removed:[]},{receiptSourceRevision:"1",versionNo:2,sentAt:'2026-11-21T00:00:00Z',depositMinor:'1000',totalMinor:'0',lines:[],removed:[{copiedFromLineId:id}]}]};
  const html=renderToStaticMarkup(<SettlementEditor leaseId={id} address="信義路 2 樓" tenant="林小美" owner="張先生" initial={{state:'ready',view}}/>);
  assert.match(html,/正在更正版本 2。送出後將成為版本 3，版本 2 會保留在更正紀錄。/);assert.match(html,/<s>清潔<\/s>/);assert.match(html,/v3-wide-mute[^>]*data-manager-status="已刪除"/);assert.match(html,/<s>NT\$500<\/s>/);
 }finally{runtime.React=previous;}
});
import {removedInLaterVersion} from '../lib/r3mo-ui';
test('MGT-168 AC5 history follows line ancestry through multiple corrections',()=>{
 const copy='10000000-0000-4000-8000-000000000002';
 const base={sentAt:'2026-11-20T00:00:00Z',depositMinor:'1000',totalMinor:'500',removed:[]};
 const view:R3moView={...fixture,versions:[{...base,receiptSourceRevision:"1",versionNo:1,lines:fixture.lines},{...base,receiptSourceRevision:"1",versionNo:2,lines:[{...fixture.lines[0],lineId:copy,copiedFromLineId:id}]},{...base,receiptSourceRevision:"1",versionNo:3,lines:[],removed:[{copiedFromLineId:copy}]}]};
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

// Review r1: source-only SQL regression checks complement (do not replace) DB coverage.
const r1sql=readFileSync('supabase/migrations/20261127220000_b011_r3mo_cancel_and_refund_proof.sql','utf8');
const lpq69=readFileSync('supabase/migrations/20261126150000_b011_s1c_lpq69.sql','utf8');
function sqlFunction(sql:string,name:string){const start=sql.indexOf(`FUNCTION app.${name}(`);assert.ok(start>=0,name);const end=sql.indexOf('$$;',sql.indexOf('AS $$',start));assert.ok(end>start);return sql.slice(start,end+3);}
test('review r1 B1 LPQ-69 whole attach/read carry-forward allows only detach deltas',()=>{
 const attach=sqlFunction(r1sql,'b011_attach_evidence').replace(" IF existing.id IS NOT NULL AND existing.detached_at IS NOT NULL THEN RETURN '{\"status\":\"state\"}'; END IF;\n",'').replaceAll(' AND detached_at IS NULL','');
 assert.equal(attach,sqlFunction(lpq69,'b011_attach_evidence'));
 assert.equal(sqlFunction(r1sql,'b011_evidence_read').replace(' OR e.detached_at IS NOT NULL',''),sqlFunction(lpq69,'b011_evidence_read'));
});
test('review r1 m1 picker excludes detached links on this line and preserves LPQ-69 eligibility',()=>{
 const picker=sqlFunction(r1sql,'b011_handover_evidence_picker');
 assert.match(picker,/e\.line_id=p_line AND e\.detached_at IS NOT NULL/);
 assert.match(picker,/asset\.handover_version_id=v\.id AND asset\.handover_attachment_id=x\.id/);
 assert.match(picker,/newer\.revision>v\.revision/);
});
test('review r1 m3 proof read has scope before admission without writer locks',()=>{
 const read=sqlFunction(r1sql,'b011_refund_proof_read');
 assert.doesNotMatch(read,/b011_evidence_lock|FOR UPDATE|pg_advisory/);
 assert.ok(read.indexOf('app.b011_scope(')<read.indexOf('app.b011_admit('));
 assert.match(read,/app\.deposit_settlement_records WHERE org_id=p_org AND lease_id=p_lease AND id=p_settlement/);
 assert.match(read,/app\.b011_recheck/);
});
for(const scenario of ['correction','replaced','refund','link','restore-limit','picker','upload','readonly-refresh'] as const)test(`review r1 mounted ${scenario}`,{timeout:120000},async t=>{
 const {code,browser}=await mount();const page=await browser.newPage();t.after(()=>page.close());
 await page.route('**/*',route=>route.request().resourceType()==='document'?route.fulfill({contentType:'text/html',body:'<div id="root"></div>'}):route.abort());
 const mode=scenario==='refund'?'refund':scenario==='correction'?'correction':scenario==='picker'||scenario==='upload'?'picker':'link';
 await page.goto(`http://127.0.0.1/?scenario=r1-${mode}`);await page.addScriptTag({content:code});const root=page.locator('#root');await root.getByRole('heading',{name:'退租結算・林小美'}).waitFor();
 const click=(name:string)=>root.getByRole('button',{name,exact:true}).click();
 const refuse=async(action:string,reason:string)=>page.evaluate(({action,reason})=>{(window as unknown as {refusals:Record<string,string[]>}).refusals[action]=[reason];},{action,reason});
 const advance=async(replaced=false)=>page.evaluate(replaced=>{const view=(window as unknown as {serverView:R3moView}).serverView;view.revision='9';if(replaced){view.draftVersion=null;view.sentVersion=1;view.lines[0].category='最新清潔';}},replaced);
 const calls=()=>page.evaluate(()=>(window as unknown as {calls:Array<{action:string;form:Record<string,unknown>}>}).calls);
 if(scenario==='correction'){
  await refuse('edit','stale');await click('更正');await root.getByRole('button',{name:'查看最新內容'}).waitFor();await advance();await click('查看最新內容');await root.getByRole('button',{name:'查看最新內容'}).waitFor({state:'hidden'});await click('更正');await root.getByRole('button',{name:'取消更正'}).waitFor();
  const edits=(await calls()).filter(c=>c.action==='edit');assert.equal(edits.length,2);assert.equal(edits[1].form.expectedRevision,'9');assert.notEqual(edits[0].form.requestId,edits[1].form.requestId);
 }
 if(scenario==='replaced'){
  // Fresh content can paint before the async conflict recovery settles. Require the banner to disappear, then assert zero.
  await refuse('evidenceLink','stale');await click('移除此檔案');await root.getByRole('button',{name:'查看最新內容'}).waitFor();await advance(true);await click('查看最新內容');await root.getByRole('button',{name:'更正',exact:true}).waitFor();await root.getByText('最新清潔',{exact:true}).waitFor();await root.getByRole('button',{name:'查看最新內容'}).waitFor({state:'hidden'});assert.equal(await root.getByRole('button',{name:'查看最新內容'}).count(),0);
 }
 if(scenario==='readonly-refresh'){
  // A refreshed read-only view must show persisted terms, not the previous editable form's unsaved values.
  await root.locator('.r3mo-fields input').first().fill('尚未儲存的類別');
  await refuse('evidenceLink','stale');await click('移除此檔案');
  await root.getByRole('button',{name:'查看最新內容'}).waitFor();
  await page.evaluate(()=>{const view=(window as unknown as {serverView:R3moView}).serverView;view.revision='9';view.canEditTerms=false;view.canPickHandover=false;});
  await click('查看最新內容');
  await root.getByText('清潔',{exact:true}).waitFor();
  await root.getByRole('button',{name:'查看最新內容'}).waitFor({state:'hidden'});
  assert.equal(await root.getByRole('button',{name:'查看最新內容'}).count(),0);
  assert.equal(await root.getByText('尚未儲存的類別',{exact:true}).count(),0);
  assert.equal(await root.locator('.r3mo-fields input').count(),0);
  assert.equal(await root.getByRole('button',{name:'先存草稿',exact:true}).count(),0);
  assert.equal(await root.getByRole('button',{name:'上傳照片或檔案',exact:true}).count(),0);
 }
 if(scenario==='refund'){
  await click('記錄已退');const dialog=root.getByRole('dialog',{name:'記錄已退'});await dialog.locator('input[inputmode=decimal]').fill('100');await dialog.locator('input[type=date]').fill('2000-01-02');
  await dialog.locator('input[type=file]').setInputFiles({name:'first.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-first')});await page.waitForFunction(()=>(window as unknown as {calls:Array<{action:string}>}).calls.filter(c=>c.action==='bytes').length===1);
  await refuse('refund','invalid');await dialog.getByRole('button',{name:'記錄已退',exact:true}).click();await dialog.getByText('沒有存成功，請再試一次。').waitFor();assert.equal(await dialog.getByRole('button',{name:'取消',exact:true}).isEnabled(),true);
  await dialog.locator('input[inputmode=decimal]').fill('200');await dialog.locator('input[type=date]').fill('2000-01-03');await dialog.getByRole('radio',{name:'現金'}).check();await dialog.locator('input[type=file]').setInputFiles({name:'second.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-second')});await page.waitForFunction(()=>(window as unknown as {calls:Array<{action:string}>}).calls.filter(c=>c.action==='bytes').length===2);await dialog.getByRole('button',{name:'記錄已退',exact:true}).click();await root.getByText('已記錄退款').waitFor();
  const refunds=(await calls()).filter(c=>c.action==='refund');assert.equal(refunds[1].form.amountMinor,'200');assert.equal(refunds[1].form.paidOn,'2000-01-03');assert.equal(refunds[1].form.method,'cash');assert.notEqual(refunds[0].form.requestId,refunds[1].form.requestId);assert.notEqual(refunds[0].form.proofIntentId,refunds[1].form.proofIntentId);const prepares=(await calls()).filter(c=>c.action==='prepareRefundProof');assert.notEqual(prepares[0].form.requestId,prepares[1].form.requestId);
 }
 if(scenario==='link'||scenario==='restore-limit'){
  if(scenario==='link'){await refuse('evidenceLink','stale');await click('移除此檔案');await root.getByRole('button',{name:'查看最新內容'}).waitFor();await advance();await click('查看最新內容');await root.getByRole('button',{name:'查看最新內容'}).waitFor({state:'hidden'});}
  await click('移除此檔案');await root.getByRole('button',{name:'復原'}).waitFor();
  await refuse('evidenceLink',scenario==='restore-limit'?'limit':'invalid');await click('復原');await root.getByText(scenario==='restore-limit'?'每個項目最多附 8 個檔案。':'沒有存成功，請再試一次。',{exact:true}).waitFor();await click('復原');await root.getByRole('link',{name:'proof.pdf'}).waitFor();
  const links=(await calls()).filter(c=>c.action==='evidenceLink');assert.notEqual(links.at(-1)!.form.requestId,links.at(-2)!.form.requestId);if(scenario==='link'){assert.equal(links[1].form.expectedRevision,'9');assert.notEqual(links[0].form.requestId,links[1].form.requestId);}
 }
 if(scenario==='upload'){
  await refuse('attach','stale');await root.locator('input[type=file]').setInputFiles({name:'retry.pdf',mimeType:'application/pdf',buffer:Buffer.from('%PDF-retry')});await root.getByRole('button',{name:'查看最新內容'}).waitFor();await advance();await click('查看最新內容');await root.getByRole('button',{name:'查看最新內容'}).waitFor({state:'hidden'});await click('再試一次');await page.waitForFunction(()=>(window as unknown as {finishAttach?:unknown}).finishAttach!=null);await page.evaluate(()=>(window as unknown as {finishAttach:()=>void}).finishAttach());await root.getByText('上傳中…').waitFor({state:'hidden'});
  const requests=await calls(),attaches=requests.filter(c=>c.action==='attach');assert.equal(attaches.length,2);assert.notEqual(attaches[0].form.requestId,attaches[1].form.requestId);assert.equal(attaches[1].form.expectedRevision,'9');assert.equal(requests.filter(c=>c.action==='prepareUpload').length,1,'reuse completed upload rather than reserving another slot');
 }
 if(scenario==='picker'){
  await click('從點交照片選取');const dialog=root.getByRole('dialog',{name:'選取點交照片'});await dialog.getByRole('button',{name:'點交.jpg'}).click();await refuse('attach','stale');await dialog.getByRole('button',{name:'加入 1 張'}).click();await root.getByRole('button',{name:'查看最新內容'}).waitFor();await dialog.getByRole('button',{name:'取消',exact:true}).click();await advance();await click('查看最新內容');await root.getByRole('button',{name:'查看最新內容'}).waitFor({state:'hidden'});await click('從點交照片選取');await dialog.getByRole('button',{name:'點交.jpg'}).click();await dialog.getByRole('button',{name:'加入 1 張'}).click();await page.waitForFunction(()=>(window as unknown as {finishAttach?:unknown}).finishAttach!=null);await page.evaluate(()=>(window as unknown as {finishAttach:()=>void}).finishAttach());await dialog.waitFor({state:'hidden'});
  const attaches=(await calls()).filter(c=>c.action==='attach');assert.equal(attaches[1].form.expectedRevision,'9');assert.notEqual(attaches[0].form.requestId,attaches[1].form.requestId);
 }
});

import { settleAttempt, DefinitiveReplyError } from '../lib/r3mo-attempt';
import { appReact } from './mounted-browser';
test('review r1 M1 stale then latest then correction retry uses fresh revision and request ID',async()=>{
 const attempt:{current:{requestId:string;revision:string}|null}={current:null};let revision='1',seq=0;
 const create=()=>({requestId:String(++seq),revision});
 const first=await settleAttempt(attempt,create,async()=>({ok:false,reason:'stale'}));assert.equal(attempt.current,null);
 revision='9';const second=await settleAttempt(attempt,create,async()=>({ok:true}));
 assert.notEqual(first.command.requestId,second.command.requestId);assert.equal(second.command.revision,'9');
});
test('review r1 M2 definitive refusals release refund values and cancellation; lost reply retains them',async()=>{
 for(const reason of ['invalid','state','limit','stale','conflict','notFound','over_refund']){
  const attempt:{current:{requestId:string;paidOn:string;amount:string;proof:string}|null}={current:null};
  const first=await settleAttempt(attempt,()=>({requestId:'first',paidOn:'2000-01-02',amount:'100',proof:'old'}),async()=>({ok:false,reason}));
  assert.equal(!!attempt.current,false,'Cancel must be enabled after refusal');
  const second=await settleAttempt(attempt,()=>({requestId:'second',paidOn:'2000-01-03',amount:'200',proof:'new'}),async()=>({ok:true}));
  assert.notDeepEqual(second.command,first.command);assert.equal(second.command.paidOn,'2000-01-03');assert.equal(second.command.proof,'new');
 }
 const attempt:{current:{requestId:string}|null}={current:null};
 await assert.rejects(settleAttempt(attempt,()=>({requestId:'uncertain'}),async()=>{throw Error('lost');}));
 const retry=await settleAttempt(attempt,()=>({requestId:'new'}),async()=>({ok:true}));assert.equal(retry.command.requestId,'uncertain');assert.equal(attempt.current,null);
});
test('review r2 R2-1 a failed (unknown-outcome) refund keeps its request ID so a retry replays instead of recording twice',async()=>{
 const attempt:{current:{requestId:string}|null}={current:null};let seq=0;
 const first=await settleAttempt(attempt,()=>({requestId:String(++seq)}),async()=>({ok:false,reason:'failed'}));
 assert.ok(attempt.current,'failed must keep the command frozen');
 const retry=await settleAttempt(attempt,()=>({requestId:String(++seq)}),async()=>({ok:true}));
 assert.equal(retry.command.requestId,first.command.requestId);assert.equal(attempt.current,null);
});
test('review r1 m2 definitive restore limit uses existing eight-file error',()=>{
 assert.equal(new DefinitiveReplyError({reason:'limit'}).message,'每個項目最多附 8 個檔案。');
 assert.equal(new DefinitiveReplyError({reason:'state'}).message,'沒有存成功，請再試一次。');
});
test('review r1 M1/M2 HTTP refusal is definitive but malformed or failed transport remains uncertain',async()=>{
 const {r3moPost}=await import('../lib/r3mo-files');const prior=globalThis.fetch;
 const command={action:'refund' as const,form:{leaseId:id,settlementId:id,requestId:id,amountMinor:'1',paidOn:'2000-01-01',method:'cash' as const}};
 try{
  globalThis.fetch=async()=>Response.json({ok:false,reason:'forbidden'},{status:403});assert.equal((await r3moPost(command)).reason,'forbidden');
  globalThis.fetch=async()=>new Response('unavailable',{status:503});await assert.rejects(r3moPost(command));
 }finally{globalThis.fetch=prior;}
});

test('MGT-170 Round 37 card: four states, exact copy, and omitted card',()=>{
 const runtime=globalThis as typeof globalThis & {React?:typeof React};const previous=runtime.React;runtime.React=React;
 try {
  const render=(view:R3moView)=>renderToStaticMarkup(<SettlementEditor leaseId={id} address="A" tenant="Tenant" owner={null} initial={{state:'ready',view}}/>);
  assert.doesNotMatch(render(fixture),/尚未列入帳單的電費/);
  assert.doesNotMatch(render({...fixture,postLeaseElectricity:[]}),/尚未列入帳單的電費/);
  const base={registrationId:id,periodStart:'2026-12-01',periodEnd:'2026-12-20',amountMinor:'861',currency:'TWD',kwh:'210',rateMinor:'4.1',shared:false};
  for(const negative of [{canEditTerms:false,currency:'TWD'},{canEditTerms:true,currency:'USD'}]){
   const html=render({...fixture,canEditTerms:negative.canEditTerms,draftVersion:null,sentVersion:1,postLeaseElectricity:[{...base,state:'sent_locked',currency:negative.currency}]});
   assert.doesNotMatch(html,/結算已送出，請按「更正」加入扣款。/);
  }
  assert.doesNotMatch(render({...fixture,canEditTerms:false,postLeaseElectricity:[{...base,state:'unbilled'}]}),/>從押金扣<\/button>/);
  const shared=render({...fixture,postLeaseElectricity:[{...base,shared:true,state:'unbilled'}]});
  assert.match(shared,/NT\$861・分攤/);assert.doesNotMatch(shared,/210 度 ×/);
  for(const state of ['unbilled','added','sent_locked','deducted'] as const){
   const html=render({...fixture,postLeaseElectricity:[{...base,state}],...(['sent_locked','deducted'].includes(state)?{draftVersion:null,sentVersion:1}:{})});
   assert.match(html,/尚未列入帳單的電費/);
   assert.match(html,/電費・12\/1–12\/20/);
   assert.match(html,/NT\$861・210 度 × NT\$4\.1/);
   assert.equal(html.includes('>從押金扣</button>'),state==='unbilled');
   assert.equal(html.includes('已加入扣款'),state==='added');
   assert.equal(html.includes('結算已送出，請按「更正」加入扣款。'),state==='sent_locked');
   assert.equal(html.includes('已用押金扣抵'),state==='deducted');
  }
 }finally{runtime.React=previous;}
});

test('MGT-157-AC9 card 尚未繳清的帳單: its four states, and none without a bill',()=>{
 const runtime=globalThis as typeof globalThis & {React?:typeof React};const previous=runtime.React;runtime.React=React;
 try {
  const render=(view:R3moView)=>renderToStaticMarkup(<SettlementEditor leaseId={id} address="A" tenant="Tenant" owner={null} initial={{state:'ready',view}}/>);
  assert.doesNotMatch(render(fixture),/尚未繳清的帳單/);assert.doesNotMatch(render({...fixture,unpaidBills:[]}),/尚未繳清的帳單/);
  const bill={invoiceId:id,month:'2026-10',charge:'rent' as const,amountMinor:'20000'};
  for(const state of ['open','added','sent_locked','settled'] as const){
   const html=render({...fixture,unpaidBills:[{...bill,state,owed:state!=='settled'}],...(['sent_locked','settled'].includes(state)?{draftVersion:null,sentVersion:1}:{})});
   assert.match(html,/尚未繳清的帳單/);assert.match(html,/10 月租金/);assert.match(html,/NT\$20,000/);
   // Until the settlement is sent the bill is still owed, also when it was added.
   assert.equal(html.includes('已退租・待收'),state!=='settled');
   assert.equal(html.includes('>從押金扣</button>'),state==='open');
   assert.equal(html.includes('已加入扣款'),state==='added');
   assert.equal(html.includes('結算已送出，請按「更正」加入扣款。'),state==='sent_locked');
   assert.equal(html.includes('已用押金扣抵'),state==='settled');
  }
  assert.doesNotMatch(render({...fixture,canEditTerms:false,unpaidBills:[{...bill,owed:true,state:'open'}]}),/>從押金扣<\/button>/);
  // 更正: the bill is still settled by the version sent last, whatever its draft says.
  assert.doesNotMatch(render({...fixture,draftVersion:2,sentVersion:1,unpaidBills:[{...bill,owed:false,state:'added'}]}),/已退租・待收/);
 }finally{runtime.React=previous;}
});
test('MGT-151-AC7 記錄已收 stands beside 租客應補 only while the sent settlement leaves something open',()=>{
 const runtime=globalThis as typeof globalThis & {React?:typeof React};const previous=runtime.React;runtime.React=React;
 try {
  const render=(view:R3moView)=>renderToStaticMarkup(<SettlementEditor leaseId={id} address="A" tenant="Tenant" owner={null} initial={{state:'ready',view}}/>);
  const short:R3moView={...fixture,totals:{...fixture.totals,totalMinor:'1500',remainingRefundMinor:'0',remainingTopupMinor:'500'},lines:[{...fixture.lines[0],amountMinor:'1500'}]};
  const position=(open:string)=>({depositMinor:'1000',deductionsMinor:'1500',refundedMinor:'0',toppedUpMinor:'0',netMinor:'-500',refundableMinor:'0',topupMinor:'500',remainingRefundMinor:'0',remainingTopupMinor:open}) as unknown as R3moView['publishedPosition'];
  const link=new RegExp('href="/m/leases/'+id+'/settlement"[^>]*>記錄已收</a>');
  assert.match(render({...short,draftVersion:null,sentVersion:1,publishedPosition:position('500')}),link);
  assert.doesNotMatch(render({...short,draftVersion:null,sentVersion:1,publishedPosition:position('0')}),link);
  assert.doesNotMatch(render({...short,publishedPosition:null}),link,'a draft that was never sent');
 }finally{runtime.React=previous;}
});
test('MGT-236-AC14 查看收到的補款 stands in the place of 記錄已收 once nothing is owed and the tenant has paid something, never beside it',()=>{
 const runtime=globalThis as typeof globalThis & {React?:typeof React};const previous=runtime.React;runtime.React=React;
 try {
  // Deposit 1,000, deductions 1,500: 500 to pay.
  const tab=(paid:string,refund:string,topup:string,more:Partial<R3moView>={})=>{
   const position={toppedUpMinor:paid,remainingRefundMinor:refund,remainingTopupMinor:topup};
   const view:R3moView={...fixture,draftVersion:null,sentVersion:1,totals:{...fixture.totals,totalMinor:'1500',...position},lines:[{...fixture.lines[0],amountMinor:'1500'}],publishedPosition:position as unknown as R3moView['publishedPosition'],...more};
   const html=renderToStaticMarkup(<SettlementEditor leaseId={id} address="A" tenant="Tenant" owner={null} initial={{state:'ready',view}}/>);
   return [...html.matchAll(new RegExp('<a [^>]*href="/m/leases/'+id+'/settlement"[^>]*>([^<]*)</a>','g'))].map(m=>m[1]);
  };
  assert.deepEqual(tab('0','0','500'),['記錄已收']);
  assert.deepEqual(tab('200','0','300'),['記錄已收'],'one link, also with an entry');
  assert.deepEqual(tab('500','0','0'),['查看收到的補款'],'paid exactly');
  assert.deepEqual(tab('5000','4500','0'),['查看收到的補款'],'one zero too many');
  // A correction that leaves nothing to pay in the draft: the entry can still be reached.
  assert.deepEqual(tab('200','0','300',{draftVersion:2,totals:{...fixture.totals,totalMinor:'800',toppedUpMinor:'200',remainingRefundMinor:'400',remainingTopupMinor:'0'},lines:[{...fixture.lines[0],amountMinor:'800'}]}),['查看收到的補款']);
  assert.deepEqual(tab('0','0','0',{totals:{...fixture.totals,totalMinor:'1000',remainingRefundMinor:'0'},lines:[{...fixture.lines[0],amountMinor:'1000'}]}),[],'nothing paid, or every entry voided');
 }finally{runtime.React=previous;}
});
test('MGT-157-AC9/MGT-168-AC10 從押金扣 to a refused sending: the draft stays and the line is marked',{timeout:120000},async t=>{
 const {chromium}=await import('playwright');
 if(!existsSync(chromium.executablePath())&&!existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')){t.skip('No local Chromium or Chrome');return;}
 const {code,browser}=await mount();const page=await browser.newPage();t.after(()=>page.close());
 await page.route('**/*',route=>route.request().resourceType()==='document'?route.fulfill({contentType:'text/html',body:'<html><body><div id="root"></div></body></html>'}):route.abort());
 await page.goto('http://127.0.0.1/?scenario=bills');await page.addScriptTag({content:code});
 const root=page.locator('#root'),card=root.getByTestId('r3mo-bills');
 await card.getByRole('button',{name:'從押金扣 10 月租金'}).click();await card.getByText('已加入扣款',{exact:true}).waitFor();
 assert.equal(await card.getByRole('button').count(),1,'the other bill can still be added');
 assert.deepEqual(await root.locator('.r3mo-line input[inputmode=decimal]').evaluateAll(all=>all.map(el=>(el as HTMLInputElement).value)),['500','300']);
 await root.getByRole('button',{name:'送出給租客和屋主'}).click();await root.getByRole('dialog').getByRole('button',{name:'送出',exact:true}).click();
 await root.getByText('這筆帳單剛剛有變動，請重新整理再看一次。').waitFor();
 assert.equal(await root.getByText('已送出給租客和屋主').count(),0);
 await root.getByRole('button',{name:'查看最新內容'}).click();
 const marked=root.getByTestId('r3mo-bill-problem');await marked.waitFor();assert.equal(await marked.count(),1);
 assert.equal(await root.locator('.r3mo-line').filter({has:page.getByTestId('r3mo-bill-problem')}).locator('input[inputmode=decimal]').inputValue(),'300');
 const calls=await page.evaluate(()=>(window as unknown as {calls:Array<{action:string;form:{invoiceId?:string}}>}).calls);
 assert.deepEqual(calls.map(c=>c.action),['addBill','send']);assert.equal(calls[0].form.invoiceId,'10000000-0000-4000-8000-000000000201');
});

test('MGT-170 clicking deduction saves dirty lines first and carries the returned revision', {timeout:120000}, async t=>{
 const {chromium}=await import('playwright');
 if(!existsSync(chromium.executablePath())&&!existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')){t.skip('No local Chromium or Chrome');return;}
 const {code,browser}=await mount();const page=await browser.newPage();t.after(()=>page.close());
 await page.route('**/*',route=>route.request().resourceType()==='document'?route.fulfill({contentType:'text/html',body:'<html><body><div id="root"></div></body></html>'}):route.abort());
 await page.goto('http://127.0.0.1/?scenario=mgt170');await page.addScriptTag({content:code});
 const root=page.locator('#root');await root.locator('input[inputmode=decimal]').fill('777');
 await root.getByRole('button',{name:R3MO_COPY.electricityAdd,exact:true}).click();
 await root.getByText(R3MO_COPY.electricityAdded,{exact:true}).waitFor();
 const calls=await page.evaluate(()=>(window as unknown as {calls:Array<{action:string;form?:{expectedRevision:string};lines?:{form:{amountMinor:string}}[]}>}).calls);
 assert.deepEqual(calls.map(c=>c.action),['saveDraft','addElectricity']);
 assert.equal(calls[0].lines?.[0].form.amountMinor,'777');
 assert.equal(calls[1].form?.expectedRevision,'2');
 assert.deepEqual(await root.locator('input[inputmode=decimal]').evaluateAll(xs=>xs.map(x=>(x as HTMLInputElement).value)),['777','861']);
});

// Design Session 2026-12-07 / MGT-107: every editable deduction item has the same remove control.
test('MGT-107 remove item is rendered for drafts and corrections, never sent or read-only',()=>{
 const runtime=globalThis as typeof globalThis & {React?:typeof React};const previous=runtime.React;runtime.React=React;
 try {
  const lines=[...fixture.lines,{...fixture.lines[0],lineId:'10000000-0000-4000-8000-000000000123',category:'電費',sourceElectricityRegistrationId:id}];
  for(const [draftVersion,sentVersion,canEditTerms,count] of [[1,0,true,2],[2,1,true,2],[null,1,true,0],[1,0,false,0],[2,1,false,0]] as const){
   const html=renderToStaticMarkup(<SettlementEditor leaseId={id} address="A" tenant="Tenant" owner={null} initial={{state:'ready',view:{...fixture,lines,draftVersion,sentVersion,canEditTerms}}}/>);
   assert.equal((html.match(/>移除項目<\/button>/g)??[]).length,count);
  }
 }finally{runtime.React=previous;}
});
test('MGT-107/MGT-170 remove normal and linked items, update totals and return electricity to unbilled',{timeout:120000},async t=>{
 const {chromium}=await import('playwright');
 if(!existsSync(chromium.executablePath())&&!existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')){t.skip('No local Chromium or Chrome');return;}
 const {code,browser}=await mount();const page=await browser.newPage();t.after(()=>page.close());
 await page.route('**/*',route=>route.request().resourceType()==='document'?route.fulfill({contentType:'text/html',body:'<html><body><div id="root"></div></body></html>'}):route.abort());
 await page.goto('http://127.0.0.1/?scenario=mgt170');await page.addScriptTag({content:code});
 const root=page.locator('#root');
 await root.getByRole('button',{name:R3MO_COPY.electricityAdd,exact:true}).click();
 await root.getByText(R3MO_COPY.electricityAdded,{exact:true}).waitFor();
 const total=root.locator('.r3mo-kv').filter({hasText:R3MO_COPY.total});
 assert.match(await total.innerText(),/1,361/);
 await root.getByRole('button',{name:R3MO_COPY.removeItem,exact:true}).first().click();
 await root.locator('input[inputmode=decimal]').nth(1).waitFor({state:'detached'});
 assert.match(await total.innerText(),/861/);
 assert.equal(await root.getByRole('button',{name:R3MO_COPY.removeItem,exact:true}).count(),1);
 await root.getByRole('button',{name:R3MO_COPY.removeItem,exact:true}).click();
 await root.getByRole('button',{name:R3MO_COPY.electricityAdd,exact:true}).waitFor();
 assert.match(await total.innerText(),/NT\$0/);
 assert.equal(await root.locator('input[inputmode=decimal]').count(),0);
 assert.equal(await root.getByText(R3MO_COPY.electricityAdded,{exact:true}).count(),0);
 assert.equal(await root.getByRole('dialog').count(),0);
 assert.equal(await root.getByText(R3MO_COPY.draftSaved,{exact:true}).count(),0);
 const calls=await page.evaluate(()=>(window as unknown as {calls:Array<{action:string;form?:{op:string}}>}).calls);
 assert.deepEqual(calls.map(c=>c.action),['addElectricity','edit','edit']);
 assert.deepEqual(calls.slice(1).map(c=>c.form?.op),['remove_line','remove_line']);
 await root.getByRole('button',{name:R3MO_COPY.add,exact:true}).click();
 await root.getByRole('button',{name:R3MO_COPY.removeItem,exact:true}).click();
 assert.equal(await root.locator('input[inputmode=decimal]').count(),0);
 assert.equal(await page.evaluate(()=>(window as unknown as {calls:unknown[]}).calls.length),3);
});

// B1: only the last failed action owns the retry, including failures during its pre-save.
for(const mode of ['remove-add','add-save','add-remove-presave','remove-add-success-save'] as const)test('MGT-170 B1 latest failed action: '+mode,{timeout:120000},async t=>{
 const {chromium}=await import('playwright');if(!existsSync(chromium.executablePath())&&!existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')){t.skip('No local Chromium or Chrome');return;}
 const {code,browser}=await mount();const page=await browser.newPage();t.after(()=>page.close());
 await page.route('**/*',route=>route.request().resourceType()==='document'?route.fulfill({contentType:'text/html',body:'<html><body><div id="root"></div></body></html>'}):route.abort());
 await page.goto('http://127.0.0.1/?scenario='+ (mode==='add-remove-presave'?'mgt170-two':'mgt170'));await page.addScriptTag({content:code});
 const root=page.locator('#root');
 const click=(name:string)=>root.getByRole('button',{name,exact:true}).first().click();
 const retry=root.getByRole('button',{name:R3MO_COPY.retry,exact:true});
 const refuse=async(action:string,reason:string)=>page.evaluate(({action,reason})=>{(window as unknown as {refusals:Record<string,string[]>}).refusals[action]=[reason];},{action,reason});
 const calls=()=>page.evaluate(()=>(window as unknown as {calls:Array<{action:string;form?:{op:string;requestId:string}}>}).calls);
 if(mode.startsWith('remove')){
  await refuse('edit','lost');await click(R3MO_COPY.removeItem);await retry.waitFor();
  if(mode==='remove-add')await refuse('addElectricity','lost');
  await click(R3MO_COPY.electricityAdd);
  if(mode==='remove-add'){await retry.waitFor();await retry.click();await root.getByText(R3MO_COPY.electricityAdded,{exact:true}).waitFor();assert.deepEqual((await calls()).map(c=>c.action),['edit','addElectricity','addElectricity']);return;}
  await root.getByText(R3MO_COPY.electricityAdded,{exact:true}).waitFor();
 }else{await refuse('addElectricity','lost');await click(R3MO_COPY.electricityAdd);await retry.waitFor();}
 if(mode==='add-remove-presave'){
  // Two saved items: removing the first must pre-save the dirty second.
  await root.locator('input[inputmode=decimal]').nth(1).fill('852');
  await refuse('saveDraft','lost');await click(R3MO_COPY.removeItem);await retry.waitFor();await retry.click();
  await root.locator('input[inputmode=decimal]').nth(1).waitFor({state:'detached'});
  assert.deepEqual((await calls()).slice(-3).map(c=>c.action),['saveDraft','saveDraft','edit']);return;
 }
 await root.locator('input[inputmode=decimal]').first().fill('777');
 await refuse('saveDraft','lost');await click(R3MO_COPY.draft);await retry.waitFor();await retry.click();
 await root.getByText(R3MO_COPY.draftSaved,{exact:true}).waitFor();
 assert.deepEqual((await calls()).slice(-2).map(c=>c.action),['saveDraft','saveDraft']);
});
for(const reason of ['lost','stale'] as const)test('MGT-170 C10 failed pre-save aborts add '+reason,{timeout:120000},async t=>{
 const {chromium}=await import('playwright');if(!existsSync(chromium.executablePath())&&!existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')){t.skip('No local Chromium or Chrome');return;}
 const {code,browser}=await mount();const page=await browser.newPage();t.after(()=>page.close());
 await page.route('**/*',route=>route.request().resourceType()==='document'?route.fulfill({contentType:'text/html',body:'<html><body><div id="root"></div></body></html>'}):route.abort());
 await page.goto('http://127.0.0.1/?scenario=mgt170');await page.addScriptTag({content:code});
 const root=page.locator('#root');await root.locator('input[inputmode=decimal]').fill('777');
 await page.evaluate(reason=>{(window as unknown as {refusals:Record<string,string[]>}).refusals.saveDraft=[reason];},reason);
 await root.getByRole('button',{name:R3MO_COPY.electricityAdd,exact:true}).click();
 await root.getByRole('button',{name:reason==='stale'?R3MO_COPY.latest:R3MO_COPY.retry,exact:true}).waitFor();
 assert.deepEqual(await page.evaluate(()=>(window as unknown as {calls:Array<{action:string}>}).calls.map(c=>c.action)),['saveDraft']);
});

test('MGT-170 B1 missing removal target refreshes rather than replaying any stale action',()=>{
 const seen:string[]=[];
 const handlers={add:()=>seen.push('add'),remove:()=>seen.push('remove'),run:()=>seen.push('run'),correction:()=>seen.push('correction'),refresh:()=>seen.push('refresh')};
 dispatchFailedAttempt({kind:'remove',lineId:id},editableLines(fixture),handlers);
 dispatchFailedAttempt({kind:'remove',lineId:id},[],handlers);
 dispatchFailedAttempt({kind:'add',registrationId:id},[],handlers);
 dispatchFailedAttempt({kind:'run',send:false},[],handlers);
 assert.deepEqual(seen,['remove','refresh','add','run']);
});
test('MGT-170 C10 correction removes and re-adds the linked line interactively',{timeout:120000},async t=>{
 const {chromium}=await import('playwright');if(!existsSync(chromium.executablePath())&&!existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')){t.skip('No local Chromium or Chrome');return;}
 const {code,browser}=await mount();const page=await browser.newPage();t.after(()=>page.close());
 await page.route('**/*',route=>route.request().resourceType()==='document'?route.fulfill({contentType:'text/html',body:'<html><body><div id="root"></div></body></html>'}):route.abort());
 await page.goto('http://127.0.0.1/?scenario=mgt170-correction');await page.addScriptTag({content:code});
 const root=page.locator('#root');const click=(name:string)=>root.getByRole('button',{name,exact:true}).click();
 await click(R3MO_COPY.correct);await root.getByText(R3MO_COPY.electricityAdded,{exact:true}).waitFor();
 await click(R3MO_COPY.removeItem);await root.getByRole('button',{name:R3MO_COPY.electricityAdd,exact:true}).waitFor();
 await click(R3MO_COPY.electricityAdd);await root.getByText(R3MO_COPY.electricityAdded,{exact:true}).waitFor();
 assert.equal(await root.locator('input[inputmode=decimal]').count(),1);
 assert.deepEqual(await page.evaluate(()=>(window as unknown as {calls:Array<{action:string;form:{op?:string}}>}).calls.map(c=>c.form.op??c.action)),['begin_correction','remove_line','addElectricity']);
});

for(const action of ['addElectricity','edit'] as const)for(const reason of ['stale','invalid'] as const)test('MGT-170 C10 '+action+' '+reason+' retains safe failure UI',{timeout:120000},async t=>{
 const {chromium}=await import('playwright');if(!existsSync(chromium.executablePath())&&!existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')){t.skip('No local Chromium or Chrome');return;}
 const {code,browser}=await mount();const page=await browser.newPage();t.after(()=>page.close());
 await page.route('**/*',route=>route.request().resourceType()==='document'?route.fulfill({contentType:'text/html',body:'<html><body><div id="root"></div></body></html>'}):route.abort());
 await page.goto('http://127.0.0.1/?scenario=mgt170');await page.addScriptTag({content:code});
 const root=page.locator('#root');
 await page.evaluate(({action,reason})=>{(window as unknown as {refusals:Record<string,string[]>}).refusals[action]=[reason];},{action,reason});
 await root.getByRole('button',{name:action==='edit'?R3MO_COPY.removeItem:R3MO_COPY.electricityAdd,exact:true}).click();
 const retry=root.getByRole('button',{name:R3MO_COPY.retry,exact:true});
 await retry.waitFor();assert.equal(await retry.isEnabled(),reason!=='stale');
 assert.equal(await root.locator('input[inputmode=decimal]').count(),1);
 if(reason==='stale')await root.getByRole('button',{name:R3MO_COPY.latest,exact:true}).waitFor();
 else{
  await retry.click();
  if(action==='edit')await root.locator('input[inputmode=decimal]').waitFor({state:'detached'});
  else await root.getByText(R3MO_COPY.electricityAdded,{exact:true}).waitFor();
 }
});

// MGT-170-AC8 (Design 2026-12-24): what was registered isn't this tenant's part any more, so staff enter it or correct the registration.
const WHOLE='整段期間 NT$861・210 度 × NT$4.1', BY_METER=R3MO_COPY.electricityOtherMeter,
 BY_DAYS=R3MO_COPY.electricityOtherDays, DONE='已新增電費扣款，金額為人工填寫。',
 UNSPECIFIED='另有未指定期間的電費扣款，請確認是否已包含上列期間。', LOCKED='結算已送出，請按「更正」加入扣款。';
const period=(n:number,more:Partial<NonNullable<R3moView['postLeaseElectricity']>[number]>={})=>({registrationId:`10000000-0000-4000-8000-00000000020${n}`,periodStart:`2026-1${n}-01`,periodEnd:`2026-1${n}-20`,amountMinor:'861',currency:'TWD',kwh:'210',rateMinor:'4.1',shared:false,state:'unbilled' as const,byHand:true as const,...more});
const typed={...fixture.lines[0],lineId:'10000000-0000-4000-8000-000000000300',category:'電費',amountMinor:'420'};
const page8=(view:Partial<R3moView>)=>{const runtime=globalThis as typeof globalThis & {React?:typeof React},previous=runtime.React;runtime.React=React;
 try{return renderToStaticMarkup(<SettlementEditor leaseId={id} address="A" tenant="Tenant" owner={null} initial={{state:'ready',view:{...fixture,...view}}}/>);}finally{runtime.React=previous;}};
const count=(html:string,text:string)=>html.split(text).length-1;
test('MGT-170-AC8 row: the whole amount, the reason for its kind, one button; done says so and has none',()=>{
 const meter=page8({postLeaseElectricity:[period(1)]});
 for(const text of [WHOLE,BY_METER,'>新增電費扣款</button>','未列帳'])assert.ok(meter.includes(text),text);
 for(const text of [BY_DAYS,DONE,'從押金扣'])assert.ok(!meter.includes(text),text);
 const days=page8({postLeaseElectricity:[period(1,{shared:true,kwh:null,rateMinor:null,nextLease:'signed'})]});
 assert.ok(days.includes(BY_DAYS)&&days.includes('整段期間 NT$861・分攤')&&!days.includes(BY_METER));
 const linked=page8({postLeaseElectricity:[period(1,{state:'added'})],lines:[{...typed,sourceElectricityRegistrationId:period(1).registrationId}]});
 assert.ok(linked.includes(DONE));for(const text of [BY_METER,'新增電費扣款</button>','未列帳','已加入扣款'])assert.ok(!linked.includes(text),text);
 assert.ok(linked.includes('整段期間的電費為 NT$861，請只填寫這位租客的部分。'));assert.ok(!linked.includes('此金額高於'));
 const above=page8({postLeaseElectricity:[period(1,{state:'added'})],lines:[{...typed,amountMinor:'862',sourceElectricityRegistrationId:period(1).registrationId}]});
 assert.ok(above.includes('此金額高於整段期間的電費 NT$861，請確認是否正確。'));
 const reader=page8({postLeaseElectricity:[period(1)],canEditTerms:false});assert.ok(reader.includes(BY_METER)&&!reader.includes('新增電費扣款</button>'));
});
test('MGT-170-AC8 why by hand: 更正 first with its link, another part already settled, a role that may not correct, not signed yet, and every other case',()=>{
 const run='10000000-0000-4000-8000-000000000400',LINK='更正電費登記</a>',ADD='>新增電費扣款</button>',OPENING='登記電費後，搬離日或租約有變更，',OTHER=BY_DAYS.slice(0,BY_DAYS.indexOf('，')+1);
 const one=(html:string,text:string,link=false)=>{assert.equal(count(html,OPENING)+count(html,OTHER),1);assert.ok(html.includes(text),text);assert.equal(html.includes(LINK),link);assert.doesNotMatch(html,/下一份租約在這段期間內開始|租客在這段期間內搬離/);};
 const changed={daysChanged:true as const,runId:run};
 const first=page8({postLeaseElectricity:[period(1,{...changed,nextLease:'signed'})]});one(first,R3MO_COPY.electricityCorrect,true);
 assert.ok(first.includes(`href="/m/rent/utilities?run=${run}"`)&&first.includes(ADD)&&first.includes(WHOLE));
 // The last tenant of a period, and one whose next lease isn't signed: the days changed, so 更正 comes first too.
 for(const more of [{},{nextLease:'unsigned' as const,nextLeaseStart:'2026-11-26',space:'301'}])one(page8({postLeaseElectricity:[period(1,{...changed,...more})]}),R3MO_COPY.electricityCorrect,true);
 one(page8({postLeaseElectricity:[period(1,{daysChanged:true,otherSettled:true})]}),R3MO_COPY.electricitySettledMeter);
 one(page8({postLeaseElectricity:[period(1,changed)],canEditTerms:false}),R3MO_COPY.electricityAskMeter);
 one(page8({postLeaseElectricity:[period(1,{nextLease:'signed',runId:run})]}),BY_METER);
 one(page8({postLeaseElectricity:[period(1,{...changed,nextLease:'signed',shared:true})]}),BY_DAYS);
 const unsigned=page8({postLeaseElectricity:[period(1,{nextLease:'unsigned',nextLeaseStart:'2026-11-26',space:'301',runId:run})]});
 assert.ok(unsigned.includes('301自 11/26 起的租約尚未完成簽署，因此這位租客的金額包含 11/26 至 11/20 的電費。')&&unsigned.includes(ADD)&&unsigned.includes(WHOLE)&&!unsigned.includes(LINK)&&!unsigned.includes(OPENING)&&!unsigned.includes(OTHER));
});
test('MGT-170-AC8 a registration with a share of this tenant says 「已登記」, beside the field and in the warning too',()=>{
 const own=page8({postLeaseElectricity:[period(1,{ownShare:true,daysChanged:true})]});assert.ok(own.includes('已登記 NT$861・210 度 × NT$4.1')&&!own.includes('整段期間'));
 const line=(amountMinor:string)=>page8({postLeaseElectricity:[period(1,{ownShare:true,daysChanged:true,state:'added'})],lines:[{...typed,amountMinor,sourceElectricityRegistrationId:period(1).registrationId}]});
 assert.ok(line('420').includes('已登記的電費為 NT$861，請填寫這位租客應付的部分。')&&line('420').includes('其餘 NT$441 不會自動向租客收取。'));
 assert.ok(line('900').includes('此金額高於已登記的電費 NT$861，請確認是否正確。')&&!line('900').includes('整段期間'));
});
test('MGT-170-AC8 a line taken with 「從押金扣」: the days changed afterwards, corrected since, or nothing left; the link only while 更正 is possible',()=>{
 const run='10000000-0000-4000-8000-000000000400',LINK='更正電費登記</a>',now=period(1).registrationId,old='10000000-0000-4000-8000-000000000299';
 const line=(source:string,amountMinor='800')=>({...typed,amountMinor,sourceElectricityRegistrationId:source});
 const F='登記電費後，搬離日或租約有變更，因此此份結算的電費扣款（11/1–11/20，NT$800）需要重新計算。',D='電費登記已更正，此份結算仍有更正前的電費扣款（11/1–11/20，NT$800）。';
 const changed=(more:Partial<ReturnType<typeof period>>&Record<string,unknown>,view:Partial<R3moView>={})=>page8({postLeaseElectricity:[period(1,{amountMinor:'800',ownShare:true,daysChanged:true,...more})],lines:[line(now)],...view});
 const first=changed({runId:run});assert.equal(count(first,`${F}請先更正此筆電費登記：度數和金額正確時無需修改，按「試算」和「確認登記電費」即可。`),1);assert.equal(count(first,LINK),2);
 const settled=changed({otherSettled:true});assert.equal(count(settled,`${F}請先移除此筆扣款，再按「新增電費扣款」填寫金額。`),1);assert.equal(count(settled,LINK),0);
 const replaced={lineId:typed.lineId,byHand:false,periodStart:'2026-11-01',periodEnd:'2026-11-20'};
 const press=page8({postLeaseElectricity:[period(1,{byHand:undefined,amountMinor:'720',replaced})],lines:[line(old)]});assert.equal(count(press,`${D}請先移除此筆扣款，再按「從押金扣」加入更正後的 NT$720。`),1);
 assert.equal(count(page8({postLeaseElectricity:[period(1,{replaced})],lines:[line(old)]}),`${D}請先移除此筆扣款，再按「新增電費扣款」重新填寫金額。`),1);
 for(const [byHand,start] of [[false,D],[true,'電費登記已更正，此份結算仍有人工填寫的電費扣款（11/1–11/20，NT$800）。']] as const)
  assert.equal(count(page8({postLeaseElectricity:[],replacedElectricity:[{...replaced,byHand}],lines:[line(old)]}),`${start}請移除此筆扣款。`),1);
 // Added by hand: never held back because the days changed.
 assert.equal(count(changed({runId:run,state:'added'}),'需要重新計算'),0);
});
test('MGT-208 平均分攤 worked out from the days: 「更正電費登記」 where it runs past the last day, and who has not signed yet',()=>{
 const run='10000000-0000-4000-8000-000000000400',LINK='更正電費登記</a>',row=(more:Parameters<typeof period>[1])=>page8({postLeaseElectricity:[period(1,{shared:true,byDays:true,daysChanged:true,ownShare:true,runId:run,...more})]});
 for(const more of [{},{nextLease:'signed' as const},{nextLease:'unsigned' as const,nextLeaseStart:'2026-11-26',space:'301'}]){const html=row(more);
  for(const text of [R3MO_COPY.electricityCorrect,LINK,`href="/m/rent/utilities?run=${run}"`,'>新增電費扣款</button>'])assert.ok(html.includes(text),text);assert.ok(!html.includes('從押金扣'));}
 // Another tenant's billed part would change; registered before the days counted; held by a sent settlement: by hand, and the row says why.
 for(const [more,text] of [[{otherSettled:true,runId:undefined},R3MO_COPY.electricitySettledDays],[{byDays:undefined},R3MO_COPY.electricityOtherDays],[{runId:undefined},R3MO_COPY.electricityOtherDays]] as const){
  const html=row(more);assert.ok(html.includes(text)&&!html.includes(LINK)&&html.includes('>新增電費扣款</button>'),text);}
 const own=row({byHand:undefined,unsignedNext:{start:'2026-11-21',end:'2026-11-30',space:'301'}});
 assert.ok(own.includes('301自 11/21 起的租約尚未完成簽署，因此 11/21 至 11/30 的電費暫由屋主負擔。如要向該租客收取，請於簽署完成後更正電費登記。')&&own.includes('從押金扣')&&!own.includes(LINK));
 assert.ok(!row({byHand:undefined}).includes('尚未完成簽署'));
});
test('MGT-170-AC8 an amount entered by hand before the registration was corrected is named at its line',()=>{
 const line={...typed,amountMinor:'600',sourceElectricityRegistrationId:'10000000-0000-4000-8000-000000000299'};
 const replaced={lineId:line.lineId,byHand:true,periodStart:'2026-11-01',periodEnd:'2026-11-20'},own=period(1,{byHand:undefined,amountMinor:'718',replaced});
 const TEXT='電費登記已更正，此份結算仍有人工填寫的電費扣款（11/1–11/20，NT$600）。請先移除此筆扣款，再按「從押金扣」加入分攤後的 NT$718。';
 assert.equal(count(page8({postLeaseElectricity:[own],lines:[line]}),TEXT),1);
 assert.equal(count(page8({postLeaseElectricity:[own]}),TEXT),0);
});
test('MGT-170-AC8 the sentence names the button the period has now: by hand while the next lease waits for signatures, one press once it is signed',()=>{
 const line={...typed,amountMinor:'600',sourceElectricityRegistrationId:'10000000-0000-4000-8000-000000000299'},replaced={lineId:line.lineId,byHand:true,periodStart:'2026-11-01',periodEnd:'2026-11-20'};
 const start='電費登記已更正，此份結算仍有人工填寫的電費扣款（11/1–11/20，NT$600）。請先移除此筆扣款，再按',HAND=`${start}「新增電費扣款」重新填寫金額。`,PRESS=`${start}「從押金扣」加入分攤後的 NT$718。`;
 const waiting=page8({postLeaseElectricity:[period(1,{nextLease:'unsigned',nextLeaseStart:'2026-11-16',space:'301',replaced})],lines:[line]});
 assert.deepEqual([count(waiting,HAND),count(waiting,PRESS),count(waiting,'>新增電費扣款</button>'),count(waiting,'>從押金扣</button>')],[1,0,1,0]);
 const signed=page8({postLeaseElectricity:[period(1,{byHand:undefined,amountMinor:'718',replaced})],lines:[line]});
 assert.deepEqual([count(signed,HAND),count(signed,PRESS),count(signed,'>新增電費扣款</button>'),count(signed,'>從押金扣</button>')],[0,1,0,1]);
});
test('MGT-170-AC8 below the field: the rest of a part, also on a row that takes the tenant\'s own share; the warning only by hand',()=>{
 const rest=(amountMinor:string,row:Partial<Parameters<typeof period>[1]>={})=>page8({postLeaseElectricity:[period(1,{state:'added',...row})],lines:[{...typed,amountMinor,sourceElectricityRegistrationId:period(1).registrationId}]});
 assert.ok(rest('420').includes('其餘 NT$441 不會自動向租客收取。'));
 for(const amountMinor of ['861','900'])assert.ok(!rest(amountMinor).includes('其餘 NT$'),amountMinor);
 for(const amountMinor of ['420','861','900']){const own=rest(amountMinor,{byHand:undefined});assert.equal(own.includes('其餘 NT$441 不會自動向租客收取。'),amountMinor==='420');for(const text of ['此金額高於','請只填寫'])assert.ok(!own.includes(text),amountMinor+text);}
});
test('MGT-170-AC8 a typed 電費 line without a period, one period listed: it is its deduction',()=>{
 const html=page8({postLeaseElectricity:[period(1)],lines:[typed]});
 assert.ok(html.includes(DONE));assert.ok(!html.includes('新增電費扣款</button>')&&!html.includes(UNSPECIFIED)&&!html.includes(BY_METER));
});
test('MGT-170-AC8 a typed 電費 line without a period, two listed: every open one keeps its button, one sentence below',()=>{
 const html=page8({postLeaseElectricity:[period(1),period(2)],lines:[typed]});
 assert.equal(count(html,'新增電費扣款</button>'),2);assert.equal(count(html,UNSPECIFIED),1);assert.ok(!html.includes(DONE));
 assert.ok(html.indexOf(UNSPECIFIED)>html.lastIndexOf('新增電費扣款</button>'));
});
test('MGT-170-AC8 a period with 「從押金扣」 counts as listed, and keeps its button beside a typed line',()=>{
 const html=page8({postLeaseElectricity:[period(1),period(2,{byHand:undefined})],lines:[typed]});
 assert.equal(count(html,'新增電費扣款</button>'),1);assert.equal(count(html,'>從押金扣</button>'),1);assert.equal(count(html,UNSPECIFIED),1);
 const alone=page8({postLeaseElectricity:[period(1,{byHand:undefined})],lines:[typed]});
 assert.equal(count(alone,'>從押金扣</button>'),1);assert.ok(!alone.includes(UNSPECIFIED));
});
test('MGT-170-AC8 the sentence goes when no period is open or the typed line is gone, and never stops the sending',()=>{
 const link=(n:number)=>({...typed,lineId:`10000000-0000-4000-8000-00000000030${n}`,sourceElectricityRegistrationId:period(n).registrationId});
 assert.ok(!page8({postLeaseElectricity:[period(1,{state:'added'}),period(2,{state:'added'})],lines:[typed,link(1),link(2)]}).includes(UNSPECIFIED));
 assert.ok(!page8({postLeaseElectricity:[period(1),period(2)]}).includes(UNSPECIFIED));
 const html=page8({postLeaseElectricity:[period(1),period(2)],lines:[typed]});
 assert.match(html,new RegExp(`<button class="r3mo-primary" type="button">${R3MO_COPY.sendAction}</button>`));
});
test('MGT-170-AC8 after sending an open period says to press 「更正」, a part names its amount',()=>{
 const sent=page8({draftVersion:null,sentVersion:1,postLeaseElectricity:[period(1,{state:'sent_locked'})]});
 assert.equal(count(sent,LOCKED),1);assert.ok(sent.includes(BY_METER)&&!sent.includes('新增電費扣款</button>'));
 const part=page8({draftVersion:null,sentVersion:1,postLeaseElectricity:[period(1,{state:'deducted',deductedMinor:'420'})]});
 assert.ok(part.includes('已用押金扣抵 NT$420')&&part.includes(DONE));
});
test('MGT-170-AC8 mounted: add by hand, empty amount refused, warning, tick for exactly this amount, removed again',{timeout:120000},async t=>{
 const m=await mounted(t,'mgt170-hand');if(!m)return;
 const {root}=m,amount=()=>root.locator('input[inputmode=decimal]').nth(1),above='此金額高於整段期間的電費 NT$861，請確認是否正確。';
 const dialog=root.getByRole('dialog'),tick=dialog.getByRole('checkbox',{name:'我已確認電費扣款金額'}),send=dialog.getByRole('button',{name:R3MO_COPY.send,exact:true});
 await m.click('新增電費扣款');assert.equal(await amount().inputValue(),'');
 assert.equal(await root.getByRole('button',{name:'新增電費扣款',exact:true}).count(),0,'one line for one period');
 await root.getByText(BY_METER,{exact:true}).waitFor();await root.getByText('整段期間的電費為 NT$861，請只填寫這位租客的部分。',{exact:true}).waitFor();
 await m.click(R3MO_COPY.draft);await root.getByText('請填金額。').waitFor();assert.deepEqual(await m.calls(),[]);
 await m.click(R3MO_COPY.sendAction);assert.equal(await dialog.count(),0);
 await amount().fill('600');await root.getByText('其餘 NT$261 不會自動向租客收取。',{exact:true}).waitFor();
 await amount().fill('900');await root.getByText(above,{exact:true}).waitFor();assert.equal(await root.getByText('不會自動向租客收取').count(),0);
 await m.click(R3MO_COPY.draft);await root.getByText(DONE,{exact:true}).waitFor();
 const saved=(await m.calls())[0] as unknown as {lines:{form:Record<string,unknown>}[]};
 assert.deepEqual(['category','amountMinor','note','registrationId'].map(k=>saved.lines[0].form[k]),['電費','900','12/1–12/20','10000000-0000-4000-8000-000000000123']);
 await m.click(R3MO_COPY.sendAction);await dialog.getByText(above,{exact:true}).waitFor();assert.equal(await tick.isChecked(),false);assert.equal(await send.isEnabled(),false);
 await tick.check();assert.equal(await send.isEnabled(),true);await dialog.getByRole('button',{name:'取消',exact:true}).click();
 await amount().fill('950');await m.click(R3MO_COPY.sendAction);assert.equal(await tick.isChecked(),false,'a changed amount clears the tick');
 await tick.check();await dialog.getByRole('button',{name:'取消',exact:true}).click();
 // Removed: the reason and the button are back.
 await root.getByRole('button',{name:R3MO_COPY.removeItem,exact:true}).nth(1).click();
 await root.getByRole('button',{name:'新增電費扣款',exact:true}).waitFor();await root.getByText(BY_METER,{exact:true}).waitFor();
});
test('MGT-170-AC8 mounted: an amount by hand from before 更正 is named at once and again when sending; nothing is sent until it is removed',{timeout:120000},async t=>{
 const m=await mounted(t,'mgt170-replaced');if(!m)return;
 const text='電費登記已更正，此份結算仍有人工填寫的電費扣款（12/1–12/20，NT$600）。請先移除此筆扣款，再按「從押金扣」加入分攤後的 NT$861。',said=m.root.getByText(text,{exact:true});
 await said.waitFor();assert.equal(await said.count(),1);
 await m.click(R3MO_COPY.sendAction);await m.root.getByRole('alert').filter({hasText:text}).waitFor();
 assert.equal(await m.root.getByRole('dialog').count(),0);assert.deepEqual((await m.calls()).filter(c=>c.action==='send'),[]);
 await m.root.getByRole('button',{name:R3MO_COPY.removeItem,exact:true}).first().click();await said.first().waitFor({state:'detached'});
 await m.root.getByRole('button',{name:R3MO_COPY.electricityAdd,exact:true}).waitFor();
});
test('MGT-170-AC8 mounted: after 更正 a period still entered by hand says to remove the earlier line, when adding and when sending; then it is entered again and sent',{timeout:120000},async t=>{
 const m=await mounted(t,'mgt170-replaced-hand');if(!m)return;
 const text='電費登記已更正，此份結算仍有人工填寫的電費扣款（12/1–12/20，NT$600）。請先移除此筆扣款，再按「新增電費扣款」重新填寫金額。',said=m.root.getByText(text,{exact:true}),alert=m.root.getByRole('alert').filter({hasText:text}),fields=m.root.locator('input[inputmode=decimal]');
 await said.waitFor();assert.equal(await said.count(),1);const before=await fields.count();
 await m.click('新增電費扣款');await alert.waitFor();assert.equal(await fields.count(),before);
 await m.click(R3MO_COPY.sendAction);await alert.waitFor();assert.equal(await m.root.getByRole('dialog').count(),0);
 assert.deepEqual((await m.calls()).filter(c=>c.action==='send'||c.action==='saveDraft'),[]);
 await m.root.getByRole('button',{name:R3MO_COPY.removeItem,exact:true}).first().click();await said.first().waitFor({state:'detached'});
 await m.click('新增電費扣款');await fields.last().fill('600');await m.click(R3MO_COPY.sendAction);
 await m.root.getByRole('dialog').getByRole('button',{name:R3MO_COPY.send,exact:true}).click();await m.root.getByText('系統不會另外通知，請自行告知租客和屋主。').waitFor();
 assert.equal((await m.calls()).filter(c=>c.action==='send').length,1);
});
test('MGT-170-AC8 mounted: a line taken with one press, then the day changed: not sent until it is removed and entered by hand',{timeout:120000},async t=>{
 const m=await mounted(t,'mgt170-changed');if(!m)return;
 const text='登記電費後，搬離日或租約有變更，因此此份結算的電費扣款（12/1–12/20，NT$861）需要重新計算。請先移除此筆扣款，再按「新增電費扣款」填寫金額。';
 await m.root.getByText(text,{exact:true}).waitFor();await m.click(R3MO_COPY.sendAction);await m.root.getByRole('alert').filter({hasText:text}).waitFor();
 assert.equal(await m.root.getByRole('dialog').count(),0);assert.deepEqual((await m.calls()).filter(c=>c.action==='send'),[]);
 await m.root.getByRole('button',{name:R3MO_COPY.removeItem,exact:true}).first().click();await m.root.getByText(text,{exact:true}).first().waitFor({state:'detached'});
 await m.click('新增電費扣款');await m.root.locator('input[inputmode=decimal]').last().fill('600');await m.click(R3MO_COPY.sendAction);
 await m.root.getByRole('dialog').getByRole('button',{name:R3MO_COPY.send,exact:true}).click();await m.root.getByText('系統不會另外通知，請自行告知租客和屋主。').waitFor();
 assert.equal((await m.calls()).filter(c=>c.action==='send').length,1);
});
test('MGT-170-AC8 mounted: the confirmed amount goes with the sending; up to the registered amount nothing is asked',{timeout:120000},async t=>{
 for(const value of ['900','861','600']){
  const m=await mounted(t,'mgt170-hand');if(!m)return;const dialog=m.root.getByRole('dialog');
  await m.click('新增電費扣款');await m.root.locator('input[inputmode=decimal]').nth(1).fill(value);await m.click(R3MO_COPY.sendAction);
  assert.equal(await dialog.getByRole('checkbox').count(),value==='900'?1:0);assert.equal(await dialog.getByText('不會自動向租客收取').count(),0);
  if(value==='900')await dialog.getByRole('checkbox').check();
  await dialog.getByRole('button',{name:R3MO_COPY.send,exact:true}).click();await m.root.getByText('系統不會另外通知，請自行告知租客和屋主。').waitFor();
  const sent=(await m.calls()).find(c=>c.action==='send') as unknown as {electricityChecked?:{lineId:string;amountMinor:string}[]};
  assert.deepEqual(sent.electricityChecked?.map(x=>x.amountMinor),value==='900'?['900']:undefined);
  if(value==='900')assert.match(sent.electricityChecked![0].lineId,/^[0-9a-f-]{36}$/);
 }
});
