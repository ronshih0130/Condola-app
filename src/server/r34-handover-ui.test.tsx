import { withoutCopyC2Edits } from "./copy-limits-reviewed-edits";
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
import { appReact } from './mounted-browser';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// LPQ-77: review screenshots go to a temp folder, never into the checkout (the old .r34ui-ref/ leftover).
const SHOTS=process.env.R34UI_SCREENSHOTS??join(tmpdir(),'condola-r34ui-screenshots');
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
 // Spec-Change: .r34ui-ref/R34-DESIGN-r1.md UI review r1, m5.
 assert.equal(scheduleDate(current,'zh-TW','roc'),'12/1 14:00');
 assert.deepEqual(scheduleState({status:'ready'}),{state:'error'});
 assert.deepEqual(scheduleState({status:'ready',...view}),{state:'ready',view});
});

test('MGT-131-AC9 exact-once host edits restore frozen 0247ca58, rejecting duplicates and omissions',()=>{
 // Spec-Change: copy audit Ruling 3, Z15
 const source=withoutCopyC2Edits("src/components/handover-page.tsx", readFileSync('src/components/handover-page.tsx','utf8'));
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
test('MGT-131-AC9 host OFF markup matches frozen page; accountant stays 404; both evidence labels use the gate',async()=>{
 const source=readFileSync('src/components/handover-page.tsx','utf8');
 const base=withoutR34HandoverEdits(source);
 for(const on of [false,true])for(const scheduleStatus of ['ready','denied','error','off'])for(const role of ['admin','manager','accountant','maintenance']){
  let legacy=0;
  const noop=()=>null;
  const gate=on&&['admin','manager'].includes(role);
  const mocks={
   '@/i18n/lanes/brand-v3-handover-schedule':{SCHEDULE_UI_COPY:{evidenceSave:'儲存點交紀錄'}},
   '@/server/r34-handover-schedule-ui':{handoverScheduleUiEnabled:async()=>gate},
   '@/components/v3/handover-schedule/entry':{HandoverScheduleEntry:async()=>on&&role!=='maintenance'&&scheduleStatus!=='off'?<span data-schedule="">{scheduleStatus}</span>:null},
   '@/components/v3/settlement-r3mo/entry':{SettlementEntry:noop},
   'node:crypto':{randomUUID:()=>leaseId},
   '@/i18n/handover':{handoverCopy:()=>({title:'點交',out:'退租',in:'入住',empty:'empty',versions:'versions'})},
   '@/server/handover':{readHandover:async()=>{legacy++;if(role==='accountant')throw Error('legacy 404');return {versions:[],attachments:[],replies:[],intents:[]};}},
   './handover-upload':{HandoverDiscard:noop,HandoverForm:({saveLabel}:{saveLabel?:string})=><button>{saveLabel??"發布版本"}</button>,HandoverUpload:noop},
   './handover-comparison':{HandoverComparison:noop},
  };
  const render=async(text:string)=>renderToStaticMarkup(await (compile(text,mocks).HandoverPage as (p:unknown)=>Promise<React.ReactNode>)({session:{kind:'staff',role,locale:'zh-TW'},leaseId}));
  // Spec-Change: .r34ui-ref/R34-DESIGN-r1.md UI review r1, M2/m3.
  if(role==='accountant'){await assert.rejects(render(source),/legacy 404/);await assert.rejects(render(base),/legacy 404/);continue;}
  const html=await render(source);
  if(!on||role==='maintenance')assert.equal(html,await render(base));
  else {
   assert.equal((html.match(/data-schedule/g)??[]).length,scheduleStatus==='off'?0:1);
   if(scheduleStatus!=='off')assert.match(html,/<section[^>]*aria-label="退租"[^>]*>.*data-schedule/);
   assert.equal(legacy,1);
   assert.equal((html.match(/儲存點交紀錄/g)??[]).length,2);
  }
 }
});

// Mounted actual component, real React/dialog/focus and bundled CSS; only server transport is stubbed.
const source=`import React from 'react';import {createRoot} from 'react-dom/client';import {HandoverScheduleEditor} from './src/components/v3/handover-schedule/editor';
window.calls=[];window.responses=[];window.reads=0;window.readFails=false;window.readDelay=0;window.view=${JSON.stringify(view)};
const scenario=new URL(location.href).searchParams.get('scenario');
if(scenario==='accountant'){window.view.canWrite=false;window.view.current=${JSON.stringify(current)};}
if(scenario==='date-only')window.view.current={...${JSON.stringify(current)},scheduled_time:null};
function Mounted(){React.useEffect(()=>{window.mounted=true;},[]);return <HandoverScheduleEditor leaseId="${leaseId}" locale="zh-TW" calendar="gregorian" initial={scenario==='off'?{state:'off'}:scenario==='error'?{state:'error'}:{state:'ready',view:window.view}}/>;}createRoot(document.getElementById('root')).render(<Mounted/>);`;
const transport=`export async function readHandoverScheduleAction(){window.reads++;if(window.readDelay)await new Promise(resolve=>setTimeout(resolve,window.readDelay));if(window.readFails)throw Error('read');return {status:'ready',...window.view};}
export async function saveHandoverScheduleAction(input){window.calls.push(structuredClone(input));const response=window.responses.shift();
if(response==='lost')throw Error('lost reply');if(response)return response;
window.view={...window.view,expectedRevision:window.view.expectedRevision+1,current:{scheduled_on:input.date,scheduled_time:input.time||null,note:input.note}};
return {status:'saved',revision:window.view.expectedRevision};}`;
let shared:Promise<{code:string;browser:Awaited<ReturnType<typeof launchListBrowser>>}>|undefined;
let bundled:Promise<string>|undefined;
const bundle=()=>bundled??=(async()=>{
 const {build}=await import('esbuild');
 const result=await build({stdin:{contents:source,resolveDir:process.cwd(),loader:'tsx'},bundle:true,write:false,platform:'browser',jsx:'automatic',define:{'process.env.NODE_ENV':'"test"'},banner:{js:'var process={env:{NODE_ENV:"test"}};'},plugins:[appReact,{name:'server-transport',setup(b){b.onLoad({filter:/r34-handover-schedule-actions\.ts$/},()=>({contents:transport,loader:'ts'}));}}]});
 return result.outputFiles[0].text;
})();
const mount=()=>shared??=(async()=>({code:await bundle(),browser:await launchListBrowser()}))();
test('MGT-131-AC9 browser bundle compiles without server database code',async()=>{const code=await bundle();assert.match(code,/r34-sheet/);assert.doesNotMatch(code,/r34_save_handover_schedule|SELECT app\.r34_admission/);});
after(async()=>{if(shared){const mounted=await shared.catch(()=>null);await mounted?.browser.close();}});
type BrowserState={mounted:boolean;calls:Array<{requestId:string;expectedRevision:number;date:string;time:string;note:string}>;responses:unknown[];reads:number;readFails:boolean;readDelay:number;view:ScheduleView};
for(const mode of ['flow','phone','accountant','date-only','stale','generic-stale','lost','unknown','malformed','invalid','cancel','off','error','open-read-failure','initial-loading','long-note'] as const)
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
 if(mode==='flow'||mode==='phone'){mkdirSync(SHOTS,{recursive:true});await page.screenshot({path:SHOTS+'/'+mode+'-unset.png'});}
 if(mode==='open-read-failure')await page.evaluate(()=>{(window as unknown as BrowserState).readFails=true;});
 if(mode==='initial-loading')await page.evaluate(()=>{(window as unknown as BrowserState).readDelay=1500;});
 await click('排定點交時間');const sheet=root.getByRole('dialog');await sheet.waitFor();
 if(mode==='initial-loading'){await sheet.locator('[aria-busy=true]').waitFor();assert.equal(await sheet.getByRole('button',{name:'查看最新內容'}).count(),0);}
 if(mode==='open-read-failure'){await sheet.getByText('目前無法載入，請再試一次。').waitFor();assert.equal(await sheet.getByRole('button',{name:'查看最新內容'}).count(),0);await page.evaluate(()=>{(window as unknown as BrowserState).readFails=false;});await click('再試一次');}
 const date=sheet.locator('input[type=date]'),time=sheet.locator('input[type=time]'),note=sheet.locator('textarea');
 await page.waitForFunction(()=>{const input=document.querySelector('dialog input') as HTMLInputElement|null;return input!==null&&!input.disabled&&input===document.activeElement;});
 assert.equal(await date.evaluate(el=>el===document.activeElement),true);
 await time.fill('14:00');await click('儲存');await sheet.getByText('請填日期。').waitFor();assert.deepEqual(await calls(),[]);assert.equal(await time.inputValue(),'14:00');
 if(mode==='flow'||mode==='phone')await page.screenshot({path:SHOTS+'/'+mode+'-sheet.png'});
 await date.fill('2026-12-01');await note.fill('keep my note');
 if(mode==='long-note'){await note.fill('字'.repeat(2001));await click('儲存');await sheet.getByText('備註最多 2000 字。').waitFor();assert.equal(await sheet.getByRole('button',{name:'再試一次'}).count(),0);assert.equal(await sheet.getByRole('button',{name:'儲存',exact:true}).count(),1);assert.deepEqual(await calls(),[]);await note.fill('keep my note');}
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
  await page.screenshot({path:SHOTS+'/'+mode+'-set.png'});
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
   './r34-handover-schedule-ui':{...requireHere('./r34-handover-schedule-ui'),handoverScheduleUiEnabled:async()=>{calls.push('brand');return true;}},
   './b017-custom-role-governance':{guardEffectiveSession:async(_s:unknown,key:string)=>{calls.push('guard:'+key);}},
   './errors':{FlowError},
   './r34-handover-schedule':{
    requireHandoverScheduleAdmission:async(_s:unknown,write:boolean)=>{calls.push('admission:'+write);},handoverScheduleStaleMessage,
    saveHandoverSchedule:async(_s:unknown,lazy:()=>unknown)=>{
     calls.push('save');assert.deepEqual(lazy(),input);
     if(typeof response==='string')throw response==='lost'?Error('connection'):new FlowError('errors.'+response);
     return {...response,history:[{note:'secret'}],actor_user_id:'secret',request_id:'secret',scheduled_timezone:'secret',recorded_at:'secret'};
    },
   },
  });
  const action=mod.saveHandoverScheduleAction as (p:unknown)=>Promise<{status:string;message?:string}>;
  if(response==='notFound')await assert.rejects(action(input),/NEXT_NOT_FOUND/);
  else {
   const reply=await action(input);
   assert.deepEqual(Object.keys(reply).sort(),typeof response==='string'?['status']:response.status==='invalid'?['key','status']:['stale','conflict'].includes(response.status)?['message','status']:['revision','status']);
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

// Spec-Change: .r34ui-ref/R34-DESIGN-r1.md § UI review r1 (M1, m1).
test('MGT-131-AC9 review r1 exact client key sets for writer and readonly, RSC and action',async()=>{
 const {FlowError}=await import('./errors');
 const raw={...view,current:{...current,actor_user_id:'secret',request_id:'secret',scheduled_timezone:'secret',recorded_at:'secret',id:'secret'},history:[{note:'secret'}],timezone:'secret',status:'ready'};
 for(const canWrite of [true,false]){
  const response={...raw,canWrite};
  const session={kind:'staff',role:canWrite?'manager':'accountant',locale:'zh-TW',calendar:'roc',orgId:leaseId};
  const expectedCurrent=canWrite?['note','scheduled_on','scheduled_time']:['scheduled_on','scheduled_time'];
  const expectedView=['canWrite','contextFingerprint','current','expectedRevision','intentRevision','noticeRevision'];
  const entry=compile(readFileSync('src/components/v3/handover-schedule/entry.tsx','utf8'),{
   './schedule.css':{},'../../../server/brand-v3':{brandV3EnabledForOrg:async()=>true},
   '../../../server/r34-handover-schedule-ui':{...requireHere('./r34-handover-schedule-ui'),handoverScheduleUiEnabled:async()=>true},
   '../../../server/b017-custom-role-governance':{guardEffectiveSession:async(s:unknown)=>s},
   '../../../server/queries':{leaseDetail:async()=>({lease:{place:'信義路 2 樓',tenant:'林小美'}})},
   '../../../lib/handover-schedule-ui':requireHere('../lib/handover-schedule-ui'),
   '../../../server/errors':{FlowError},
   '../../../server/r34-handover-schedule':{readHandoverSchedule:async()=>response},
   './editor':{HandoverScheduleEditor:()=>null},
  });
  const element=await (entry.HandoverScheduleEntry as (p:unknown)=>Promise<React.ReactElement<{initial:{view:ScheduleView}}>>)({session,leaseId});
  assert.deepEqual(Object.keys(element.props.initial.view).sort(),expectedView);
  assert.deepEqual(Object.keys(element.props.initial.view.current!).sort(),expectedCurrent);
  const mod=compile(readFileSync('src/server/r34-handover-schedule-actions.ts','utf8'),{
   'next/navigation':{notFound:()=>{throw Error('404');}},'./consent-gate':{requireCurrentConsent:async()=>{}},
   './session':{getSession:async()=>session},'./r34-handover-schedule-ui':{...requireHere('./r34-handover-schedule-ui'),handoverScheduleUiEnabled:async()=>true},
   './errors':{FlowError},'./b017-custom-role-governance':{guardEffectiveSession:async(s:unknown)=>s},
   './r34-handover-schedule':{requireHandoverScheduleAdmission:async()=>{},readHandoverSchedule:async()=>response},
  });
  const reply=await (mod.readHandoverScheduleAction as (p:unknown)=>Promise<Record<string,unknown>>)({leaseId});
  assert.deepEqual(Object.keys(reply).sort(),[...expectedView,'status'].sort());
  assert.deepEqual(Object.keys(reply.current as object).sort(),expectedCurrent);
 }
});

test('MGT-131-AC9 review r1 custom manager effective leases.edit agrees at entry and both actions',async()=>{
 const {FlowError}=await import('./errors');
 for(const allowed of [true,false]){
  const session={kind:'staff',role:'manager',orgId:leaseId,customRole:{assigned:true,keys:allowed?['leases.edit']:[]}};
  let reads=0,saves=0;
  const guard=async(s:unknown,key:string)=>{if(key!=='leases.edit'||!allowed)throw new FlowError('errors.forbidden');return s;};
  const backend={requireHandoverScheduleAdmission:async()=>{},readHandoverSchedule:async()=>{reads++;return {status:'ready',...view};},saveHandoverSchedule:async()=>{saves++;return {status:'saved',revision:1};}};
  const mod=compile(readFileSync('src/server/r34-handover-schedule-actions.ts','utf8'),{
   'next/navigation':{notFound:()=>{throw Error('404');}},'./consent-gate':{requireCurrentConsent:async()=>{}},
   './session':{getSession:async()=>session},'./r34-handover-schedule-ui':{...requireHere('./r34-handover-schedule-ui'),handoverScheduleUiEnabled:async()=>true},
   './errors':{FlowError},'./b017-custom-role-governance':{guardEffectiveSession:guard},'./r34-handover-schedule':backend,
  });
  for(const name of ['readHandoverScheduleAction','saveHandoverScheduleAction']){
   const reply=await (mod[name] as (p:unknown)=>Promise<{status:string}>)({leaseId});
   assert.equal(reply.status,allowed?(name.startsWith('read')?'ready':'saved'):'denied');
  }
  const entry=compile(readFileSync('src/components/v3/handover-schedule/entry.tsx','utf8'),{
   './schedule.css':{},'../../../server/brand-v3':{brandV3EnabledForOrg:async()=>true},
   '../../../server/r34-handover-schedule-ui':{...requireHere('./r34-handover-schedule-ui'),handoverScheduleUiEnabled:async()=>true},
   '../../../server/b017-custom-role-governance':{guardEffectiveSession:guard},
   '../../../server/queries':{leaseDetail:async()=>({lease:{place:'信義路 2 樓',tenant:'林小美'}})},
   '../../../lib/handover-schedule-ui':requireHere('../lib/handover-schedule-ui'),
   '../../../server/errors':{FlowError},'../../../server/r34-handover-schedule':backend,'./editor':{HandoverScheduleEditor:()=>null},
  });
  const element=await (entry.HandoverScheduleEntry as (p:unknown)=>Promise<React.ReactElement<{initial:{state:string}}>>)({session,leaseId});
  assert.equal(element.props.initial.state,allowed?'ready':'denied');
  assert.equal(reads,allowed?2:0);assert.equal(saves,allowed?1:0);
 }
});

// The production component's event handlers run with deterministic hooks/transport. This is
// state-transition coverage, not DOM/focus/visual acceptance (the mounted cases above own that).
test('MGT-131-AC9 review r1 sheet transitions: initial load, retry, note validation, conflict only latest',async()=>{
 const slots:unknown[]=[];let cursor=0;
 const hook=<T,>(initial:T):[T,(value:T)=>void]=>{const index=cursor++;if(!(index in slots))slots[index]=initial;return [slots[index] as T,value=>{slots[index]=value;}];};
 let finishRead!:(value:unknown)=>void;
 let response:unknown={status:'ready',...view};let writes=0;
 const mod=compile(readFileSync('src/components/v3/handover-schedule/editor.tsx','utf8'),{
  react:{...React,useState:hook,useRef:<T,>(initial:T)=>hook({current:initial})[0],useId:()=>`id${cursor++}`,useEffect:()=>{}},
  '../../../server/r34-handover-schedule-actions':{
   readHandoverScheduleAction:()=>new Promise(resolve=>{finishRead=resolve;}),
   saveHandoverScheduleAction:async()=>{writes++;return response;},
  },
  '../../../lib/handover-schedule-ui':requireHere('../lib/handover-schedule-ui'),
  '../../../i18n/lanes/brand-v3-handover-schedule':requireHere('../i18n/lanes/brand-v3-handover-schedule'),
  '../../../i18n/lanes/brand-v3-r3mo':requireHere('../i18n/lanes/brand-v3-r3mo'),
 });
 type Element=React.ReactElement<Record<string,unknown>>;
 let tree:React.ReactNode;
 const render=()=>{cursor=0;tree=(mod.HandoverScheduleEditor as (p:unknown)=>React.ReactNode)({...props,subtitle:'信義路 2 樓・林小美',initial:{state:'ready',view}});};
 const nodes=(node:React.ReactNode):Element[]=>{
  if(Array.isArray(node))return node.flatMap(nodes);
  if(!React.isValidElement<Record<string,unknown>>(node))return [];
  return [node,...nodes(node.props.children as React.ReactNode)];
 };
 const buttons=(name:string)=>nodes(tree).filter(n=>n.type==='button'&&n.props.children===name);
 const click=(name:string)=>{const found=buttons(name);assert.equal(found.length,1,name);(found[0].props.onClick as ()=>void)();render();};
 const settle=async()=>{await new Promise(resolve=>setImmediate(resolve));render();};
 const change=(kind:string,value:string)=>{const element=nodes(tree).find(n=>kind==='note'?n.type==='textarea':n.type==='input'&&n.props.type===kind)!;(element.props.onChange as (e:unknown)=>void)({target:{value}});render();};
 const submit=async()=>{const form=nodes(tree).find(n=>n.type==='form')!;(form.props.onSubmit as (e:unknown)=>void)({preventDefault(){}});await settle();};
 render();click('排定點交時間');
 assert.equal(buttons('查看最新內容').length,0);assert.equal(buttons('再試一次').length,0);
 finishRead({status:'error'});await settle();
 // Retry belongs to the sheet even when the outer error state also offers retry.
 const dialog=nodes(tree).find(n=>n.type==='dialog')!;
 const retry=nodes(dialog).find(n=>n.type==='button'&&n.props.children==='再試一次')!;
 assert.ok(retry);assert.equal(buttons('查看最新內容').length,0);
 (retry.props.onClick as ()=>void)();finishRead({status:'ready',...view});await settle();
 change('date','2026-12-01');change('note','字'.repeat(2001));await submit();
 assert.equal(writes,0);assert.equal(buttons('儲存').length,1);assert.equal(buttons('再試一次').length,0);
 assert.ok(nodes(tree).some(n=>n.type==='p'&&n.props.children==='備註最多 2000 字。'));
 change('note','keep');response={status:'stale',message:'狀態已變更，請重新整理。'};await submit();
 assert.equal(writes,1);assert.equal(buttons('查看最新內容').length,1);assert.equal(buttons('儲存')[0].props.disabled,true);
 assert.equal(nodes(tree).find(n=>n.type==='textarea')!.props.value,'keep');
 click('查看最新內容');finishRead({status:'ready',...view,expectedRevision:4});await settle();
 assert.equal(buttons('查看最新內容').length,0);assert.equal(nodes(tree).find(n=>n.type==='textarea')!.props.value,'keep');
});

test('MGT-131-AC9 review r1 exact save reply keys discard backend metadata for every status',async()=>{
 const {projectHandoverScheduleReply}=await import('./r34-handover-schedule-ui');
 for(const [status,expected] of [['saved',['revision','status']],['unchanged',['revision','status']],['stale',['message','status']],['conflict',['message','status']],['invalid',['key','status']],['disabled',['status']],['not_found',['status']]] as const){
  const reply=projectHandoverScheduleReply({status,revision:7,key:'noteTooLong',reason:'schedule',editorName:'王怡君',
   current:{...current,actor_user_id:'secret'},history:[{note:'secret'}],request_id:'secret',timezone:'secret',recorded_at:'secret'});
  assert.deepEqual(Object.keys(reply).sort(),expected);assert.doesNotMatch(JSON.stringify(reply),/secret|history|actor_user_id|request_id|timezone|recorded_at/);
 }
});

test('MGT-131-AC9 review r1 R34 frame exact optional labels and contextual subtitle',()=>{
 // Exact copy verified against approved brand-3.0.html #r36-sec, R34-HO-SHEET.
 const html=renderToStaticMarkup(<HandoverScheduleEditor {...props} initial={{state:'ready',view}} subtitle="信義路 2 樓・林小美"/>);
 for(const text of ['時間（選填）','備註（選填）','信義路 2 樓・林小美'])assert.ok(html.includes(text),text);
});

test('MGT-131-AC9 review r1 presentation flag gate checks both prerequisites and fails closed before identity',async()=>{
 for(const mode of ['brand-off','brand-failure','schedule-off','records-off','lookup-failure','on']){
  const calls:string[]=[];
  const mod=compile(readFileSync('src/server/r34-handover-schedule-ui.ts','utf8'),{
   './brand-v3':{brandV3EnabledForOrg:async()=>{calls.push('brand');return mode!=='brand-off'&&mode!=='brand-failure';}},
   './db':{query:async(_sql:string,params:string[])=>{assert.equal(params[0],leaseId);const key=params[1];calls.push(key);if(mode==='lookup-failure')throw Error('lookup');return {rows:[{on:!(mode==='schedule-off'&&key==='handover_schedule')&&!(mode==='records-off'&&key==='handover_records')}]};}},
  });
  assert.equal(await (mod.handoverScheduleUiEnabled as (id:string)=>Promise<boolean>)(leaseId),mode==='on');
  assert.deepEqual(calls,mode.startsWith('brand')?['brand']:['brand','handover_schedule',...(['records-off','on'].includes(mode)?['handover_records']:[])]);
 }
});

test('MGT-131-AC9 review r1 accountant route remains legacy 404 with flags ON and actual authorize',async()=>{
 const {FlowError}=await import('./errors');const sqls:string[]=[];let scheduleReads=0;
 const client={query:async(sql:string)=>{sqls.push(sql);return {rowCount:sql.includes('public.org_members')?0:1,rows:[]};}};
 const authority={guardEffectiveSession:async(s:unknown)=>s,assertCustomAuthorityOn:async()=>{},withEffectiveReadAuthority:async(_c:unknown,_s:unknown,_key:unknown,run:()=>unknown)=>run(),effectiveReadOptions:()=>({})};
 const backend=compile(readFileSync('src/server/handover.ts','utf8'),{
  '@/server/b017-custom-role-governance':authority,'./b017-custom-role-governance':authority,
  './db':{svc:async(_u:unknown,run:(c:unknown)=>unknown)=>run(client)},'./errors':{FlowError},
 });
 const source=readFileSync('src/components/handover-page.tsx','utf8');
 const session={kind:'staff',role:'accountant',orgId:leaseId,liveOrgId:leaseId,sessionId:leaseId,userId:leaseId,locale:'zh-TW'};
 for(const host of [withoutR34HandoverEdits(source),source]){
  const page=compile(host,{
   '@/server/handover':backend,'./handover-upload':{},'./handover-comparison':{},
   '@/server/r34-handover-schedule-ui':{handoverScheduleUiEnabled:async()=>true},
   '@/components/v3/handover-schedule/entry':{HandoverScheduleEntry:()=>{scheduleReads++;return <span>future schedule</span>;}},
  });
  const route=compile(readFileSync('src/app/m/handover/[leaseId]/page.tsx','utf8'),{
   'next/navigation':{notFound:()=>{throw Error('404');}},'@/components/handover-page':page,
   '@/server/consent-gate':{requireCurrentConsent:async()=>{}},'@/server/session':{getSession:async()=>session},
   '@/server/mgt180-old-routes':{mgt180OldRoute:async()=>undefined},
  });
  await assert.rejects((route.default as (p:unknown)=>Promise<unknown>)({params:Promise.resolve({leaseId})}),/^Error: 404$/);
 }
 assert.equal(scheduleReads,0,'accountant schedule host must remain unreachable');
 assert.equal(sqls.filter(sql=>sql.includes('public.org_members')).length,2);
 assert.ok(sqls.every(sql=>!sql.includes('handover_versions')),'no evidence or schedule row read');
});
