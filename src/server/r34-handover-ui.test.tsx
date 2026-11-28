import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { HandoverScheduleEditor } from '../components/v3/handover-schedule/editor';
import { scheduleState, scheduleDate, definitiveScheduleReply, scheduleNotFound, type ScheduleView } from '../lib/handover-schedule-ui';
import { withoutR34HandoverEdits, R34_HANDOVER_EDITS } from './r34-handover-reviewed-edits';
import { launchListBrowser } from './b131-render-fixtures';
const leaseId='10000000-0000-4000-8000-000000000001';
const view:ScheduleView={current:null,expectedRevision:0,contextFingerprint:'fp',intentRevision:2,noticeRevision:3,canWrite:true};
const current={scheduled_on:'2026-12-01',scheduled_time:'14:00:00',note:'note'};
const props={leaseId,locale:'zh-TW' as const,calendar:'gregorian' as const};

test('MGT-131-AC9 SSR unset/set/date-only/accountant/loading/error/OFF states and calendar-aware civil dates',()=>{
 const render=(initial:Parameters<typeof HandoverScheduleEditor>[0]['initial'])=>renderToStaticMarkup(<HandoverScheduleEditor {...props} initial={initial}/>);
 assert.match(render({state:'ready',view}),/排定點交時間/);
 assert.match(render({state:'ready',view:{...view,current}}),/點交時間：12\/1 14:00/);
 assert.match(render({state:'ready',view:{...view,current:{...current,scheduled_time:null}}}),/點交時間：12\/1<\/span>/);
 const accountant=render({state:'ready',view:{...view,current,canWrite:false}});
 assert.doesNotMatch(accountant,/>修改<|>儲存<|class="r34-text">排定點交時間/);
 assert.match(render({state:'loading'}),/aria-busy="true"/);
 assert.match(render({state:'error'}),/目前無法載入，請再試一次。/);
 assert.match(render({state:'denied'}),/你目前的角色無法查看此頁/);
 assert.equal(render({state:'off'}),'');
 assert.equal(scheduleDate({...current,scheduled_time:null},'zh-TW','gregorian'),'12/1');
 assert.match(scheduleDate(current,'zh-TW','roc'),/115/);
 assert.deepEqual(scheduleState({status:'ready'}),{state:'error'});
 assert.deepEqual(scheduleState({status:'ready',...view}),{state:'ready',view});
});

test('MGT-131-AC9 exact-once host edits restore frozen 0247ca58, rejecting duplicates and omissions',()=>{
 const source=readFileSync('src/components/handover-page.tsx','utf8');
 const base=execFileSync('git',['show','0247ca58:src/components/handover-page.tsx'],{encoding:'utf8'});
 assert.equal(withoutR34HandoverEdits(source),base);
 for(const [,added] of R34_HANDOVER_EDITS){
  assert.throws(()=>withoutR34HandoverEdits(source.replace(added,'')),/exactly once/);
  assert.throws(()=>withoutR34HandoverEdits(source+added),/exactly once/);
 }
});

const requireHere=createRequire(import.meta.url);
function compile(source:string,mocks:Record<string,unknown>){
 const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,jsx:ts.JsxEmit.ReactJSX}}).outputText;
 const exports:Record<string,unknown>={};
 new Function('require','exports',code)((name:string)=>name in mocks?mocks[name]:requireHere(name),exports);
 return exports;
}
test('MGT-131-AC9 host OFF markup matches frozen page; admitted accountant reads only schedule, staff only move_out',async()=>{
 const source=readFileSync('src/components/handover-page.tsx','utf8');
 const base=withoutR34HandoverEdits(source);
 for(const on of [false,true])for(const role of ['admin','manager','accountant','maintenance']){
  let legacy=0;
  const noop=()=>null;
  const mocks={
   '@/i18n/lanes/brand-v3-handover-schedule':{SCHEDULE_UI_COPY:{evidenceSave:'儲存點交紀錄'}},
   '@/components/v3/handover-schedule/entry':{HandoverScheduleEntry:async()=>on&&role!=='maintenance'?<span data-schedule="">schedule</span>:null},
   '@/components/v3/settlement-r3mo/entry':{SettlementEntry:noop},
   'node:crypto':{randomUUID:()=>leaseId},
   '@/i18n/handover':{handoverCopy:()=>({title:'點交',out:'退租',in:'入住',empty:'empty',versions:'versions'})},
   '@/server/handover':{readHandover:async()=>{legacy++;return {versions:[],attachments:[],replies:[],intents:[]};}},
   './handover-upload':{HandoverDiscard:noop,HandoverForm:({saveLabel}:{saveLabel?:string})=><button>{saveLabel??"發布版本"}</button>,HandoverUpload:noop},
   './handover-comparison':{HandoverComparison:noop},
  };
  const render=async(text:string)=>renderToStaticMarkup(await (compile(text,mocks).HandoverPage as (p:unknown)=>Promise<React.ReactNode>)({session:{kind:'staff',role,locale:'zh-TW'},leaseId}));
  const html=await render(source);
  if(!on||role==='maintenance')assert.equal(html,await render(base));
  else {
   assert.equal((html.match(/data-schedule/g)??[]).length,1);
   assert.match(html,/<section[^>]*aria-label="退租"[^>]*>.*data-schedule/);
   assert.equal(legacy,role==='accountant'?0:1);
   if(role!=='accountant')assert.equal((html.match(/儲存點交紀錄/g)??[]).length,1);
  }
 }
});

// Mounted actual component, real React/dialog/focus and bundled CSS; only server transport is stubbed.
const source=`import React from 'react';import {createRoot} from 'react-dom/client';import {HandoverScheduleEditor} from './src/components/v3/handover-schedule/editor';
window.calls=[];window.responses=[];window.reads=0;window.readFails=false;window.view=${JSON.stringify(view)};
const scenario=new URL(location.href).searchParams.get('scenario');
if(scenario==='accountant'){window.view.canWrite=false;window.view.current=${JSON.stringify(current)};}
if(scenario==='date-only')window.view.current={...${JSON.stringify(current)},scheduled_time:null};
function Mounted(){React.useEffect(()=>{window.mounted=true;},[]);return <HandoverScheduleEditor leaseId="${leaseId}" locale="zh-TW" calendar="gregorian" initial={scenario==='off'?{state:'off'}:scenario==='error'?{state:'error'}:{state:'ready',view:window.view}}/>;}createRoot(document.getElementById('root')).render(<Mounted/>);`;
const transport=`export async function readHandoverScheduleAction(){window.reads++;if(window.readFails)throw Error('read');return {status:'ready',...window.view};}
export async function saveHandoverScheduleAction(input){window.calls.push(structuredClone(input));const response=window.responses.shift();
if(response==='lost')throw Error('lost reply');if(response)return response;
window.view={...window.view,expectedRevision:window.view.expectedRevision+1,current:{scheduled_on:input.date,scheduled_time:input.time||null,note:input.note}};
return {status:'saved',revision:window.view.expectedRevision};}`;
let shared:Promise<{code:string;browser:Awaited<ReturnType<typeof launchListBrowser>>}>|undefined;
let bundled:Promise<string>|undefined;
const bundle=()=>bundled??=(async()=>{
 const {build}=await import('esbuild');
 const result=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:'tsx'},bundle:true,write:false,platform:'browser',jsx:'automatic',define:{'process.env.NODE_ENV':'"test"'},banner:{js:'var process={env:{NODE_ENV:"test"}};'},plugins:[{name:'server-transport',setup(b){b.onLoad({filter:/r34-handover-schedule-actions\.ts$/},()=>({contents:transport,loader:'ts'}));}}]});
 return result.outputFiles[0].text;
})();
const mount=()=>shared??=(async()=>({code:await bundle(),browser:await launchListBrowser()}))();
test('MGT-131-AC9 browser bundle compiles without server database code',async()=>{const code=await bundle();assert.match(code,/r34-sheet/);assert.doesNotMatch(code,/r34_save_handover_schedule|SELECT app\.r34_admission/);});
after(async()=>{if(shared){const mounted=await shared.catch(()=>null);await mounted?.browser.close();}});
type BrowserState={mounted:boolean;calls:Array<{requestId:string;expectedRevision:number;date:string;time:string;note:string}>;responses:unknown[];reads:number;readFails:boolean;view:ScheduleView};
for(const mode of ['flow','phone','accountant','date-only','stale','generic-stale','lost','unknown','malformed','invalid','cancel','off','error'] as const)
test(`MGT-131-AC9 mounted ${mode}`,{timeout:30000},async t=>{
 const {code,browser}=await mount();const page=await browser.newPage({viewport:mode==='phone'?{width:390,height:844}:{width:1280,height:900}});t.after(()=>page.close());
 await page.route('**/*',r=>r.request().url().startsWith('http://127.0.0.1/')?r.fulfill({contentType:'text/html',body:'<!doctype html><html lang="zh-Hant"><body><div id="root"></div></body></html>'}):r.abort());
 await page.goto('http://127.0.0.1/?scenario='+mode);await page.addStyleTag({content:readFileSync('src/components/v3/handover-schedule/schedule.css','utf8')});await page.addScriptTag({content:code});await page.waitForFunction(()=>(window as unknown as BrowserState).mounted===true);
 const root=page.locator('#root');const click=(name:string)=>root.getByRole('button',{name,exact:true}).click();
 const calls=()=>page.evaluate(()=>(window as unknown as BrowserState).calls);
 if(mode==='off'){assert.equal(await root.innerHTML(),'');assert.deepEqual(await calls(),[]);return;}
 if(mode==='accountant'){await root.getByText('點交時間：12/1 14:00').waitFor();assert.equal(await root.getByRole('button').count(),0);return;}
 if(mode==='date-only'){await root.getByText('點交時間：12/1',{exact:true}).waitFor();return;}
 if(mode==='error'){await root.getByText('目前無法載入，請再試一次。',{exact:false}).waitFor();await click('再試一次');await root.getByRole('button',{name:'排定點交時間'}).waitFor();return;}
 await root.getByRole('button',{name:'排定點交時間'}).waitFor();
 if(mode==='flow'||mode==='phone'){mkdirSync('.r34ui-ref/screenshots',{recursive:true});await page.screenshot({path:'.r34ui-ref/screenshots/'+mode+'-unset.png'});}
 await click('排定點交時間');const sheet=root.getByRole('dialog');await sheet.waitFor();
 const date=sheet.locator('input[type=date]'),time=sheet.locator('input[type=time]'),note=sheet.locator('textarea');
 await page.waitForFunction(()=>{const input=document.querySelector('dialog input') as HTMLInputElement|null;return input!==null&&!input.disabled&&input===document.activeElement;});
 assert.equal(await date.evaluate(el=>el===document.activeElement),true);
 await time.fill('14:00');await click('儲存');await sheet.getByText('請填日期。').waitFor();assert.deepEqual(await calls(),[]);assert.equal(await time.inputValue(),'14:00');
 if(mode==='flow'||mode==='phone')await page.screenshot({path:'.r34ui-ref/screenshots/'+mode+'-sheet.png'});
 await date.fill('2026-12-01');await note.fill('keep my note');
 if(mode==='cancel'){await page.keyboard.press('Escape');assert.equal(await sheet.count(),0);assert.deepEqual(await calls(),[]);await click('排定點交時間');assert.equal(await note.inputValue(),'');return;}
 if(mode==='stale'||mode==='generic-stale')await page.evaluate(mode=>{const w=window as unknown as BrowserState;w.responses=[{status:'stale',reason:mode==='stale'?'schedule':'tenant',message:mode==='stale'?'王怡君剛才修改了點交時間。請先查看最新內容，你尚未儲存的修改會保留。':'狀態已變更，請重新整理。'}];w.view={...w.view,expectedRevision:4,current:{scheduled_on:'2026-12-03',scheduled_time:null,note:'other'}};},mode);
 if(mode==='lost'||mode==='unknown'||mode==='malformed')await page.evaluate(mode=>{(window as unknown as BrowserState).responses=[mode==='lost'?'lost':mode==='malformed'?{}:{status:'unknown'}];},mode);
 if(mode==='invalid')await page.evaluate(()=>{(window as unknown as BrowserState).responses=[{status:'invalid',key:'date_invalid'}];});
 await click('儲存');
 if(mode==='stale'||mode==='generic-stale'){
  await sheet.getByRole('button',{name:'查看最新內容'}).waitFor();assert.equal(await note.inputValue(),'keep my note');assert.equal(await date.inputValue(),'2026-12-01');assert.equal(await sheet.getByRole('button',{name:'儲存',exact:true}).isDisabled(),true);
  await click('查看最新內容');assert.equal(await note.inputValue(),'keep my note');await click('儲存');const requests=await calls();assert.notEqual(requests[0].requestId,requests[1].requestId);assert.equal(requests[1].expectedRevision,4);
 }else if(mode==='lost'||mode==='unknown'||mode==='malformed'){
  await sheet.getByRole('button',{name:'再試一次'}).waitFor();assert.equal(await date.isDisabled(),true);assert.equal(await note.inputValue(),'keep my note');await click('取消');await click('排定點交時間');await click('再試一次');const requests=await calls();assert.deepEqual(requests[0],requests[1]);
 }else if(mode==='invalid'){
  await sheet.getByText('日期格式不正確，請再檢查一次。').waitFor();await date.fill('2026-12-02');await click('儲存');const requests=await calls();assert.notEqual(requests[0].requestId,requests[1].requestId);
 }
 await root.getByRole('status').getByText('已排定點交時間').waitFor();await root.getByText(mode==='invalid'?'點交時間：12/2 14:00':'點交時間：12/1 14:00').waitFor();
 if(mode==='flow'||mode==='phone'){
  await page.screenshot({path:'.r34ui-ref/screenshots/'+mode+'-set.png'});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await click('修改');await sheet.waitFor();assert.equal(await date.inputValue(),'2026-12-01');assert.equal(await note.inputValue(),'keep my note');
  await click('取消');assert.equal(await root.getByRole('button',{name:'修改'}).evaluate(el=>el===document.activeElement),true);
 }
});

test('MGT-131-AC9 request ids release only on definitive replies, including Next 404; unknown/malformed stays frozen',()=>{
 for(const status of ['invalid','stale','conflict','denied','disabled','not_found'] as const)assert.equal(definitiveScheduleReply({status}),true);
 for(const status of ['saved','unchanged'] as const){assert.equal(definitiveScheduleReply({status,revision:2}),true);assert.equal(definitiveScheduleReply({status}),false);}
 for(const value of [{status:'unknown'},{status:'error'},{},null])assert.equal(definitiveScheduleReply(value as Parameters<typeof definitiveScheduleReply>[0]),false);
 assert.equal(scheduleNotFound({digest:'NEXT_HTTP_ERROR_FALLBACK;404'}),true);
 assert.equal(scheduleNotFound(Error('lost reply')),false);
});

test('MGT-131-AC9 public action results preserve statuses, approved stale mapping, authority and expected revisions',async()=>{
 const {FlowError}=await import('./errors');
 const {handoverScheduleStaleMessage}=await import('./r34-handover-schedule');
 const input={leaseId,requestId:leaseId,expectedRevision:7,contextFingerprint:'exact',intentRevision:3,noticeRevision:4,date:'2026-12-01'};
 for(const response of [{status:'saved',revision:8},{status:'unchanged',revision:7},{status:'invalid',key:'date_required'},
  {status:'stale',reason:'schedule',editorName:'王怡君'},{status:'stale',reason:'tenant'},{status:'conflict'},'lost','forbidden','notFound'] as const){
  const calls:string[]=[];
  const mod=compile(readFileSync('src/server/r34-handover-schedule-actions.ts','utf8'),{
   'next/navigation':{notFound:()=>{throw Error('NEXT_NOT_FOUND');}},
   './consent-gate':{requireCurrentConsent:async()=>{calls.push('consent');}},
   './session':{getSession:async()=>{calls.push('session');return {orgId:leaseId};}},
   './brand-v3':{brandV3EnabledForOrg:async()=>{calls.push('brand');return true;}},
   './b017-custom-role-governance':{guardEffectiveSession:async(_s:unknown,key:string)=>{calls.push('guard:'+key);}},
   './errors':{FlowError},
   './r34-handover-schedule':{
    requireHandoverScheduleAdmission:async(_s:unknown,write:boolean)=>{calls.push('admission:'+write);},handoverScheduleStaleMessage,
    saveHandoverSchedule:async(_s:unknown,lazy:()=>unknown)=>{
     calls.push('save');assert.deepEqual(lazy(),input);
     if(typeof response==='string')throw response==='lost'?Error('connection'):new FlowError('errors.'+response);
     return response;
    },
   },
  });
  const action=mod.saveHandoverScheduleAction as (p:unknown)=>Promise<{status:string;message?:string}>;
  if(response==='notFound')await assert.rejects(action(input),/NEXT_NOT_FOUND/);
  else {
   const reply=await action(input);
   assert.equal(reply.status,response==='lost'?'unknown':response==='forbidden'?'denied':response.status);
   if(typeof response!=='string'&&['stale','conflict'].includes(response.status))assert.equal(reply.message,handoverScheduleStaleMessage(response as Parameters<typeof handoverScheduleStaleMessage>[0]));
  }
  assert.deepEqual(calls,['consent','session','brand','admission:true','guard:leases.edit','save']);
 }
});

test('MGT-131-AC9 evidence form default markup is byte-identical; only the admitted save label changes',()=>{
 const {handoverCopy}=requireHere('../i18n/handover');
 const mocks={
  '@/server/handover-actions':{publishHandoverAction:()=>assert.fail('write'),replyHandoverAction:()=>assert.fail('reply')},
  'next/navigation':{useRouter:()=>({refresh:()=>assert.fail('refresh')})},
  '@/i18n/handover':{handoverCopy},
 };
 const file='src/components/handover-upload.tsx';
 const before=compile(execFileSync('git',['show',`0247ca58:${file}`],{encoding:'utf8'}),mocks).HandoverForm as React.ComponentType<Record<string,unknown>>;
 const after=compile(readFileSync(file,'utf8'),mocks).HandoverForm as typeof before;
 const p={leaseId,phase:'move_out',versionId:'',locale:'zh-TW',note:''};
 const legacy=renderToStaticMarkup(React.createElement(before,p));
 assert.equal(renderToStaticMarkup(React.createElement(after,p)),legacy);
 assert.equal(renderToStaticMarkup(React.createElement(after,{...p,saveLabel:'儲存點交紀錄'})),legacy.replace('發布版本','儲存點交紀錄'));
});
