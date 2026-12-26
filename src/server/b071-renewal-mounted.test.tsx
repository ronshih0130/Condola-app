import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { projectRenewal, type RenewalExtras, type RenewalState } from '../lib/b071-renewal-ui';
import { launchListBrowser } from './b131-render-fixtures';
import { appReact } from './mounted-browser';

// Mounted actual RenewalScreen (real React, real CSS); only the server-action transport is stubbed. MGT-130-AC2/AC3/
// AC5/AC6/AC9: field errors under each field with inputs kept, stale and save errors keep input, lost reply keeps the
// key, the hand-off opens only the adapter URL, P-ACC has no controls, phone width has no horizontal scroll.
const LEASE = '10000000-0000-4000-8000-000000000002', STAFF = '20000000-0000-4000-8000-000000000001', OWNER = 'owner:30000000-0000-4000-8000-000000000003';
const HANDOFF = '50000000-0000-4000-8000-000000000005';
const current = { startDate: '2026-01-01', endDate: '2026-12-31', rentMinor: '1800000', frequency: 'monthly', dueDay: 5, depositMinor: '3600000', currency: 'TWD', minorUnit: 2 };
const extras: RenewalExtras = { address: '信義路四段 120 號 2 樓', tenantName: '陳怡君', threadId: null, canWrite: true, today: '2026-11-14', recorderNames: { [STAFF]: '王怡君' }, depositMonths: '2', targetLeases: [{ start: '2026-01-01', end: '2026-12-31' }], orgToday: '2026-11-13' };
const ver = (party: string, revision: number, choice: string) => ({ party_key: party, revision, choice, source: 'staff', staff_channel: 'phone', stated_on: '2026-11-12', recorded_at: '2026-11-12T00:00:00Z', recorder_user_id: STAFF });
function state(dto: Record<string, unknown>, more: Partial<RenewalExtras> = {}): RenewalState {
  const view = projectRenewal({ status: 'ready', leaseId: LEASE, mutable: true, ready: false, intentFingerprint: 'i', fingerprint: 'f', intentRevision: 1, noticeRevision: 0, termsRevision: 0,
    tenantChoice: 'renew', owners: [{ partyKey: OWNER, name: '張先生', revision: 0, choice: 'undecided', rule: null }], history: [ver('tenant', 1, 'renew')], currentTerms: current,
    savedTerms: null, notice: null, depositState: 'none', depositPolicy: { regional_enabled: false }, ...dto }, { ...extras, ...more });
  assert.ok(view); return { state: 'ready', view };
}
const ruleOwner = [{ partyKey: OWNER, name: '張先生', revision: 0, choice: 'renew', rule: 'delegate_notify', ruleRevision: 0 }];
const saved = { inputs: { startDate: '2027-01-01', months: '12', rent: '18500', dueDay: '5', depositMonths: '2' }, revision: 1, deposit_override_reason: null };
const scenarios: Record<string, RenewalState> = {
  intent: state({}), accountant: state({ owners: ruleOwner, savedTerms: saved, ready: true }, { canWrite: false }),
  terms: state({ owners: ruleOwner }),
  rule: state({ owners: [{ partyKey: OWNER, name: '張先生', revision: 0, choice: 'undecided', rule: 'delegate_unless_lower', ruleRevision: 1 }] }),
  ownerRecorded: state({ owners: [{ partyKey: OWNER, name: '張先生', revision: 1, choice: 'renew', rule: 'delegate_unless_lower', ruleRevision: 1 }], history: [ver('tenant', 1, 'renew'), ver(OWNER, 1, 'renew')], savedTerms: saved, ready: true, fingerprint: 'f-owner-recorded' }), // S1's fingerprint moves with every intent revision
  proposalSaved: state({ owners: [{ partyKey: OWNER, name: '張先生', revision: 0, choice: 'undecided', rule: 'delegate_unless_lower', ruleRevision: 1 }], savedTerms: { ...saved, inputs: { ...saved.inputs, rent: '17000' } }, termsRevision: 1, proposalEditable: true, fingerprint: 'fp-proposal-saved' }),
  ruleApproved: state({ owners: [{ partyKey: OWNER, name: '張先生', revision: 0, choice: 'renew', rule: 'delegate_unless_lower', ruleRevision: 1 }], savedTerms: saved, ready: true }), create: state({ owners: ruleOwner, savedTerms: saved, ready: true }), error: { state: 'error' },
};
const source = `import React from 'react';import {createRoot} from 'react-dom/client';import {RenewalScreen} from './src/components/v3/m/renewal/screen';
window.calls=[];window.responses=[];window.checks=[];window.reads=0;window.scenarios=${JSON.stringify(scenarios)};
const scenario=new URL(location.href).searchParams.get('scenario');window.scenario=scenario;
function Mounted(){React.useEffect(()=>{window.mounted=true;},[]);return <RenewalScreen leaseId="${LEASE}" locale="zh-TW" calendar="gregorian" homeHref="/m" initial={window.scenarios[scenario==='phone'?'create':scenario]}/>;}
createRoot(document.getElementById('root')).render(<Mounted/>);`;
const transport = `const next=async(kind,input)=>{window.calls.push({kind,input:structuredClone(input)});const r=window.responses.shift();if(r==='lost')throw Error('lost reply');return r??{status:'saved',revision:2};};
export async function actionRecordRenewalIntent(input){return next('intent',input);}
export async function actionSaveRenewalTerms(input){return next('terms',input);}
export async function actionCompareRenewalTerms(input){window.calls.push({kind:'check',input:structuredClone(input)});return window.checks.shift()??{status:'ready',fingerprint:'fp-'+window.calls.length};}
export async function actionReadRenewal(input){window.reads++;window.calls.push({kind:'read',input});return window.scenarios[window.nextRead||'create'];}
export async function actionOpenRenewalCreate(input){window.calls.push({kind:'open',input});sessionStorage.setItem('open',JSON.stringify(input));const r=window.responses.shift();return r??{error:'',handoffId:'${HANDOFF}'};}
export async function actionCreateRenewalLease(){throw Error('not on this page');}`;
let bundled: Promise<string> | undefined;
const bundle = () => bundled ??= (async () => {
  const { build } = await import('esbuild');
  const result = await build({ stdin: { contents: source, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, write: false, platform: 'browser', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"test"' }, banner: { js: 'var process={env:{NODE_ENV:"test"}};' },
    plugins: [appReact, { name: 'server-transport', setup(b) { b.onLoad({ filter: /b071-renewal(?:-ui)?-actions\.ts$/ }, () => ({ contents: transport, loader: 'ts' })); } }] });
  return result.outputFiles[0].text;
})();
let browser: Awaited<ReturnType<typeof launchListBrowser>> | undefined;
after(async () => { await browser?.close(); });
type W = { mounted: boolean; calls: { kind: string; input: Record<string, unknown> }[]; responses: unknown[]; checks: unknown[]; reads: number };

test('MGT-130-AC9 browser bundle contains no server database code', async () => {
  const code = await bundle();
  assert.match(code, /v3-rnw/); assert.doesNotMatch(code, /b071_record_party_intent|b071_save_renewal_terms|SELECT app\./);
});
for (const mode of ['intent', 'decline', 'lost', 'error-intent', 'terms', 'lost-terms', 'error-terms', 'rule-lower', 'rule-approved-lower', 'rule-lower-then-recorded', 'proposal-save', 'create', 'create-stale', 'accountant', 'error', 'phone'] as const)
test(`MGT-130 mounted ${mode}`, { timeout: 60000 }, async t => {
  const code = await bundle();
  browser ??= await launchListBrowser();
  const page = await browser.newPage({ viewport: mode === 'phone' ? { width: 375, height: 812 } : { width: 1280, height: 900 } });
  t.after(() => page.close());
  await page.route('**/*', r => r.request().url().startsWith('http://127.0.0.1/') ? r.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="zh-Hant" data-brand="v2" data-brand-v3=""><body><div id="root"></div></body></html>' }) : r.abort());
  const scenario = mode === 'decline' || mode === 'lost' || mode === 'error-intent' ? 'intent' : mode === 'create-stale' ? 'create' : mode === 'lost-terms' || mode === 'error-terms' ? 'terms' : (mode === 'rule-lower' || mode === 'proposal-save') ? 'rule' : mode === 'rule-approved-lower' || mode === 'rule-lower-then-recorded' ? 'ruleApproved' : mode;
  await page.goto('http://127.0.0.1/?scenario=' + scenario);
  for (const sheet of ['theme.css', 'data-tokens.css', 'renewal.css']) await page.addStyleTag({ content: readFileSync('public/brand/v3/' + sheet, 'utf8') });
  await page.addScriptTag({ content: code });
  await page.waitForFunction(() => (window as unknown as W).mounted === true);
  const root = page.locator('#root');
  const calls = () => page.evaluate(() => (window as unknown as W).calls);
  const respond = (...r: unknown[]) => page.evaluate(list => { (window as unknown as W).responses.push(...list); }, r);
  const owner = root.locator(`[data-party="${OWNER}"]`);
  if (mode === 'accountant') { await root.getByText('租客・陳怡君').waitFor(); assert.equal(await root.getByRole('button').count(), 0); assert.equal(await root.locator('form').count(), 0); return; }
  if (mode === 'error') {
    await root.getByText('目前無法載入，請再試一次。').waitFor();
    await root.getByRole('button', { name: '再試一次' }).click();
    await root.getByText('租客・陳怡君').waitFor();
    assert.equal((await calls()).filter(c => c.kind === 'read').length, 1); return;
  }
  if (mode === 'phone') {
    await root.getByRole('button', { name: '建立續約租約' }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'no horizontal page scroll at 375px');
    for (const box of await root.locator('button, a').evaluateAll(els => els.map(e => e.getBoundingClientRect().height))) assert.ok(box >= 44, `44px target (${box})`);
    return;
  }
  if (mode === 'intent' || mode === 'decline' || mode === 'lost' || mode === 'error-intent') {
    const record = owner.getByRole('button', { name: '記下意向' });
    assert.equal(await record.isDisabled(), true, 'needs an intent and a source first');
    await owner.getByRole('radio', { name: mode === 'decline' ? '不續約' : '要續約', exact: true }).check();
    await owner.getByRole('radio', { name: '電話', exact: true }).check();
    await owner.getByLabel(mode === 'decline' ? '通知日期' : '日期', { exact: true }).fill('');
    if (mode === 'decline') await owner.getByText('一方提出退租，不代表其他人已經同意。').waitFor();
    await record.click();
    await owner.getByText('請填日期。').first().waitFor();
    assert.equal(await owner.getByLabel(mode === 'decline' ? '通知日期' : '日期', { exact: true }).getAttribute('aria-invalid'), 'true');
    assert.deepEqual(await calls(), [], 'client validation sends nothing');
    await owner.getByLabel(mode === 'decline' ? '通知日期' : '日期', { exact: true }).fill('2026-11-13');
    if (mode === 'decline') await owner.getByLabel('預計搬出日', { exact: true }).fill('2027-01-10');
    await respond(mode === 'lost' ? 'lost' : mode === 'error-intent' ? { status: 'error' } : { status: 'conflict' });
    await record.click();
    await owner.getByText(mode === 'lost' || mode === 'error-intent' ? '沒有存成功，請再試一次。' : '狀態已變更，請重新整理。').waitFor();
    assert.equal(await owner.getByLabel(mode === 'decline' ? '通知日期' : '日期', { exact: true }).inputValue(), '2026-11-13', 'input kept');
    assert.equal(await owner.locator('input[value="phone"]').isChecked(), true);
    await record.click();
    await page.waitForFunction(() => (window as unknown as W).reads === 1);
    const [first, second] = (await calls()).filter(c => c.kind === 'intent');
    assert.deepEqual({ ...first.input, requestId: undefined }, { leaseId: LEASE, partyKey: OWNER, expectedRevision: 0, noticeRevision: 0, fingerprint: 'i', choice: mode === 'decline' ? 'decline' : 'renew',
      staffChannel: 'phone', statedOn: '2026-11-13', ...(mode === 'decline' ? { plannedOn: '2027-01-10' } : {}), requestId: undefined });
    if (mode === 'lost' || mode === 'error-intent') assert.equal(second.input.requestId, first.input.requestId, 'lost reply or uncertain {status:error}: same key for the exact retry');
    else assert.notEqual(second.input.requestId, first.input.requestId, 'a definitive refusal releases the key');
    return;
  }
  if (mode === 'terms') {
    const form = root.getByTestId('renewal-terms-form');
    assert.equal(await root.getByRole('button', { name: '建立續約租約' }).isDisabled(), true);
    await form.getByRole('button', { name: '儲存' }).click();
    await form.getByText('請填日期。').waitFor();
    await form.getByText('租期（月）未完成，請確認後再繼續。').waitFor();
    assert.equal(await form.getByLabel('月租', { exact: true }).inputValue(), '18000', 'other inputs kept');
    await form.getByLabel('起租日', { exact: true }).fill('2026-12-01'); await form.getByLabel('租期（月）', { exact: true }).fill('12');
    await form.getByRole('button', { name: '儲存' }).click();
    await form.getByText('此房間在 2026-01-01–2026-12-31 已有租約').waitFor();
    assert.deepEqual(await calls(), [], 'overlap with the old lease is refused before any write');
    await form.getByLabel('起租日', { exact: true }).fill('2027-01-01'); await form.getByLabel('月租', { exact: true }).fill('18500');
    await page.evaluate(() => { (window as unknown as W).checks.push({ status: 'invalid', fields: { rent: 'amountRequired' } }, { status: 'conflict' }); });
    await form.getByRole('button', { name: '儲存' }).click();
    await form.getByText('請填金額。').waitFor();
    assert.equal(await form.getByLabel('月租', { exact: true }).getAttribute('aria-invalid'), 'true', 'server AC5 error under its field');
    await form.getByRole('button', { name: '儲存' }).click();
    await form.getByText('狀態已變更，請重新整理。').waitFor();
    assert.equal(await form.getByLabel('月租', { exact: true }).inputValue(), '18500');
    await form.getByRole('button', { name: '儲存' }).click();
    await page.waitForFunction(() => (window as unknown as W).reads === 1);
    const checks = (await calls()).filter(c => c.kind === 'check'), terms = (await calls()).filter(c => c.kind === 'terms');
    assert.equal(checks.length, 3); assert.equal(terms.length, 1, 'refused checks never reach the save');
    assert.deepEqual(checks[2].input, { leaseId: LEASE, inputs: { startDate: '2027-01-01', months: '12', rent: '18500', dueDay: '5', depositMonths: '2' }, depositReason: '', base: { termsRevision: 0, noticeRevision: 0, parties: `tenant:1,${OWNER}:0` } });
    assert.deepEqual({ ...terms[0].input, requestId: undefined }, { leaseId: LEASE, requestId: undefined, fingerprint: 'fp-3', inputs: checks[2].input.inputs, depositReason: '' });
    return;
  }
  if (mode === 'proposal-save') {
    // OWN-36-AC1 R2: only the explicit save publishes the proposal, even though create is not ready.
    const form = root.getByTestId('renewal-terms-form');
    await form.getByLabel('起租日', { exact: true }).fill('2027-01-01');
    await form.getByLabel('租期（月）', { exact: true }).fill('12');
    await form.getByLabel('月租', { exact: true }).fill('17000');
    assert.deepEqual(await calls(), [], 'typing is not publication');
    await page.evaluate(owner => {
      (window as unknown as W).checks.push({ status: 'not_ready', fingerprint: 'fp-proposal', reason: 'owner', ruleOwners: [owner] });
      (window as unknown as { nextRead: string }).nextRead = 'proposalSaved';
    }, OWNER);
    await form.getByRole('button', { name: '儲存' }).click();
    await owner.getByTestId('renewal-rule-lower').waitFor();
    const callsAfter = await calls();
    assert.deepEqual(callsAfter.map(c => c.kind), ['check', 'terms', 'read']);
    assert.equal(callsAfter[1].input.fingerprint, 'fp-proposal');
    assert.equal((callsAfter[1].input.inputs as { rent: string }).rent, '17000');
    assert.equal(await root.getByRole('button', { name: '建立續約租約' }).count(), 0);
    await root.getByRole('button', { name: '修改新條件' }).click();
    assert.equal(await root.getByTestId('renewal-terms-form').getByLabel('月租', { exact: true }).inputValue(), '17000');
    return;
  }
  if (mode === 'rule-lower') {
    // hub #234 (b): the checked new rent is lower than now → inputs kept, owner stays 尚未決定, the approved line moves
    // from above the editor to the owner card above 記下意向; nothing is saved and there is no skip button.
    const form = root.getByTestId('renewal-terms-form');
    await root.getByText('依屋主的規則，新租金不低於現在就交給管理方。請先填新條件。').waitFor();
    await form.getByLabel('起租日', { exact: true }).fill('2027-01-01'); await form.getByLabel('租期（月）', { exact: true }).fill('12');
    await form.getByLabel('月租', { exact: true }).fill('17000');
    const buttons = await root.getByRole('button').count();
    await page.evaluate(owner => { (window as unknown as W).checks.push({ status: 'not_ready', reason: 'owner', ruleOwners: [owner] }); }, OWNER);
    await form.getByRole('button', { name: '儲存' }).click();
    await owner.getByText('新租金比現在低，依屋主的規則需由屋主決定。如屋主已同意，請記下意向。').waitFor();
    assert.equal(await root.getByText('依屋主的規則，新租金不低於現在就交給管理方。請先填新條件。').count(), 0);
    assert.equal(await form.getByLabel('月租', { exact: true }).inputValue(), '17000', 'inputs kept');
    assert.equal(await owner.locator('[data-manager-status="尚未決定"]').count(), 1);
    assert.equal(await root.getByRole('button').count(), buttons, 'no new (skip) button');
    assert.equal((await calls()).filter(c => c.kind === 'terms').length, 0, 'nothing saved');
    const line = await owner.getByTestId('renewal-rule-lower').boundingBox(), record = await owner.getByRole('button', { name: '記下意向' }).boundingBox();
    assert.ok(line && record && line.y < record.y, 'the line is above 記下意向');
    return;
  }
  if (mode === 'rule-approved-lower' || mode === 'rule-lower-then-recorded') {
    // Review regression (owner-rule copy): saved 18,500 was rule-approved (依授權規則：交給管理方); lowering to 17,000 is
    // refused for that owner → the card must flip to 尚未決定 with line (b) above an open 記下意向 form, like the
    // never-accepted case. Inputs kept; no skip button; the CMP lead and 接下來 hide; nothing is saved.
    await owner.locator('[data-manager-status="依授權規則：交給管理方"]').waitFor();
    assert.equal(await owner.getByRole('button', { name: '記下意向' }).count(), 0, 'rule-approved: no open form yet');
    await root.getByRole('button', { name: '修改新條件' }).click();
    const form = root.getByTestId('renewal-terms-form');
    await form.getByLabel('月租', { exact: true }).fill('17000');
    await page.evaluate(owner => { (window as unknown as W).checks.push({ status: 'not_ready', reason: 'owner', ruleOwners: [owner] }); }, OWNER);
    await form.getByRole('button', { name: '儲存' }).click();
    await owner.getByText('新租金比現在低，依屋主的規則需由屋主決定。如屋主已同意，請記下意向。').waitFor();
    const probe = {
      lowerLineShown: await owner.getByTestId('renewal-rule-lower').count() === 1,
      ownerUndecided: await owner.locator('[data-manager-status="尚未決定"]').count() === 1,
      ownerStillRuleApproved: await owner.locator('[data-manager-status="依授權規則：交給管理方"]').count() > 0,
      recordIntentShown: await owner.getByRole('button', { name: '記下意向' }).count() === 1,
    };
    assert.deepEqual(probe, { lowerLineShown: true, ownerUndecided: true, ownerStillRuleApproved: false, recordIntentShown: true });
    const line = await owner.getByTestId('renewal-rule-lower').boundingBox(), record = await owner.getByRole('button', { name: '記下意向' }).boundingBox();
    assert.ok(line && record && line.y < record.y, 'the line is above 記下意向');
    assert.equal(await form.getByLabel('月租', { exact: true }).inputValue(), '17000', 'inputs kept');
    const names = await root.getByRole('button').allInnerTexts();
    assert.deepEqual(names.filter(n => !['修改', '記下意向', '儲存', '取消', '建立續約租約'].includes(n.trim())), [], 'no skip or other new button');
    assert.equal(await root.getByText('兩方都要續約：確認新條件，再建立續約租約。').count(), 0);
    assert.equal(await root.getByRole('heading', { name: '接下來' }).count(), 0);
    assert.equal((await calls()).filter(c => c.kind === 'terms').length, 0, 'nothing saved');
    if (mode === 'rule-approved-lower') return;
    // Review r2 regression: staff confirmed with the owner and record 要續約 via 記下意向. The fresh server read shows the
    // explicit staff intent, so the local lower-rent override must clear: 要續約, and CMP / 建立續約租約 follow the server.
    await page.evaluate(() => { (window as unknown as { nextRead: string }).nextRead = 'ownerRecorded'; });
    await owner.getByRole('radio', { name: '要續約', exact: true }).check();
    await owner.getByRole('radio', { name: '電話', exact: true }).check();
    await owner.getByRole('button', { name: '記下意向' }).click();
    await page.waitForFunction(() => (window as unknown as W).reads === 1);
    await root.getByText('兩方都要續約：確認新條件，再建立續約租約。').waitFor();
    const after = {
      renderedStatuses: await owner.locator('[data-manager-status]').evaluateAll(els => els.map(e => e.getAttribute('data-manager-status'))),
      lowerLine: await root.getByTestId('renewal-rule-lower').count(),
      cmpGate: await root.getByRole('button', { name: '建立續約租約' }).isEnabled(),
      next: await root.getByRole('heading', { name: '接下來' }).count(),
    };
    assert.deepEqual(after, { renderedStatuses: ['要續約'], lowerLine: 0, cmpGate: true, next: 1 });
    assert.equal((await calls()).filter(c => c.kind === 'intent')[0].input.partyKey, OWNER);
    return;
  }
  if (mode === 'lost-terms' || mode === 'error-terms') {
    // Review r1 #2 regression (mounted): the save commits but its reply is lost; the retry re-sends the SAME request id
    // and the SAME compared fingerprint (no new compare), so S1 replays instead of reporting a conflict.
    const form = root.getByTestId('renewal-terms-form');
    await form.getByLabel('起租日', { exact: true }).fill('2027-01-01'); await form.getByLabel('租期（月）', { exact: true }).fill('12');
    // lost-terms: the browser promise rejects. error-terms (review r2): the server returns {status:'error'} after an
    // uncertain commit; both keep the request id + compared fingerprint for the identical retry.
    await respond(mode === 'lost-terms' ? 'lost' : { status: 'error' });
    await form.getByRole('button', { name: '儲存' }).click();
    await form.getByText('沒有存成功，請再試一次。').waitFor();
    assert.equal(await form.getByLabel('起租日', { exact: true }).inputValue(), '2027-01-01', 'input kept');
    await form.getByRole('button', { name: '儲存' }).click();
    await page.waitForFunction(() => (window as unknown as W).reads === 1);
    const all = await calls();
    const [first, second] = all.filter(c => c.kind === 'terms');
    assert.equal(all.filter(c => c.kind === 'check').length, 1, 'the retry does not re-compare');
    assert.equal(second.input.requestId, first.input.requestId); assert.equal(second.input.fingerprint, first.input.fingerprint);
    assert.deepEqual(second.input.inputs, first.input.inputs);
    return;
  }
  // create / create-stale: the CTA issues the opaque handoff, then opens only the adapter URL.
  if (mode === 'create-stale') await respond({ error: 'b071.conflict' });
  const nav = mode === 'create' ? page.waitForRequest(r => r.url().includes('/m/leases/new/renewal/')) : null;
  await root.getByRole('button', { name: '建立續約租約' }).click();
  if (nav) {
    assert.equal((await nav).url(), `http://127.0.0.1/m/leases/new/renewal/${HANDOFF}`);
    assert.deepEqual(JSON.parse(await page.evaluate(() => sessionStorage.getItem('open') ?? 'null')), { leaseId: LEASE, termsRevision: 1, fingerprint: 'f' });
  } else {
    await root.getByText('狀態已變更，請重新整理。').waitFor();
    assert.equal(page.url(), 'http://127.0.0.1/?scenario=create');
  }
});
