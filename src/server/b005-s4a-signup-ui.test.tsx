import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { appReact, launchMountedBrowser } from "./mounted-browser";
// MGT-159 AC1/3/4/5; mounted real components, synthetic server actions, loopback only.
test("S4a mounted signup: stale blur, password change/cancel, explicit confirm, company-only at 390/1280",{timeout:120000},async t=>{
  const {build}=await import("esbuild");const {chromium}=await import("@playwright/test");
  const system="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const executablePath=existsSync(chromium.executablePath())?undefined:existsSync(system)?system:null;
  if(executablePath===null){t.skip("No installed browser");return;}
  const bundle=await build({stdin:{contents:`
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {AccountV3} from './src/components/v3/signup/account';
    import {VerifyV3} from './src/components/v3/signup/verify';
    import {ConfirmV3} from './src/components/v3/signup/confirm';
    import {FirmV3} from './src/components/v3/signup/firm';
    import {WaitingV3} from './src/components/v3/signup/waiting';
    import {SignupPasswordForm} from './src/components/signup-password';
    import {SignupShell} from './src/components/v3/signup/signup-shell';
    const root=createRoot(document.getElementById('root'));
    window.calls=[];window.previews=[];
    window.mount=kind=>root.render(kind==='password'?<SignupShell step={2} title='設定新密碼'><SignupPasswordForm v3 shown='x' link={{token:'synthetic'}}/></SignupShell>:kind==='old link'?<ConfirmV3 key='old' expired/>:kind==='not sent'?<VerifyV3 key='wait' email='test@example.test' error='wait'/>:kind==='account'?<AccountV3/>:kind==='verify'?<VerifyV3 email='test@example.test'/>:kind==='confirm'?<ConfirmV3/>:kind==='firm'?<FirmV3/>:<WaitingV3 name='Example' email='t***@example.test'/>);
  `,resolveDir:process.cwd(),loader:"tsx"},bundle:true,write:false,platform:"browser",jsx:"automatic",define:{"process.env.NODE_ENV":'"test"'},plugins:[appReact,{name:"signup-fixtures",setup(b){
    b.onResolve({filter:/^next\/navigation$/},()=>({path:"navigation",namespace:"stub"}));
    b.onResolve({filter:/server\/signup-(v3|actions)$/},()=>({path:"actions",namespace:"stub"}));
    b.onResolve({filter:/components\/locale$/},()=>({path:"locale",namespace:"stub"}));
    b.onResolve({filter:/components\/consent-check$/},()=>({path:"consent",namespace:"stub"}));
    b.onLoad({filter:/.*/,namespace:"stub"},args=>({loader:"tsx",resolveDir:process.cwd(),contents:args.path==="navigation"?`export const useRouter=()=>({replace:href=>window.calls.push(href)});export const unstable_isUnrecognizedActionError=()=>false;`:args.path==="actions"?`
      export const previewSignupV3=code=>new Promise(resolve=>window.previews.push({code,resolve}));
      export const startSignupV3=async()=>{window.calls.push('start');return 'save'};
      export const resendSignupV3=async()=>{window.calls.push('resend');return 'ack'};
      export const changeSignupEmailV3=async()=>{window.calls.push('change');return 'save'};
      export const createFirmV3=async()=>{window.calls.push('create');return 'save'};
      window.answers=['weak','common','mismatch','consent','save'];export const actionSetSignupPassword=async(_,form)=>{window.calls.push(['password',form.get('token'),form.get('password'),form.get('consent')].join(' '));return window.answers.shift()??'';};
      export const actionConfirmSupabase=async()=>{window.calls.push('confirm')};
      export const actionConfirmSupabaseHash=actionConfirmSupabase;export const actionConfirmToken=actionConfirmSupabase;
    `:args.path==="locale"?`export const useT=()=>key=>key;export const useLocale=()=>"zh-TW";`:`import React from 'react';export const LegalConsentCheckbox=({checked,onChange})=><label>terms<input name='consent' type='checkbox' checked={checked} onChange={e=>onChange(e.target.checked)}/></label>;`}));
  }}]});
  const browser=await launchMountedBrowser();t.after(()=>browser.close());
  for(const width of [390,1280]){
    const page=await browser.newPage({viewport:{width,height:850}});t.after(()=>page.close());
    await page.route("**/*",route=>route.request().url()==="http://127.0.0.1/"?route.fulfill({contentType:"text/html",body:'<div id="root"></div>'}):route.abort());
    await page.goto("http://127.0.0.1/");await page.addScriptTag({content:bundle.outputFiles[0].text});
    const mount=async(kind:string)=>page.evaluate(k=>(window as unknown as {mount:(k:string)=>void}).mount(k),kind);
    await mount('account');await page.getByLabel('夥伴代碼（選填）').fill('FIRST');await page.getByLabel('Email',{exact:true}).focus();
    await page.getByLabel('夥伴代碼（選填）').fill('SECOND');await page.getByLabel('Email',{exact:true}).focus();
    await page.evaluate(()=>{const w=window as unknown as {previews:{resolve:(s:string)=>void}[]};w.previews[1].resolve('valid');w.previews[0].resolve('invalid');});
    await page.getByText('已套用夥伴代碼。',{exact:true}).waitFor();assert.equal(await page.getByText('代碼無效，可先完成註冊，之後再聯絡我們').count(),0);
    await mount('verify');await page.getByRole('button',{name:'更換電子郵件',exact:true}).click();await page.getByLabel('密碼',{exact:true}).fill('Synthetic1234');
    await page.getByRole('button',{name:'取消',exact:true}).click();assert.equal(await page.getByLabel('密碼',{exact:true}).count(),0);
    assert.deepEqual(await page.evaluate(()=>(window as unknown as {calls:string[]}).calls),[]);
    await page.evaluate(()=>{window.location.hash='access_token=synthetic-never-sent';});await mount('confirm');
    await page.getByRole('button',{name:'確認我的電子郵件'}).waitFor();await page.waitForFunction(()=>!location.hash);
    assert.deepEqual(await page.evaluate(()=>(window as unknown as {calls:string[]}).calls),[]);
    await page.getByRole('button',{name:'確認我的電子郵件'}).click();
    assert.deepEqual(await page.evaluate(()=>(window as unknown as {calls:string[]}).calls),['confirm']);
    // MGT-159: the password in another browser. The button waits for the tick; each answer stands at its field, and what was typed stays.
    await page.evaluate(()=>{(window as unknown as {calls:string[]}).calls=[];});await mount('password');
    await page.getByText('你可能換了裝置或瀏覽器，請重新設定密碼，再繼續建立公司。註冊時填寫的密碼不會沿用。',{exact:true}).waitFor();
    const save=page.getByRole('button',{name:'儲存並繼續',exact:true}),fields=page.locator('input[type=password]');
    assert.equal(await save.isDisabled(),true);assert.equal(await page.getByRole('checkbox').isChecked(),false);
    assert.deepEqual(await fields.evaluateAll(all=>all.map(field=>(field as HTMLInputElement).autocomplete)),['new-password','new-password']);
    await fields.nth(0).fill('Synthetic1');await fields.nth(1).fill('Synthetic2');await page.getByRole('checkbox').check();
    for(const [text,field] of [['密碼不符合規則。請改成至少 8 個字元，並同時包含英文字母與數字。',0],['不要用常見密碼',0],['兩次密碼不一致。請再輸入一次。',1]] as const){
      await save.click();const alert=page.getByRole('alert').filter({hasText:text});await alert.waitFor();
      assert.equal(await alert.count(),1);assert.equal(await fields.nth(field).getAttribute('aria-describedby'),await alert.getAttribute('id'));
      assert.deepEqual(await fields.evaluateAll(all=>all.map(input=>(input as HTMLInputElement).value)),['Synthetic1','Synthetic2']);
    }
    await save.click();await page.waitForFunction(()=>(window as unknown as {calls:string[]}).calls.length===4);
    await save.click();await page.getByText('沒有存成功，請再試一次。',{exact:true}).waitFor();
    assert.deepEqual(await page.evaluate(()=>(window as unknown as {calls:string[]}).calls),Array(5).fill('password synthetic Synthetic1 on'));
    await mount('old link');await page.getByText('如果已完成確認，請直接登入。如果尚未完成，請重寄確認信。',{exact:true}).waitFor();
    assert.equal(await page.getByRole('link',{name:'登入',exact:true}).getAttribute('href'),'/login');assert.equal(await page.getByText('請按下按鈕完成確認').count(),0);
    await page.getByLabel('Email',{exact:true}).fill('someone@example.test');await page.getByRole('button',{name:'重寄確認信',exact:true}).click();
    await page.getByText('若此 Email 已註冊，系統已寄出新的確認信。',{exact:true}).waitFor();
    await mount('not sent');await page.getByText('重寄次數過多，請稍後再試。',{exact:true}).waitFor();assert.equal(await page.getByText('我們已寄出確認信到').count(),0);
    await mount('firm');assert.equal(await page.getByText('你的身分').count(),0);assert.equal(await page.locator('[name=kind]').count(),0);
    await page.getByLabel('公司名稱').fill('Retained');await page.getByLabel('聯絡人').fill('Tester');await page.getByLabel('電話').fill('0912345678');
    await page.getByLabel('公司名稱').press('Enter');assert.equal((await page.evaluate(()=>(window as unknown as {calls:string[]}).calls)).includes('create'),false);
    await mount('waiting');await page.getByText('已收到你的註冊').first().waitFor();assert.equal(await page.locator('button').count(),0);assert.equal(await page.getByText('t***@example.test',{exact:true}).count(),1);
    // Rendered page only: page.content() also includes the inline bundle, which contains the harness's literal email.
    assert.equal((await page.locator('#root').innerHTML()).includes('test@example.test'),false);
  }
});
