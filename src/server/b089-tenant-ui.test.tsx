import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TenantIntent, intentDateRangeText } from '../components/v3/tenant/intent';
import { asIntentView, intentFrame, makeIntentCommand, retainRequest, validMoveOutDate, type IntentCommand, type TenantIntentView } from '../components/v3/tenant/intent-model';
import { formatDate } from '../server/format';
import { dictionary } from '../i18n';
import { B089_COPY as c } from '../i18n/lanes/brand-v3-b089';
import { launchListBrowser } from './b131-render-fixtures';
import { appReact } from './mounted-browser';
const leaseId = '10000000-0000-4000-8000-000000000001';
const ready: TenantIntentView & {revision:number;fingerprint:string} = {
  status:'ready', revision:0, fingerprint:'a'.repeat(32), today:'2026-11-28', endDate:'2027-01-15', calendar:'gregorian',
  active:true, eligible:true, editable:false, staffActed:false, isAnswerer:false, choice:null, answererName:null, recordedOn:null, notice:null,
  // Spec-Change: Design #223 L1 — the projected view always carries questionHidden.
  questionHidden:false,
};
const notice: typeof ready = {...ready, revision:1, eligible:false, editable:true, isAnswerer:true, choice:'decline', answererName:'林小美', recordedOn:'2026-11-28', notice:{planned_on:'2027-01-10',source:'tenant_app'}};
const props = {leaseId, company:'安居物業', locale:'zh-TW'} as const;
const render = (view: TenantIntentView, home = false) => renderToStaticMarkup(<TenantIntent initial={{state:'ready',view}} {...props} home={home}/>);

test('TEN-57 AC2/3/6/8 R31 mapping and verbatim copy; TEN-54 home only open question', () => {
  assert.equal(intentFrame(ready),'ask');
  assert.match(render(ready), /你的租約將於 .* 到期，是否續約？/);
  assert.match(render(ready), /無需另行致電。選擇「不續約」後，請接著填寫預計搬出日。/);
  assert.match(render(ready), /t-b089-primary.*要續約/);
  assert.doesNotMatch(render(ready,true), /t-b089-primary|無需另行致電/);
  assert.match(render(notice), /你已告知將於 .* 搬出，安居物業將與你約定點交時間。/);
  assert.match(render(notice), />修改<.*>撤回</);
  for (const choice of ['renew','undecided'] as const) {
    const v = {...notice, choice,notice:null};
    assert.equal(intentFrame(v),choice);
    assert.match(render(v), choice==='renew' ? /你已回覆要續約，安居物業將與你聯絡續約事宜。/ : /你已回覆尚未決定，決定後可在此修改。/);
    assert.doesNotMatch(render(v), /撤回/);
    assert.equal(render(v,true),'');
  }
  for (const choice of ['decline','renew','undecided'] as const) {
    const v = {...notice,choice,editable:false,isAnswerer:false};
    assert.equal(intentFrame(v),'cotenant');
    assert.match(render(v), /林小美已於 .* 回覆：/);
    assert.doesNotMatch(render(v), /<button/);
    assert.equal(render(v,true),'');
  }
  const locked = {...notice,editable:false,staffActed:true};
  assert.equal(intentFrame(locked),'locked');
  assert.match(render(locked), /安居物業已開始處理。如需更改，請傳訊息給安居物業。/);
  assert.doesNotMatch(render(locked), /<button/);
  assert.equal(render({...ready,active:false}),'<p data-testid="b089-nolease">目前沒有進行中的租約。</p>');
  assert.equal(render({...ready,eligible:false}),'');
  assert.equal(render({...notice,choice:null,editable:false,isAnswerer:false}),'');
  // Spec-Change: hub #211 (Design Session 2026-11-28): the question's {date} is M/D in every calendar.
  assert.match(render({...ready,calendar:'roc'}), /你的租約將於 1\/15 到期，是否續約？/);
  assert.doesNotMatch(render({...ready,calendar:'roc'}), /民國/);
});
test('TEN-57 AC5/7 R31 loading and error, real inclusive property date range and retry identity', () => {
  const state = (state:'off'|'loading'|'error') => renderToStaticMarkup(<TenantIntent initial={{state}} {...props}/>);
  assert.equal(state('off'),'');
  assert.match(state('loading'), /aria-label="載入中"/);
  assert.doesNotMatch(state('loading'), /<button|NT\$/);
  assert.match(state('error'), /目前無法載入，請再試一次。.*再試一次/);
  for (const value of ['','2026-11-27','2027-01-16','2026-11-31','not-a-date']) assert.equal(validMoveOutDate(value,ready),false,value);
  for (const value of [ready.today,ready.endDate,'2027-01-10']) assert.equal(validMoveOutDate(value,ready),true,value);
  for (const status of ['saved','invalid','invalid_date','locked','answered','stale','conflict','not_found','unavailable']) assert.equal(retainRequest({status}),false,status);
  assert.equal(retainRequest(null),true);assert.equal(retainRequest({status:'unknown'}),true);
  const cmd = makeIntentCommand(notice,leaseId,'id','change','decline','2027-01-12');
  assert.deepEqual(cmd.form,{leaseId,requestId:'id',expectedRevision:1,fingerprint:ready.fingerprint,choice:'decline',plannedOn:'2027-01-12'});
  assert.equal(asIntentView({status:'ready'}),null);
  assert.deepEqual(asIntentView(ready),ready);
  assert.equal(c.comparisonDisclaimer,'看過不代表同意，續約要另外簽約。');
});

test('TEN-57 AC2/6/8 read-only JSON remains renderable after reload without write tokens', () => {
  for (const raw of [{...notice,editable:false,isAnswerer:false},{...notice,editable:false,staffActed:true}, {...ready,active:false}, {...ready,eligible:false}]) {
    const projected = asIntentView(raw);
    assert.ok(projected);
    assert.equal('revision' in projected,false);assert.equal('fingerprint' in projected,false);
    assert.deepEqual(asIntentView(projected),projected);
    assert.doesNotMatch(render(projected),/<button/);
  }
  assert.equal(asIntentView({...ready,revision:undefined,fingerprint:undefined}),null);
});

test('TEN-57 AC6 shared answer uses property-local M/D in both calendars', () => {
  for (const calendar of ['gregorian','roc'] as const) {
    for (const choice of ['renew','undecided','decline'] as const) {
      const view = {...notice,calendar,choice,editable:false,isAnswerer:false,recordedOn:'2026-01-09'};
      assert.match(render(view), /林小美已於 1\/9 回覆：/);
    }
  }
});

test('TEN-57 AC3/6 DS-2 saved and co-tenant dates are M/D in both lease calendars', () => {
  for (const calendar of ['gregorian','roc'] as const) {
    const view = {...notice,calendar};
    const fullDate = formatDate(view.endDate,props.locale,calendar,dictionary(props.locale));
    assert.notEqual(fullDate,'1/15');
    for (const line of [c.dateHelp,c.dateError]) assert.equal(intentDateRangeText(line,view,props.locale), line.replace('{date}',fullDate));
    assert.match(render(view), /你已告知將於 1\/10 搬出/);
    assert.match(render({...view,staffActed:true,editable:false}), /你已告知將於 1\/10 搬出/);
    assert.match(render({...view,editable:false,isAnswerer:false}), /林小美已於 11\/28 回覆：不續約，預計 1\/10 搬出/);
  }
});

const source = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { TenantIntent } from './src/components/v3/tenant/intent';
window.mountIntent = (initial, home) => createRoot(document.getElementById('root')).render(<TenantIntent initial={initial} leaseId="${leaseId}" company="安居物業" locale="zh-TW" home={home}/>);
`;
let shared: Promise<{code:string;browser:Awaited<ReturnType<typeof launchListBrowser>>}>|undefined;
const mount = () => shared ??= (async () => {
  const {build} = await import('esbuild');
  const bundle = await build({stdin:{contents:source,resolveDir:process.cwd(),loader:'tsx'},bundle:true,write:false,platform:'browser',plugins:[appReact],jsx:'automatic',define:{'process.env.NODE_ENV':'"test"'}});
  return {code:bundle.outputFiles[0].text,browser:await launchListBrowser()};
})();
after(async()=>{if(shared) await shared.then(({browser})=>browser.close(),()=>{});});
for (const mode of ['renew','date','date-roc','same-answer','cotenant','locked','lost','unknown','invalid','conflict','error','off','home'] as const) {
  test(`TEN-57 mounted ${mode}`, {timeout:120000}, async t => {
    const {chromium}=await import('playwright');
    if (!existsSync(chromium.executablePath()) && !existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')) {t.skip('No local Chromium/Chrome');return;}
    const {code,browser}=await mount(), page=await browser.newPage();
    t.after(()=>page.close());
    let current: typeof ready = mode==='cotenant' ? {...notice,editable:false,isAnswerer:false} : mode==='locked' ? {...notice,editable:false,staffActed:true} : mode==='date-roc' ? {...ready,calendar:'roc'} : ready;
    const writes:IntentCommand[]=[];
    let reads=0;
    await page.route('**/*', async route=>{
      const req=route.request();
      if(req.url()==='http://127.0.0.1/') return route.fulfill({contentType:'text/html',body:'<div id="root"></div>'});
      if(!req.url().includes('/api/tenant-intent')) return route.abort();
      if(req.method()==='GET') {reads++;return route.fulfill({json:current});}
      const cmd=req.postDataJSON() as IntentCommand;writes.push(cmd);
      if(writes.length===1) {
        if(mode==='lost')return route.abort();
        if(mode==='unknown')return route.fulfill({status:503,json:{status:'unknown'}});
        if(mode==='invalid')return route.fulfill({status:422,json:{status:'invalid'}});
        if(mode==='conflict'){current={...ready,revision:2,fingerprint:'b'.repeat(32)};return route.fulfill({status:409,json:{status:'conflict'}});}
      }
      current=cmd.action==='withdraw' ? {...ready,calendar:current.calendar,revision:current.revision+1,isAnswerer:true} :
        {...notice,calendar:current.calendar,choice:cmd.form.choice??'renew',revision:current.revision+1,notice:cmd.form.choice==='decline'?{planned_on:cmd.form.plannedOn??null,source:'tenant_app'}:null};
      return route.fulfill({json:{status:'saved',revision:current.revision}});
    });
    await page.goto('http://127.0.0.1/');await page.addScriptTag({content:code});
    const initial=mode==='off'||mode==='error'?{state:mode}:{state:'ready',view:current};
    await page.evaluate(({initial,home})=>(window as unknown as {mountIntent:(x:unknown,h:boolean)=>void}).mountIntent(initial,home),{initial,home:mode==='home'});
    const button=(name:string)=>page.getByRole('button',{name,exact:true});
    if(mode==='off'){await page.waitForTimeout(100);assert.equal(await page.locator('#root').innerHTML(),'');return;}
    if(mode==='cotenant'||mode==='locked'){await page.getByTestId('b089-intent').waitFor();assert.equal(await page.getByRole('button').count(),0);assert.match((await page.getByTestId('b089-intent').textContent())!,/1\/10 搬出/);return;}
    if(mode==='error'){await button(c.retry).click();await button(c.renew).waitFor();return;}
    if(mode==='same-answer') {
      for (const choice of [c.renew,c.undecided]) {
        await button(choice).click();await button(c.modify).waitFor();
        const count=writes.length, readCount=reads;
        await button(c.modify).click();await button(c.cancel).waitFor();
        assert.equal(await button(c.cancel).getAttribute('class'),'t-b089-text');
        await button(c.cancel).click();await button(c.modify).waitFor();
        assert.equal(writes.length,count);assert.equal(reads,readCount);
        await button(c.modify).click();await button(choice).click();await button(c.modify).waitFor();
        assert.equal(writes.length,count);assert.equal(reads,readCount);assert.equal(await button(c.cancel).count(),0);
        await button(c.modify).click();
      }
      await button(c.decline).click();
      const field=page.locator('input[type=date]');await field.fill('2027-01-10');await button(c.send).click();await button(c.modify).waitFor();
      const count=writes.length, readCount=reads;
      await button(c.modify).click();await button(c.decline).click();
      assert.equal(await field.inputValue(),'2027-01-10');await button(c.send).click();await button(c.modify).waitFor();
      assert.equal(writes.length,count);assert.equal(reads,readCount);assert.equal(await button(c.cancel).count(),0);return;
    }
    if(mode==='date'||mode==='date-roc'){
      const fullDate=formatDate(current.endDate,props.locale,current.calendar,dictionary(props.locale));
      await button(c.decline).click();const field=page.locator('input[type=date]');
      assert.equal(await page.locator('#b089-date-help').textContent(),c.dateHelp.replace('{date}',fullDate));
      assert.equal(await field.inputValue(),'');
      await field.fill('2027-01-16');await button(c.send).click();await page.getByRole('alert').waitFor();assert.equal(writes.length,0);
      assert.equal(await field.inputValue(),'2027-01-16');
      assert.equal(await page.locator('#b089-date-help').textContent(),c.dateError.replace('{date}',fullDate));
      await field.fill('2027-01-10');await button(c.send).click();await button(c.modify).waitFor();
      assert.equal(await page.getByTestId('b089-intent').locator('h2').textContent(),c.notice.replace('{date}','1/10').replace('{company}',props.company));
      assert.equal(writes[0].action,'file');assert.equal(writes[0].form.plannedOn,'2027-01-10');
      await button(c.modify).click();await button(c.decline).click();await field.fill('2027-01-12');await button(c.send).click();await button(c.withdraw).waitFor();
      assert.equal(writes[1].action,'change');assert.equal(writes[1].form.expectedRevision,1);
      await button(c.withdraw).click();await button(c.confirmWithdraw).click();await button(c.renew).waitFor();
      assert.equal(writes[2].action,'withdraw');assert.equal(writes[2].form.expectedRevision,2);return;
    }
    if(mode==='home')assert.equal(await page.locator('.t-b089-primary').count(),0);
    await button(c.renew).click();
    if(mode==='lost'||mode==='unknown'||mode==='invalid'){
      await button(c.retry).click();await button(c.modify).waitFor();
      assert.equal(writes.length,2);
      if(mode==='invalid')assert.notEqual(writes[1].form.requestId,writes[0].form.requestId);
      else assert.deepEqual(writes[1],writes[0]);
    } else if(mode==='conflict'){
      await page.getByText(c.stale).waitFor();await button(c.renew).click();await button(c.modify).waitFor();
      assert.notEqual(writes[0].form.requestId,writes[1].form.requestId);
      assert.equal(writes[1].form.expectedRevision,2);assert.equal(writes[1].form.fingerprint,'b'.repeat(32));
    } else if(mode==='home')await page.getByTestId('b089-intent').waitFor({state:'detached'});
    else await button(c.modify).waitFor();
  });
}

test('TEN-57 AC4 comparison adapter never fabricates missing B-071 proposal; field diffs are read-only', async()=>{
  const {adaptTenantRenewalComparison}=await import('../components/v3/tenant/intent-comparison');
  const current={startDate:'2026-01-16',endDate:'2027-01-15',rentMinor:'1850000',frequency:'monthly',dueDay:5,depositMinor:'3700000',currency:'TWD',minorUnit:2};
  assert.equal(adaptTenantRenewalComparison(current,null),null);
  const proposed={...current,startDate:'2027-01-16',endDate:'2028-01-15',rentMinor:'1900000'};
  assert.deepEqual(adaptTenantRenewalComparison(current,proposed),{current,proposed,changed:{startDate:true,endDate:true,rent:true,frequency:false,dueDay:false,deposit:false}});
});

test('TEN-57 AC3/7/8 approved date and withdrawal sheet strings match the Round 31 lane',()=>{
  assert.deepEqual([c.date,c.dateHelp,c.dateError,c.send,c.cancel,c.withdrawTitle,c.withdrawHelp,c.confirmWithdraw], [
    '預計搬出日','可選擇今天至 {date} 之間的日期。','請選擇今天至 {date} 之間的日期。','送出','取消',
    '撤回退租通知？','撤回後此通知不計入，{company}會看到你已撤回。','確定撤回',
  ]);
  assert.equal(c.stale,'狀態已變更，請重新整理。');
  assert.equal(c.saveFailed,'沒有存成功，請再試一次。');
  const lockedUndecided={...notice,choice:'undecided' as const,editable:false,staffActed:true};
  assert.doesNotMatch(render(lockedUndecided),/決定後可在此修改|<button/);
  assert.match(render(lockedUndecided),/已開始處理/);
});
