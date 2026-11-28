import test,{after} from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { validateLines, editableLines, mergeLatest, type R3moView } from '../lib/r3mo-ui';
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
const source=`import React from 'react'; import {createRoot} from 'react-dom/client'; import {SettlementEditor} from './src/components/v3/settlement-r3mo/editor';
const fixture=${JSON.stringify(fixture)};
window.calls=[];window.response='success';
window.fetch=async (url,init)=>{if(init?.method==='POST'){const command=JSON.parse(init.body);window.calls.push(command);if(command.action==='saveDraft'){const rows=command.lines.map((l,i)=>({clientId:l.clientId,result:window.response==='stale'?{ok:false,reason:'stale'}:window.response==='partial'&&i===1?{ok:false,reason:'failed'}:{ok:true,lineId:l.form.lineId??crypto.randomUUID(),settlementId:fixture.settlementId,revision:'2'}}));return Response.json({ok:window.response==='success',revision:'2',rows});}if(command.action==='send')return Response.json({ok:true});}return Response.json({state:'ready',view:fixture});};
createRoot(document.getElementById('root')).render(<SettlementEditor leaseId={fixture.settlementId} address="信義路 2 樓" tenant="林小美" owner="張先生" initial={{state:'ready',view:fixture}}/>);`;
let shared:Promise<{code:string;browser:Awaited<ReturnType<typeof launchListBrowser>>}>|undefined;
const mount=()=>shared??=(async()=>{const {build}=await import('esbuild');const bundle=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:'tsx'},bundle:true,write:false,platform:'browser',jsx:'automatic',banner:{js:'var process = { env: { NODE_ENV: "test" } };'},define:{'process.env.NODE_ENV':'"test"'}});return {code:bundle.outputFiles[0].text,browser:await launchListBrowser()};})();
after(async()=>{if(shared)await (await shared).browser.close();});
for(const mode of ['validation','partial','conflict','send'] as const)test(`MGT-168 mounted ${mode}`,{timeout:120000},async t=>{
 const {chromium}=await import('playwright');if(!existsSync(chromium.executablePath())&&!existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')){t.skip('No local Chromium or Chrome');return;}
 const {code,browser}=await mount();const page=await browser.newPage();t.after(()=>page.close());
 await page.route('**/*',route=>route.request().url()==='http://127.0.0.1/'?route.fulfill({contentType:'text/html',body:'<html><body><div id="root"></div></body></html>'}):route.abort());await page.goto('http://127.0.0.1/');await page.addScriptTag({content:code});
 const root=page.locator('#root');await root.getByRole('heading',{name:'退租結算・林小美'}).waitFor();const click=(name:string)=>root.getByRole('button',{name,exact:true}).click();const inputs=root.locator('input');
 const calls=()=>page.evaluate(()=> (window as unknown as {calls:unknown[]}).calls);
 if(mode==='validation'){await inputs.nth(0).fill('');await inputs.nth(1).fill('0');await inputs.nth(1).press('Enter');assert.deepEqual(await calls(),[]);await click('先存草稿');await root.getByText('還有欄位要修正。').waitFor();assert.equal(await inputs.nth(1).inputValue(),'0');assert.deepEqual(await calls(),[]);}
 if(mode==='partial'){await page.evaluate(()=>{(window as unknown as {response:string}).response='partial';});await inputs.nth(1).fill('300');await click('＋ 新增扣款');await inputs.nth(2).fill('鑰匙');await inputs.nth(3).fill('500');await click('先存草稿');await root.getByText('此項沒有存成功，請再試一次。').waitFor();assert.equal(await inputs.nth(3).inputValue(),'500');assert.equal((await calls()).length,1);}
 if(mode==='conflict'){await page.evaluate(()=>{(window as unknown as {response:string}).response='stale';});await inputs.nth(1).fill('600');await click('先存草稿');await root.getByRole('button',{name:'查看最新內容'}).waitFor();await click('送出給租客和屋主');assert.equal(await root.getByRole('dialog').count(),0);assert.equal((await calls()).length,1);assert.equal(await inputs.nth(1).inputValue(),'600');}
 if(mode==='send'){await inputs.nth(1).fill('1500');await root.getByText('租客應補').waitFor();await click('送出給租客和屋主');await root.getByRole('dialog').waitFor();assert.deepEqual(await calls(),[]);await click('取消');assert.deepEqual(await calls(),[]);await click('送出給租客和屋主');await click('送出');await root.getByText('已送出給租客和屋主').waitFor();assert.equal((await calls()).length,2);}
});
