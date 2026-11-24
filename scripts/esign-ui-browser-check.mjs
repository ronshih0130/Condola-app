// Offline UI checks: synthetic fixtures only, no app server, DB, external requests, or real sends.
import { chromium } from '@playwright/test';
import { build } from 'esbuild';
import { readFileSync, mkdirSync } from 'node:fs';
import assert from 'node:assert/strict';

const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
import React from 'react';
import {createRoot} from 'react-dom/client';
import {EsignCardV3} from './src/components/v3/m/leases/esign-card';
const data={onlineSendBlocked:false,organization:{name:'測試公司',timezone:'Asia/Taipei',firm_kind:'firm',created_by:'admin',today:'2026-11-24',maximum:'2026-12-24'},tenants:[{contactId:'tenant-contact',name:'測試租客',joined:false}],owners:[{contactId:'owner-contact',name:'測試屋主',joined:false}],ownerOption:true,companySigners:[{id:'admin',name:'測試管理員'},{id:'manager',name:'測試經理'}],defaultCompanySigner:'admin'};
const signer={userId:'tenant',contactId:'tenant-contact',name:'測試租客',role:'tenant',represents:null,status:'pending',signedAt:null,foreign:true,documentCheckPending:true,haltedBy:false};
const online={mode:'online',caseId:'case',versionId:'version',v3:true,state:'open',halted:null,pair:'company_tenant',signBy:'2026-12-24T16:00:00Z',signers:[signer],selfSign:false,canVoid:true,resend:null};
const root=createRoot(document.getElementById('root'));
let serial=0;
window.calls=[];window.refreshes=0;
window.mount=(mode='send',role='admin')=>root.render(<EsignCardV3 key={++serial} leaseId="lease" role={role} data={data} log={[]} view={mode==='send'?{mode:'none',canVoid:false}:online}
 send={async f=>{window.calls.push({type:'send',pair:f.get('pair'),signBy:f.get('signBy'),company:f.get('companySignerId'),foreign:f.getAll('foreign'),pdf:f.get('pdf').name});return {ok:false,error:'errors.forbidden'}}}
 step={async f=>{window.calls.push({type:f.get('step'),reason:f.get('reason'),document:f.get('documentType'),signer:f.get('signerId'),caseId:f.get('caseId'),versionId:f.get('versionId')});return {ok:true,leaseId:'lease'}}}/>);
window.mount();
` }, bundle: true, write: false, platform: 'browser', define: { 'process.env.NODE_ENV': '"production"' }, plugins: [{ name: 'offline-router', setup(b) {
  b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: 'router', namespace: 'offline' }));
  b.onLoad({ filter: /.*/, namespace: 'offline' }, () => ({ contents: 'export const useRouter=()=>({refresh(){window.refreshes++}});' }));
} }] });
const browser = await chromium.launch({ headless: true, channel: "chrome" });
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 1000 } });
  await page.route('**/*', route => route.abort());
  await page.setContent('<html data-brand="v2" data-brand-v3><body><main id="root"></main></body></html>');
  await page.addStyleTag({ content: ':root{--c-text:#182B49;--c-text-2:#586476;--c-surface:#fff;--c-brand-ink:#14325C;--c-primary:#14325C;--c-on-primary:#fff;--c-focus:#356DA6;--c-danger:#A23535}body{font-family:system-ui;margin:16px}main{max-width:850px;margin:auto}' + readFileSync('public/brand/v3/theme.css', 'utf8') + readFileSync('public/brand/v3/esign.css', 'utf8') });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const send = page.getByRole('button', { name: '送出簽署', exact: true });
  await send.waitFor();
  assert.equal(await send.isDisabled(), true);
  await page.locator('input[value="company_tenant"]').check();
  assert.equal(await page.locator('[name="signBy"]').inputValue(), '2026-12-24');
  await page.locator('[name="signBy"]').fill('2026-12-25');
  assert.equal(await page.locator('[name="signBy"]').evaluate(el => el.validity.rangeOverflow), true);
  await page.locator('[name="signBy"]').fill('2026-12-20');
  await page.getByText('更換簽署人', { exact: true }).click();
  await page.locator('select[name="companySignerId"]').selectOption('manager');
  await page.locator('input[name="foreign"][value="tenant-contact"]').check();
  await page.locator('[name="pdf"]').setInputFiles({ name: 'synthetic.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 synthetic UI fixture') });
  await send.click();
  await page.getByRole('alert').waitFor();
  assert.equal(await page.getByRole('alert').textContent(), 'needs copy');
  assert.deepEqual(await page.evaluate(() => window.calls[0]), { type: 'send', pair: 'company_tenant', signBy: '2026-12-20', company: 'manager', foreign: ['tenant-contact'], pdf: 'synthetic.pdf' });
  assert.equal(await page.locator('[name="signBy"]').inputValue(), '2026-12-20');
  assert.equal(await page.locator('[name="pdf"]').evaluate(el => el.files[0].name), 'synthetic.pdf');
  mkdirSync('artifacts/esign-ui', { recursive: true });
  await page.screenshot({ path: 'artifacts/esign-ui/send-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: 'artifacts/esign-ui/send-mobile.png', fullPage: true });
  await page.evaluate(() => window.mount('online'));
  await page.getByRole('button', { name: '核對證件', exact: true }).click();
  const doc = page.getByRole('dialog');
  await doc.waitFor();
  assert.equal(await doc.getByRole('button', { name: '確認已核對' }).isDisabled(), true);
  await doc.getByRole('radio', { name: '居留證' }).check();
  await doc.getByRole('button', { name: '確認已核對' }).click();
  await doc.waitFor({ state: 'detached' });
  assert.deepEqual(await page.evaluate(() => window.calls.at(-1)), { type: 'document', reason: null, document: 'residence_permit', signer: 'tenant', caseId: 'case', versionId: 'version' });
  assert.equal(await page.evaluate(() => document.activeElement.textContent), '核對證件');
  await page.getByRole('button', { name: '作廢此份簽署' }).click();
  await doc.waitFor();
  assert.equal(await doc.getByRole('button', { name: '作廢', exact: true }).isDisabled(), true);
  await doc.getByRole('textbox', { name: '原因' }).fill('  ');
  assert.equal(await doc.getByRole('button', { name: '作廢', exact: true }).isDisabled(), true);
  await doc.getByRole('textbox', { name: '原因' }).fill('測試原因');
  await page.screenshot({ path: 'artifacts/esign-ui/void-mobile.png', fullPage: true });
  await doc.getByRole('button', { name: '作廢', exact: true }).click();
  await doc.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => window.calls.at(-1).reason), '測試原因');
  await page.getByRole('button', { name: '簽署紀錄', exact: true }).click();
  await doc.waitFor(); await page.keyboard.press('Escape'); await doc.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => document.activeElement.textContent), '簽署紀錄');
  await page.evaluate(() => window.mount('online', 'manager'));
  await page.getByRole('button', { name: '核對證件', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: '作廢此份簽署' }).count(), 0);
  console.log('PASS: offline interaction checks; DATE payload/bounds; preserved failure form; document/void payloads; modal Escape/focus; roles; desktop/mobile overflow.');
} finally { await browser.close(); }
