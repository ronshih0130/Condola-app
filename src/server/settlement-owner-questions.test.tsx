import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SettlementEditor, type CollectRent } from '../components/v3/settlement-r3mo/editor';
import { countLines, openRentText, settledStaffCopy } from '../i18n/lanes/brand-v3-settled-staff';
import { R3MO_COPY } from '../i18n/lanes/brand-v3-r3mo';
import { partProblem, partsAsked } from '../lib/owner-report-part';
import type { R3moView } from '../lib/r3mo-ui';
import { projectOwnerReport } from './b011-r3mo-projection';
import { launchListBrowser } from './b131-render-fixtures';
import { appReact } from './mounted-browser';

// MGT-236 on 退租結算: what staff are asked before the settlement counts in the owner's report, and what they read about it.
const id = '10000000-0000-4000-8000-000000000001', second = '10000000-0000-4000-8000-000000000002';
const c = settledStaffCopy('zh-TW');
type Report = NonNullable<R3moView['ownerReport']>;
const line = (more: object = {}) => ({ lineId: id, category: '清潔', amountMinor: '3000', note: null, evidence: [], evidenceCount: 0, ...more });
const report = (more: Partial<Report> = {}): Report => ({ hasOwner: true, keeper: 'company', ask: null, answer: null, openBill: false, openRent: false, counts: [], open: [], ...more });
const view = (more: object = {}) => ({ settlementId: id, revision: '1', currency: 'TWD', minorUnit: 0, receiptSourceRevision: '1', draftVersion: 1, sentVersion: 0, lines: [line()], versions: [],
  totals: { depositMinor: '30000', totalMinor: '3000', refundedMinor: '0', toppedUpMinor: '0', remainingRefundMinor: '27000', remainingTopupMinor: '0' }, actualDeposit: { state: 'ready', amountMinor: '30000', keeper: null } satisfies R3moView['actualDeposit'], refunds: [],
  publishedPosition: null, canEditTerms: true, canPickHandover: true, ownerReport: report(), ...more }) as unknown as R3moView;
const sent = (more: object = {}) => view({ draftVersion: null, sentVersion: 1, ...more });
const markup = (v: R3moView, collect?: CollectRent) => {
  const runtime = globalThis as typeof globalThis & { React?: typeof React }, previous = runtime.React; runtime.React = React;
  try { return renderToStaticMarkup(<SettlementEditor leaseId={id} address="A" tenant="Tenant" owner="王小明" initial={{ state: 'ready', view: v }} collect={collect} />); } finally { runtime.React = previous; }
};
const asked = (html: string) => html.split('data-testid="r3mo-part"').length - 1;

test('MGT-236-AC3 此筆扣款屬於: asked at every typed deduction while the company holds the deposit, nothing chosen', () => {
  const html = markup(view({ lines: [line(), line({ lineId: second })] }));
  assert.equal(asked(html), 2);
  assert.doesNotMatch(html, /<input type="radio"[^>]*checked/, 'nothing is chosen for them');
  for (const text of [c.belongs, c.rent, c.rentHint, c.owner, c.ownerHint, c.company, c.companyHint]) assert.ok(html.includes(text), text);
  assert.ok(!html.includes(c.choosePart), 'not marked before anyone tried to send');
  const chosen = markup(view({ lines: [line({ ownerPart: 'owner' })] }));
  assert.match(chosen, /<input type="radio"[^>]*(value="owner"[^>]*checked|checked[^>]*value="owner")/);
});
test('MGT-236-AC3 a bill, registered electricity, a settlement already sent and a view without the report ask nothing', () => {
  assert.equal(asked(markup(view({ lines: [line({ sourceInvoiceId: second }), line({ lineId: second, sourceElectricityRegistrationId: second })] }))), 0);
  assert.equal(asked(markup(sent())), 0);
  assert.equal(asked(markup(view({ ownerReport: undefined }))), 0, 'switch closed, or an older server');
});
test('MGT-236-AC1b the owner holds the deposit: asked only when the deductions are more than the deposit', () => {
  const held = (total: string) => asked(markup(view({ lines: [line({ amountMinor: total })], ownerReport: report({ keeper: 'owner' }) })));
  assert.equal(held('30000'), 0);
  assert.equal(held('30001'), 1);
  assert.equal(partsAsked(null, '99999', '1'), false, 'who holds it is asked first');
});
test('MGT-236-AC3a an unpaid bill: the sentence at the line, and 租金 can only be chosen when no rent is open', () => {
  const rent = /<input type="radio"[^>]*(value="rent"[^>]*disabled|disabled[^>]*value="rent")/;
  const open = markup(view({ ownerReport: report({ openBill: true, openRent: true }) }));
  assert.ok(open.includes(c.openBill)); assert.match(open, rent);
  const electricity = markup(view({ ownerReport: report({ openBill: true }) }));
  assert.ok(electricity.includes(c.openBill)); assert.doesNotMatch(electricity, rent);
  const typed = { clientId: id, category: '清潔', amount: '3000', note: null, dirty: false };
  assert.equal(partProblem(typed, { openRent: true }), 'part');
  assert.equal(partProblem({ ...typed, ownerPart: 'rent' }, { openRent: true }), 'open_bill', 'chosen before the bill was there');
  assert.equal(partProblem({ ...typed, ownerPart: 'rent' }, { openRent: false }), null);
  assert.equal(partProblem({ ...typed, invoiceId: second }, { openRent: true }), null);
});
test('MGT-236-AC11 此筆押金目前由誰保管: only when the receipts leave it open, with the reason that applies', () => {
  assert.ok(!markup(view()).includes(c.holder));
  const missing = markup(view({ ownerReport: report({ keeper: null, ask: 'missing' }) }));
  assert.ok(missing.includes(c.holder) && missing.includes(c.missing) && !missing.includes(c.different) && missing.includes(c.holderHint));
  assert.equal(asked(missing), 0, 'where a deduction belongs is asked once the company is known to hold it');
  const different = markup(view({ ownerReport: report({ keeper: 'owner', ask: 'different', answer: 'owner' }) }));
  assert.ok(different.includes(c.different) && !different.includes(c.missing));
  assert.match(different, /<input type="radio"[^>]*(value="owner"[^>]*checked|checked[^>]*value="owner")/, 'the saved answer stays');
  assert.ok(!markup(sent({ ownerReport: report({ keeper: null, ask: 'missing' }) })).includes(c.holder));
});
test('MGT-236-AC8 where each deduction counts: months, what waits for money, rent paid to the owner, or not at all', () => {
  assert.deepEqual(countLines({ months: ['2026-11', '2026-12'], direct: false }, null, 'zh-TW'), ['計入 11 月屋主報表', '計入 12 月屋主報表']);
  assert.deepEqual(countLines({ months: ['2026-12'], direct: true }, 'NT$13,000', 'zh-TW'), ['計入 12 月屋主報表', '屋主直收', 'NT$13,000 尚未收到，收到後才計入']);
  assert.deepEqual(countLines({ months: [], direct: false }, null, 'zh-TW'), ['不計入屋主報表']);
  const counts = [{ lineId: id, months: ['2026-12'], direct: false, waitingMinor: '1000' }];
  const html = markup(sent({ ownerReport: report({ counts }) }));
  assert.ok(html.includes('計入 12 月屋主報表')); assert.ok(html.includes('NT$1,000 尚未收到，收到後才計入'));
});
test('MGT-236 a home without an owner says so once, beside the questions that stay', () => {
  const html = markup(view({ ownerReport: report({ hasOwner: false }) }));
  assert.equal(html.split(c.noOwner).length - 1, 1);
  assert.ok(!markup(view()).includes(c.noOwner));
});
test('MGT-236-AC12 rent still to be taken back: the fee only when there is one; 記錄已收取 only for those who may; who recorded it stays', () => {
  const row = { settlementId: id, ownerId: second, owner: '王小明', property: '信義路 2 樓', currency: 'TWD', minorUnit: 0, rentMinor: '20000', netMinor: '18000' };
  const open = report({ open: [row] }), collect: CollectRent = { today: '2026-12-24', action: async state => state };
  const reader = markup(sent({ ownerReport: open }));
  assert.ok(reader.includes('信義路 2 樓的退租結算更正後，尚有租金 NT$20,000 待從王小明扣回，減去管理費後為 NT$18,000。此處之後有租金時，會在屋主報表自動扣除。'));
  assert.ok(!reader.includes('記錄已收取'));
  const staff = markup(sent({ ownerReport: open }), collect);
  assert.ok(staff.includes('請自行向屋主收取 NT$18,000，再按「記錄已收取」。'));
  assert.ok(!openRentText({ property: 'P', owner: 'O', fee: false, rent: 'NT$20,000', net: 'NT$20,000' }, 'zh-TW').includes('管理費'));
  const collected = markup(sent({ ownerReport: report({ collected: [{ netMinor: '18000', on: '2026-12-24', by: '林怡君', note: '匯款', currency: 'TWD', minorUnit: 0 }] }) }));
  assert.ok(collected.includes('已收取 NT$18,000。12/24，由林怡君記錄。匯款'));
});
test('MGT-236 what the page takes from the server: only known answers, months and amounts', () => {
  const answer = { hasOwner: true, keeper: 'company', ask: null, answer: null, openBill: true, openRent: false,
    counts: [{ lineId: id, months: ['2026-12'], direct: false, waitingMinor: '0' }], open: [], collected: [] };
  assert.deepEqual(projectOwnerReport(answer), answer);
  assert.deepEqual(projectOwnerReport({ hasOwner: false, counts: [], open: [] }), { hasOwner: false, counts: [], open: [] }, 'no deposit was recorded: nothing is asked');
  for (const wrong of [{ ...answer, keeper: 'tenant' }, { ...answer, hasOwner: 'yes' }, { ...answer, counts: [{ ...answer.counts[0], months: ['2026-13'] }] }, { ...answer, counts: [{ ...answer.counts[0], waitingMinor: '1.5' }] }])
    assert.throws(() => projectOwnerReport(wrong));
});

// Mounted: pressing 送出 with something still open sends nothing, and the answers travel with the draft.
const source = (first: R3moView) => `import React from 'react'; import {createRoot} from 'react-dom/client'; import {SettlementEditor} from './src/components/v3/settlement-r3mo/editor';
const view=${JSON.stringify(first)};window.calls=[];window.refuse=null;
window.fetch=async(url,init)=>{if(init?.method!=='POST')return Response.json({state:'ready',view});
const command=JSON.parse(init.body);window.calls.push(command);view.revision=String(Number(view.revision)+1);
if(command.action==='saveDraft'){for(const l of command.lines)Object.assign(view.lines.find(x=>x.lineId===l.form.lineId),{category:l.form.category,amountMinor:l.form.amountMinor,ownerPart:l.form.ownerPart});
return Response.json({ok:true,revision:view.revision,rows:command.lines.map(l=>({clientId:l.clientId,result:{ok:true,lineId:l.form.lineId,revision:view.revision}}))});}
if(command.action==='edit'){Object.assign(view.ownerReport,{keeper:command.form.keeper,answer:command.form.keeper});return Response.json({ok:true,revision:view.revision});}
if(window.refuse){view.revision=String(Number(view.revision)-1);const refused=window.refuse;window.refuse=null;return Response.json({ok:false,reason:'owner_report',...refused});}
view.draftVersion=null;view.sentVersion=1;return Response.json({ok:true,revision:view.revision});};
createRoot(document.getElementById('root')).render(<SettlementEditor leaseId={view.settlementId} address="A" tenant="Tenant" owner="王小明" initial={{state:'ready',view:JSON.parse(JSON.stringify(view))}}/>);`;
let browser: ReturnType<typeof launchListBrowser> | undefined;
after(async () => { if (browser) await (await browser).close(); });
type Call = { action: string; form: Record<string, unknown>; lines?: { form: Record<string, unknown> }[] };
async function mounted(t: import('node:test').TestContext, first: R3moView) {
  const { chromium } = await import('playwright');
  if (!existsSync(chromium.executablePath()) && !existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')) { t.skip('No local Chromium or Chrome'); return null; }
  const { build } = await import('esbuild');
  const code = (await build({ stdin: { contents: source(first), resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, write: false, platform: 'browser', plugins: [appReact], jsx: 'automatic',
    banner: { js: 'var process = { env: { NODE_ENV: "test" } };' }, define: { 'process.env.NODE_ENV': '"test"' } })).outputFiles[0].text;
  const page = await (await (browser ??= launchListBrowser())).newPage(); t.after(() => page.close());
  await page.route('**/*', route => route.request().resourceType() === 'document' ? route.fulfill({ contentType: 'text/html', body: '<html><body><div id="root"></div></body></html>' }) : route.abort());
  await page.goto('http://127.0.0.1/'); await page.addScriptTag({ content: code });
  const root = page.locator('#root');
  return { page, root, press: async () => { await root.getByRole('button', { name: R3MO_COPY.sendAction, exact: true }).click(); },
    confirm: () => root.getByRole('dialog').getByRole('button', { name: '送出', exact: true }).click(),
    calls: () => page.evaluate(() => (window as unknown as { calls: Call[] }).calls) };
}
/** 送出, whether the page asks for confirmation first or stops at once. */
async function send(m: NonNullable<Awaited<ReturnType<typeof mounted>>>) {
  await m.press();
  if (await m.root.getByRole('dialog').count()) await m.confirm();
}
test('MGT-236-AC3/AC11 mounted: nothing is sent before both questions are answered, then the answers go first', { timeout: 120000 }, async t => {
  const m = await mounted(t, view({ ownerReport: report({ keeper: null, ask: 'missing' }) })); if (!m) return;
  await send(m); await m.root.getByText(c.chooseHolder, { exact: true }).waitFor();
  await m.root.getByRole('radio', { name: c.byCompany }).check();
  await m.root.getByTestId('r3mo-part').waitFor();
  await send(m); await m.root.getByText(c.choosePart, { exact: true }).waitFor();
  assert.deepEqual((await m.calls()).filter(x => x.action === 'send'), []);
  await m.root.getByTestId('r3mo-part').getByRole('radio', { name: c.owner }).check();
  await send(m);
  await m.page.waitForFunction(() => (window as unknown as { calls: Call[] }).calls.some(x => x.action === 'send'));
  const calls = await m.calls();
  assert.deepEqual(calls.map(x => x.action), ['saveDraft', 'edit', 'send']);
  assert.equal(calls[0].lines![0].form.ownerPart, 'owner');
  assert.equal(calls[1].form.op, 'set_keeper'); assert.equal(calls[1].form.keeper, 'company');
  assert.equal(calls[2].form.expectedRevision, '3', 'sent on what was just saved');
});
test('MGT-236-AC10 mounted: the report could not be read: its sentence, nothing sent, and the settlement goes out unchanged on the next try', { timeout: 120000 }, async t => {
  const m = await mounted(t, view({ lines: [line({ ownerPart: 'company' })] })); if (!m) return;
  await m.page.evaluate(() => { (window as unknown as { refuse: object }).refuse = { problem: 'unread' }; });
  await send(m);
  const banner = m.root.getByRole('alert').filter({ hasText: c.unread }); await banner.waitFor();
  await banner.getByRole('button').click(); await banner.waitFor({ state: 'detached' });
  await m.page.waitForFunction(() => (window as unknown as { calls: Call[] }).calls.filter(x => x.action === 'send').length === 2);
  const sends = (await m.calls()).filter(x => x.action === 'send');
  assert.equal(sends[0].form.expectedRevision, sends[1].form.expectedRevision, 'the same settlement, unchanged');
});
