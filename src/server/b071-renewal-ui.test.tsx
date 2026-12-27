import { withoutMgt172HostEdits } from "./mgt172-reviewed-edits";
import { withoutCopyC2Edits } from "./copy-limits-reviewed-edits";
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { FlowError } from './errors';
import { RenewalScreen } from '../components/v3/m/renewal/screen';
import { projectRenewal, type RenewalExtras, type RenewalState } from '../lib/b071-renewal-ui';
import { B071_HOST_BASE, B071_HOST_EDITS, withoutB071HostEdits } from './b071-renewal-reviewed-edits';

// Spec-Change: 07-brand/brand-3.0-1113/stories.md MGT-130 + Design Session #219/#220/#221/#223 (OQ-2: the 3.0 page
// supersedes the legacy lane on the same URL only when brand_v3 AND lease_renewal are both ON).
const read = (p: string) => readFileSync(p, 'utf8');
const base = (p: string) => execFileSync('git', ['show', `${B071_HOST_BASE}:${p}`], { encoding: 'utf8' });
const requireHere = createRequire(import.meta.url);
const ORG = '10000000-0000-4000-8000-000000000001', LEASE = '10000000-0000-4000-8000-000000000002', STAFF = '20000000-0000-4000-8000-000000000001';
const OWNER = 'owner:30000000-0000-4000-8000-000000000003', THREAD = '40000000-0000-4000-8000-000000000004';
function compile(source: string, mocks: Record<string, unknown>, dir = 'src') {
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function('require', 'exports', code)((name: string) => {
    if (name === "next/link") name = "@/components/link"; // Historical source uses the original module.
    if (name in mocks) return mocks[name];
    if (['react', 'react/jsx-runtime'].includes(name)) return requireHere(name);
    if (name.startsWith('@/')) return requireHere(path.resolve('src', name.slice(2)));
    if (name.startsWith('.')) return requireHere(path.resolve(dir, name));
    throw new Error(`Unmocked dependency: ${name}`);
  }, exports);
  return exports;
}
const thenable = (calls: string[], id = LEASE) => ({ then: (resolve: (v: unknown) => void) => { calls.push('params'); resolve({ id }); } });
const notFound = (calls: string[]) => () => { calls.push('404'); throw Error('NEXT_NOT_FOUND'); };

/* ---------- §6 lane matrix through the REAL host page and the REAL parent layout ---------- */
type Lane = 'off' | 'legacy' | 'v3';
function hostMocks(lane: Lane, calls: string[], withLane: boolean) {
  return {
    '@/components/link': { __esModule: true, default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> },
    'next/navigation': { notFound: notFound(calls) },
    '@/components/renewal-comparison': { RenewalComparison: (p: { leaseId: string; fingerprint: string }) => <div data-legacy={p.leaseId} data-fp={p.fingerprint} /> },
    '@/server/consent-gate': { requireCurrentConsent: async () => { calls.push('consent'); } },
    '@/server/renewal-comparison': { renewalComparisonView: async (_s: unknown, id: string) => { calls.push('legacy-view'); return { terms: {}, fingerprint: 'f'.repeat(64) + id.slice(0, 1) }; } },
    '@/server/session': { getSession: async () => { calls.push('session'); return { orgId: ORG, kind: 'staff', role: 'admin', locale: 'zh-TW', calendar: 'gregorian' }; } },
    // MGT-180-AC2 redirect: its own tests are in mgt180.test.tsx; here it never redirects.
    '@/server/mgt180-old-routes': { mgt180RenewalOldRoute: async () => undefined },
    ...(withLane ? {
      '@/server/b071-renewal-lane': { renewalLane: async () => { calls.push('lane'); return lane; } },
      '@/components/v3/m/renewal/page': { RenewalPageV3: ({ params }: { params: unknown }) => { calls.push('v3'); return <section data-v3={String(Boolean(params))} />; } },
    } : {}),
  };
}
const PAGE = 'src/app/m/leases/[id]/renewal/page.tsx', LAYOUT = 'src/app/m/leases/[id]/layout.tsx', LEASE_PAGE = 'src/app/m/leases/[id]/page.tsx';
async function runPage(source: string, lane: Lane, withLane: boolean, calls: string[]) {
  const mod = compile(source, hostMocks(lane, calls, withLane));
  return (mod.default as (p: unknown) => Promise<React.ReactElement>)({ params: thenable(calls) });
}
function layoutMocks(lane: Lane, renewalPath: boolean, calls: string[], withLane: boolean) {
  return {
    'next/navigation': { notFound: notFound(calls) },
    '@/server/consent-gate': { requireCurrentConsent: async () => { calls.push('consent'); } },
    '@/server/session': { getSession: async () => { calls.push('session'); return { orgId: ORG, kind: 'staff', role: 'admin', locale: 'zh-TW' }; } },
    '@/server/esign/access': { EsignUnavailable: class extends Error {}, esignEnabled: () => true, management: () => true, esignAvailableFor: async () => { calls.push('esign-available'); return true; } },
    '@/server/esign/flow': { esignFlow: { list: async () => { calls.push('esign-list'); return {}; } } },
    '@/server/brand-v3': { brandV3EnabledForOrg: async () => { calls.push('brand'); return lane === 'v3'; } },
    '@/components/esign-section': { EsignSection: () => <aside data-esign="" /> },
    '@/server/paper-contract-v3': { paperContractAvailableFor: async () => { calls.push('paper'); return false; } },
    ...(withLane ? { '@/server/b071-renewal-lane': compile(read('src/server/b071-renewal-lane.ts'), {
      react: { cache: <T,>(fn: T) => fn },
      'next/headers': { headers: async () => new Headers({ 'x-pathname': renewalPath ? `/m/leases/${LEASE}/renewal` : `/m/leases/${LEASE}` }) },
      './session': { getSession: async () => { calls.push('session'); return { orgId: ORG }; } },
      './db': { query: async () => { calls.push('lane-flag'); return { rows: [{ on: lane !== 'off' }] }; } },
      './brand-v3': { brandV3EnabledForOrg: async () => { calls.push('lane-brand'); return lane === 'v3'; } },
    }) } : {}),
  };
}
async function runLayout(source: string, lane: Lane, renewalPath: boolean, calls: string[], withLane: boolean, children: React.ReactNode) {
  const mod = compile(source, layoutMocks(lane, renewalPath, calls, withLane));
  return (mod.default as (p: unknown) => Promise<React.ReactNode>)({ children, params: thenable(calls) });
}
const html = (node: React.ReactNode) => renderToStaticMarkup(<>{node}</>);
const laneCalls = (calls: string[]) => calls.filter(c => !['lane', 'lane-flag', 'lane-brand'].includes(c));

test('B-071 §6 host page: off → 404 before params; legacy byte-identical to c22020a6; v3 supersedes legacy exactly once', async () => {
  const before: string[] = [], legacyBase = await runPage(base(PAGE), 'legacy', false, before);
  for (const lane of ['off', 'legacy', 'v3'] as const) {
    const calls: string[] = [];
    if (lane === 'off') { await assert.rejects(runPage(read(PAGE), lane, true, calls), /NEXT_NOT_FOUND/); assert.deepEqual(calls, ['consent', 'session', 'lane', '404']); continue; }
    const out = await runPage(read(PAGE), lane, true, calls);
    if (lane === 'legacy') { assert.equal(html(out), html(legacyBase)); assert.deepEqual(laneCalls(calls), before); assert.ok(calls.indexOf('lane') < calls.indexOf('params')); }
    else { assert.equal(html(out), '<section data-v3="true"></section>'); assert.deepEqual(calls, ['consent', 'session', 'lane', 'v3']); }
  }
});

test('B-071 §6 real parent layout + page composition: renewal route isolated before params/e-sign for off and v3; legacy and other routes unchanged', async () => {
  for (const lane of ['off', 'legacy', 'v3'] as const) for (const renewalPath of [true, false]) {
    const calls: string[] = [], was: string[] = [];
    const out = await runLayout(read(LAYOUT), lane, renewalPath, calls, true, <p>page</p>);
    const prior = await runLayout(base(LAYOUT), lane, renewalPath, was, false, <p>page</p>);
    if (renewalPath && lane !== 'legacy') {
      assert.equal(html(out), '<p>page</p>');
      assert.deepEqual(calls, ['consent', 'session', 'lane-flag', ...(lane === 'v3' ? ['lane-brand'] : [])], `${lane}: nothing read before the lane`);
    } else {
      assert.equal(html(out), html(prior), `${lane} ${renewalPath}`);
      assert.deepEqual(calls.filter((c, i) => !(renewalPath && c === 'session' && i < calls.indexOf('lane-flag'))).filter(c => !['lane', 'lane-flag', 'lane-brand'].includes(c)), was);
      if (!renewalPath) assert.ok(!calls.includes('lane-flag'), 'non-renewal routes never consult the renewal lane');
    }
  }
  // Composition, both selected lanes: the page rendered inside the real layout.
  for (const lane of ['legacy', 'v3'] as const) {
    const calls: string[] = [], was: string[] = [];
    const composed = html(await runLayout(read(LAYOUT), lane, true, calls, true, await runPage(read(PAGE), lane, true, calls)));
    if (lane === 'v3') { assert.equal(composed, '<section data-v3="true"></section>'); assert.ok(!calls.includes('esign-list') && !calls.includes('legacy-view')); }
    else assert.equal(composed, html(await runLayout(base(LAYOUT), lane, true, was, false, await runPage(base(PAGE), lane, false, was))));
  }
});

test('B-071 host edits are exact, once each, and restore c22020a6 (page, layout, lease page)', () => {
  for (const file of Object.keys(B071_HOST_EDITS)) {
    // Spec-Change: copy audit Ruling 3, Z2, Z9
    const current = withoutCopyC2Edits(file, withoutMgt172HostEdits(file,read(file)));
    assert.equal(withoutB071HostEdits(file, current), base(file).replace('import Link from "next/link";', 'import Link from "@/components/link";'), file);
    for (const [, added] of B071_HOST_EDITS[file]) {
      assert.throws(() => withoutB071HostEdits(file, current.replace(added, '')), /exactly once/);
      assert.throws(() => withoutB071HostEdits(file, current + added), /exactly once/);
    }
  }
  assert.deepEqual(Object.keys(B071_HOST_EDITS).sort(), [LAYOUT, LEASE_PAGE, PAGE].sort());
  // Spec-Change: UX review 12/07 (e), MGT-171-AC3 room-scoped wizard handoff. Only these two host edits are allowed.
  const ordinary = withoutMgt172HostEdits("src/app/m/leases/new/page.tsx", read("src/app/m/leases/new/page.tsx"));
  assert.equal(ordinary, base('src/app/m/leases/new/page.tsx')
    .replace('Promise<{ error?: string }>', 'Promise<{ error?: string; roomId?: string }>')
    .replace('rooms={rooms}', 'rooms={rooms}\n        initialRoomId={params.roomId}'));
});

/* ---------- MGT-130-AC1 entry and AC9 roles ---------- */
test('MGT-130-AC1/AC9 entry: off none; legacy = existing component; v3 only when AC1 holds; P-MNT and failures none', async () => {
  const run = async (lane: Lane, role: string, mutable: boolean | 'throw', kind = 'staff') => {
    const calls: string[] = [];
    const mod = compile(read('src/components/v3/m/renewal/entry.tsx'), {
      react: React, '@/components/link': { __esModule: true, default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> },
      '../../../renewal-comparison-entry': { RenewalComparisonEntry: () => { calls.push('legacy'); return <i>legacy</i>; } },
      '../../../../server/b071-renewal-lane': { renewalLane: async () => lane },
      '../../../../server/b071-renewal': { readRenewal: async (_s: unknown, input: () => unknown) => { calls.push('read'); assert.deepEqual(input(), { leaseId: LEASE }); if (mutable === 'throw') throw new FlowError('errors.forbidden'); return { mutable }; } },
    }, 'src/components/v3/m/renewal');
    const out = await (mod.RenewalEntry as (p: unknown) => Promise<React.ReactNode>)({ session: { orgId: ORG, kind, role, locale: 'zh-TW' }, leaseId: LEASE });
    return { html: html(out), calls };
  };
  assert.deepEqual(await run('off', 'admin', true), { html: '', calls: [] });
  assert.deepEqual(await run('legacy', 'admin', true), { html: '<i>legacy</i>', calls: ['legacy'] });
  for (const role of ['admin', 'manager', 'accountant']) assert.match((await run('v3', role, true)).html, new RegExp(`href="/m/leases/${LEASE}/renewal"[^>]*>續約<`));
  assert.equal((await run('v3', 'admin', false)).html, '', 'outside 60 days, ended, renewed or linked: no entry');
  assert.deepEqual(await run('v3', 'maintenance', true), { html: '', calls: [] });
  assert.deepEqual(await run('v3', 'admin', true, 'tenant'), { html: '', calls: [] });
  assert.equal((await run('v3', 'admin', 'throw')).html, '');
  assert.equal((html(await (async () => (await run('v3', 'admin', true)).html)()).match(/續約/g) ?? []).length, 1, 'exactly one entry');
});

/* ---------- RenewalPageV3: lazy input, B1-NOPERM, non-enumerating 404 ---------- */
test('MGT-130-AC9 v3 page: admission precedes params; P-MNT B1-NOPERM; foreign/missing lease notFound; read error in place', async () => {
  const run = async (admission: 'ok' | 'notFound' | 'forbidden' | 'error', dto: 'ok' | 'not_found' | 'denied' | 'error', id = LEASE) => {
    const calls: string[] = [];
    const mod = compile(read('src/components/v3/m/renewal/page.tsx'), {
      react: React, 'next/navigation': { notFound: notFound(calls) },
      '../../../../server/b071-renewal': { requireRenewalAdmission: async (s: unknown, write: boolean) => { calls.push('admission:' + write);
        if (admission === 'notFound') throw new FlowError('errors.notFound'); if (admission === 'forbidden') throw new FlowError('errors.forbidden'); if (admission === 'error') throw Error('db'); return s; } },
      '../../../../server/b071-renewal-ui': { isState: (v: { state?: unknown; status?: unknown }) => typeof v.state === 'string' && !('status' in v),
        readRenewalDto: async () => { calls.push('read'); return dto === 'ok' ? { status: 'ready' } : dto === 'not_found' ? 'not_found' : { state: dto }; },
        renewalStateFrom: async () => { calls.push('details'); return { state: 'loading' }; } },
      '../../../../server/errors': { FlowError }, '../../../../server/nav-v3': { landingV3: () => '/m/tickets' },
      '../../../../server/repair-rules': { isUuid: (v: string) => /^[0-9a-f-]{36}$/.test(v) },
      './screen': { RenewalScreen: ({ initial, homeHref }: { initial: { state: string }; homeHref: string }) => <b data-state={initial.state} data-home={homeHref} />, RenewalSkeleton: () => <i>skeleton</i> },
    }, 'src/components/v3/m/renewal');
    const page = mod.RenewalPageV3 as (p: unknown) => Promise<React.ReactNode>;
    try { return { html: html(await page({ session: { orgId: ORG, locale: 'zh-TW', calendar: 'gregorian' }, params: thenable(calls, id) })), calls }; }
    catch (error) { return { html: String(error), calls }; }
  };
  assert.deepEqual(await run('notFound', 'ok'), { html: 'Error: NEXT_NOT_FOUND', calls: ['admission:false', '404'] });
  const denied = await run('forbidden', 'ok');
  assert.match(denied.html, /data-state="denied" data-home="\/m\/tickets"/); assert.deepEqual(denied.calls, ['admission:false']);
  assert.match((await run('error', 'ok')).html, /data-state="error"/);
  assert.deepEqual((await run('ok', 'not_found')).calls, ['admission:false', 'params', 'read', '404']);
  assert.deepEqual((await run('ok', 'ok', 'not-a-uuid')).calls, ['admission:false', 'params', '404']);
  assert.match((await run('ok', 'denied')).html, /data-state="denied"/);
  assert.match((await run('ok', 'error')).html, /data-state="error"/);
  const ok = await run('ok', 'ok');
  assert.deepEqual(ok.calls.slice(0, 3), ['admission:false', 'params', 'read']);
  assert.match(ok.html, /renewal\.css/);
});

/* ---------- SSR of the approved frames ---------- */
const current = { startDate: '2026-01-01', endDate: '2026-12-31', rentMinor: '1800000', frequency: 'monthly', dueDay: 5, depositMinor: '3600000', currency: 'TWD', minorUnit: 2 };
const v = (party: string, revision: number, choice: string, source = 'staff', channel: string | null = 'phone', stated = '2026-11-12') =>
  ({ party_key: party, revision, choice, source, staff_channel: channel, stated_on: stated, recorded_at: `2026-11-${10 + revision}T00:00:00Z`, recorder_user_id: STAFF });
const extras: RenewalExtras = { address: '信義路四段 120 號 2 樓', tenantName: '陳怡君', threadId: THREAD, canWrite: true, today: '2026-11-14', recorderNames: { [STAFF]: '王怡君' }, depositMonths: '2', targetLeases: [{ start: '2026-01-01', end: '2026-12-31' }], orgToday: '2026-11-13' };
const ownerUndecided = { partyKey: OWNER, name: '張先生', revision: 0, choice: 'undecided', rule: null, ruleRevision: null, ruleDate: null };
const ownerRule = { ...ownerUndecided, choice: 'renew', rule: 'delegate_notify', ruleRevision: 0 };
function state(dto: Record<string, unknown>, more: Partial<RenewalExtras> = {}): RenewalState {
  const view = projectRenewal({ status: 'ready', leaseId: LEASE, mutable: true, ready: false, intentFingerprint: 'i', fingerprint: 'f', intentRevision: 1, noticeRevision: 0, termsRevision: 0,
    tenantChoice: 'renew', owners: [ownerUndecided], history: [v('tenant', 1, 'renew')], currentTerms: current, savedTerms: null, notice: null, depositState: 'none', depositPolicy: { regional_enabled: false }, ...dto }, { ...extras, ...more });
  assert.ok(view); return { state: 'ready', view };
}
const render = (initial: RenewalState, locale: 'zh-TW' | 'en' = 'zh-TW') => renderToStaticMarkup(<RenewalScreen leaseId={LEASE} initial={initial} locale={locale} calendar="gregorian" homeHref="/m" />);
const saved = { inputs: { startDate: '2027-01-01', months: '12', rent: '18500', dueDay: '5', depositMonths: '2' }, revision: 1, deposit_override_reason: null };

test('R3-RNW-INTENT (MGT-130-AC1–AC3): title, lead, per-party cards, 記下意向 / 修改 / 在訊息問, approved copy only', () => {
  const out = render(state({}));
  assert.match(out, />租約<\/a><span aria-hidden="true">›<\/span><a href="\/m\/leases\/[^"]+">信義路四段 120 號 2 樓</);
  assert.match(out, /<h1>陳怡君的租約 2026-12-31 到期，還有 47 天。<\/h1><p>租客和屋主的意向分開記，一方要續約不代表另一方同意。<\/p>/);
  assert.match(out, /<h2>租客・陳怡君<\/h2>.*要續約.*來源<\/span><b>電話<\/b>.*日期<\/span><b>2026-11-12<\/b>.*記錄<\/span><b>王怡君<\/b>.*>修改</);
  assert.match(out, /<h2>屋主・張先生<\/h2>.*尚未決定.*<legend>意向<\/legend>.*要續約.*不續約.*尚未決定.*<legend>從哪裡得知<\/legend>.*當面.*電話.*訊息.*其他.*>記下意向</);
  assert.match(out, /兩方都要續約時，下面才會出現新舊條件對照。/, 'exactly one owner: the two-party helper is accurate');
  // AC3: owners have no existing thread → no 在訊息問; the tenant's existing thread shows it only on 尚未決定.
  assert.doesNotMatch(out, /在訊息問/);
  const ask = render(state({ tenantChoice: 'undecided', history: [v('tenant', 1, 'undecided')] }));
  assert.match(ask, new RegExp(`href="/m/messages/${THREAD}">在訊息問</a>`));
  assert.match(ask, /「在訊息問」只打開你和陳怡君現有的對話，不會自動寄出任何東西。/);
  assert.doesNotMatch(render(state({ tenantChoice: 'undecided', history: [v('tenant', 1, 'undecided')] }, { threadId: null })), /在訊息問/);
  // No fabricated intent for a tenant who never answered; two owners → no two-party sentence, one card each.
  const fresh = render(state({ tenantChoice: null, intentRevision: 0, history: [], owners: [ownerUndecided, { ...ownerUndecided, partyKey: 'owner:30000000-0000-4000-8000-000000000009', name: '李小姐' }] }));
  assert.equal((fresh.match(/<h2>屋主・/g) ?? []).length, 2);
  assert.doesNotMatch(fresh, /兩方都要續約時/);
  assert.match(fresh, /<h2>租客・陳怡君<\/h2><span class="v3-rnw-tags"><\/span>/, 'no tag for a tenant who never answered');
  // No owner contact → no owner card.
  assert.doesNotMatch(render(state({ owners: [] })), /屋主・/);
  // The rule fallback (OQ-4): text + source 授權規則 + no date for revision 0.
  const rule = render(state({ owners: [ownerRule] }));
  assert.match(rule, /依授權規則：交給管理方.*來源<\/span><b>授權規則<\/b>/);
  assert.doesNotMatch(rule.split('屋主・張先生')[1], /日期<\/span>/);
});

test('MGT-130-AC9 P-ACC reads only: no 記下意向, 修改, 在訊息問, 建立續約租約, 修改新條件 or any button', () => {
  for (const dto of [{}, { owners: [ownerRule], savedTerms: saved, ready: true }]) {
    const out = render(state(dto, { canWrite: false }));
    assert.doesNotMatch(out, /<button|記下意向|>修改<|在訊息問|建立續約租約|修改新條件|<form/);
    assert.match(out, /租客・陳怡君/);
  }
});

test('OQ-8 historical URL: read-only, no lead line or countdown, no controls; history and old terms remain', () => {
  const out = render(state({ mutable: false, owners: [ownerRule], savedTerms: saved }, { canWrite: false }));
  assert.doesNotMatch(out, /到期，還有|租客和屋主的意向分開記|<button|<form|兩方都要續約：/);
  assert.match(out, /租客・陳怡君.*要續約/);
  assert.match(out, /NT\$18,000／月/);
});

test('R3-RNW-CMP (MGT-130-AC4/AC6/AC8): 現在 → 續約後 with 有變動, 接下來, 修改新條件, 建立續約租約; credit line omitted (OQ-7)', () => {
  const out = render(state({ owners: [ownerRule], savedTerms: saved, ready: true }));
  assert.match(out, /<h2>兩方都要續約：確認新條件，再建立續約租約。<\/h2><button type="button" class="v3-rnw-primary" data-testid="renewal-create">建立續約租約<\/button>/);
  assert.match(out, /<th scope="col">項目<\/th><th scope="col">現在<\/th><th scope="col">續約後<\/th>/);
  assert.match(out, /<th scope="row">租期<\/th><td>2026-01-01～2026-12-31<\/td><td>→ 2027-01-01～2027-12-31<\/td><td><span class="v3-wide-status v3-wide-warn" data-manager-status="有變動">/);
  assert.match(out, /<th scope="row">租金<\/th><td>NT\$18,000／月<\/td><td>→ NT\$18,500／月<\/td><td><span class="v3-wide-status v3-wide-warn" data-manager-status="有變動">/);
  assert.match(out, /<th scope="row">繳租日<\/th><td>每月 5 日<\/td><td>→ 每月 5 日<\/td><td><\/td>/);
  assert.match(out, /<th scope="row">押金<\/th><td>NT\$36,000<\/td><td>→ NT\$37,000<\/td><td><span class="v3-wide-status v3-wide-warn" data-manager-status="有變動">/);
  assert.match(out, /<h2>接下來<\/h2><p>按「建立續約租約」會打開新增租約，帶入這些條件和同一位租客。送簽前照樣檢查租客資料。<\/p><p class="v3-rnw-help">看對照、記意向都不算簽名。新租約簽完才算續約；舊租約唯讀，會連到新租約。<\/p>.*>修改新條件</);
  assert.doesNotMatch(out, /溢繳|帶到新租約|NT\$0|NT\$500/, 'OQ-7: no credit line, no placeholder amount');
  // Not ready (e.g. overlap) or no saved tuple: the hand-off stays disabled; no saved terms → the wizard-shaped editor.
  assert.match(render(state({ owners: [ownerRule], savedTerms: saved, ready: false })), /data-testid="renewal-create" disabled=""/);
  const editor = render(state({ owners: [ownerRule] }));
  assert.match(editor, /data-testid="renewal-create" disabled=""/);
  for (const label of ['起租日', '租期（月）', '月租', '每月繳租日', '幾個月租金']) assert.match(editor, new RegExp(`>${label.replace(/[()（）]/g, '.')}</label>`));
  assert.match(editor, /value="18000"/); assert.match(editor, /type="date" value=""/);
  assert.doesNotMatch(editor, /限制|limitation/i);
  // Not both renew → no comparison at all.
  assert.doesNotMatch(render(state({})), /renewal-cmp/);
});

const wv = (over: Record<string, unknown>) => ({ status: 'withdrawn', plannedOn: '2027-01-10', noticeOn: '2026-11-20', source: 'tenant_app', channel: null, giverSide: 'tenant', giverPartyKey: 'tenant', revision: 2, corrected: false, ...over });
test('R31-STAFF (TEN-57-AC6/AC8, hub #232): 租客 App + 已修改; the notice is kept as 已撤回 WITH its 預計搬出日; tones from §5', () => {
  const out = render(state({ intentRevision: 2, noticeRevision: 2, history: [v('tenant', 2, 'renew', 'tenant_app', null, '2026-11-26'), v('tenant', 1, 'decline', 'tenant_app', null, '2026-11-20')],
    notice: { managed: true, planned_on: null, source: 'tenant_app', declined: false, revision: 2 }, noticeVersion: wv({}) }));
  assert.match(out, /<h2>租客・陳怡君<\/h2><span class="v3-rnw-tags"><span class="v3-wide-status v3-wide-ok" data-manager-status="要續約">.*?要續約<\/span><span class="v3-wide-status v3-wide-mute" data-manager-status="已修改">已修改<\/span>/);
  assert.match(out, /來源<\/span><b>租客 App<\/b>.*日期<\/span><b>2026-11-26<\/b>/);
  assert.doesNotMatch(out.split('屋主・')[0], /記錄<\/span>/, 'app answers have no staff recorder');
  assert.match(out, /<h2>退租通知<\/h2><span class="v3-rnw-tags"><span class="v3-wide-status v3-wide-mute" data-manager-status="已撤回">已撤回<\/span>/);
  assert.match(out, /誰提的<\/span><b>租客・陳怡君<\/b>.*從哪裡得知<\/span><b>租客 App<\/b>.*通知日期<\/span><b>2026-11-20<\/b>.*預計搬出日<\/span><b>2027-01-10<\/b>/);
  assert.doesNotMatch(out.split('退租通知')[1], />修改</, 'a withdrawn notice is not editable');
  // Active staff-recorded notice by the same giver, corrected: 已修改, all four rows, editable by writers.
  const active = render(state({ tenantChoice: 'decline', intentRevision: 2, noticeRevision: 2, history: [v('tenant', 2, 'decline', 'staff', 'in_person', '2026-11-13'), v('tenant', 1, 'decline')],
    notice: { managed: true, planned_on: '2027-01-10', source: 'staff', declined: true, revision: 2 },
    noticeVersion: wv({ status: 'active', noticeOn: '2026-11-13', source: 'staff', channel: 'in_person', corrected: true }) }));
  assert.match(active, /data-manager-status="不續約"/); assert.match(active, /v3-wide-warn" data-manager-status="不續約"/);
  assert.match(active, /<h2>退租通知<\/h2><span class="v3-rnw-tags"><span class="v3-wide-status v3-wide-mute" data-manager-status="已修改">已修改<\/span>.*誰提的<\/span><b>租客・陳怡君<\/b>.*從哪裡得知<\/span><b>當面<\/b>.*通知日期<\/span><b>2026-11-13<\/b>.*預計搬出日<\/span><b>2027-01-10<\/b>.*>修改</);
  // §5 tones for the remaining labels.
  assert.match(render(state({})), /v3-wide-warn" data-manager-status="尚未決定"/);
  assert.match(render(state({ owners: [ownerRule] })), /v3-wide-ok" data-manager-status="依授權規則：交給管理方"/);
});

test('hub #232: the intent date is labelled 日期 and prefilled with the ORG-timezone today; 不續約 uses 通知日期 + 預計搬出日', () => {
  const out = render(state({}));
  assert.match(out, /<label for="[^"]+-stated">日期<\/label><input id="[^"]+-stated" type="date" value="2026-11-13"\/>/);
  assert.match(render(state({}, { orgToday: null })), /-stated" type="date" value=""\/>/, 'no org timezone → blank, never a hardcoded zone');
  assert.doesNotMatch(read('src/components/v3/m/renewal/screen.tsx'), /Asia\/Taipei/);
});

test('hub #233: 「查看新租約」 links the read-only old lease and its 續約 page to the open successor; none without one', async () => {
  const successor = '60000000-0000-4000-8000-000000000006';
  const out = render(state({ mutable: false, successorLeaseId: successor }, { canWrite: false }));
  assert.match(out, new RegExp(`<a [^>]*href="/m/leases/${successor}"[^>]*>查看新租約</a>`));
  assert.doesNotMatch(render(state({ mutable: false, successorLeaseId: null }, { canWrite: false })), /查看新租約/);
  const entry = async (successorLeaseId: string | null, mutable = false) => html(await (compile(read('src/components/v3/m/renewal/entry.tsx'), {
    react: React, '@/components/link': { __esModule: true, default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a> },
    '../../../renewal-comparison-entry': { RenewalComparisonEntry: () => null }, '../../../../server/b071-renewal-lane': { renewalLane: async () => 'v3' },
    '../../../../server/b071-renewal': { readRenewal: async () => ({ mutable, successorLeaseId }) },
  }, 'src/components/v3/m/renewal').RenewalEntry as (p: unknown) => Promise<React.ReactNode>)({ session: { orgId: ORG, kind: 'staff', role: 'accountant', locale: 'zh-TW' }, leaseId: LEASE }));
  assert.match(await entry(successor), new RegExp(`href="/m/leases/${successor}"[^>]*>查看新租約<`));
  assert.equal(await entry(null), '', 'voided or cancelled successor: S1 closes the fact, so no link');
});

test('hub #233: 現在 shows the old lease\'s own unit (／季 ／年); a frequency change marks 租金 有變動', () => {
  const savedSame = { inputs: { startDate: '2027-01-01', months: '12', rent: '18000', dueDay: '5', depositMonths: '2' }, revision: 1, deposit_override_reason: null };
  for (const [frequency, unit] of [['quarterly', '季'], ['yearly', '年']] as const) {
    const out = render(state({ owners: [ownerRule], savedTerms: savedSame, ready: true, currentTerms: { ...current, frequency } }));
    assert.match(out, new RegExp(`<th scope="row">租金</th><td>NT\\$18,000／${unit}</td><td>→ NT\\$18,000／月</td><td><span class="v3-wide-status v3-wide-warn" data-manager-status="有變動">`));
  }
  assert.match(render(state({ owners: [ownerRule], savedTerms: savedSame, ready: true })), /<th scope="row">租金<\/th><td>NT\$18,000／月<\/td><td>→ NT\$18,000／月<\/td><td><\/td>/);
});

test('hub #234 (a): tenant 要續約, owner on 租金不降就交給管理方, no new terms → the approved line above the terms editor; CMP lead and 接下來 hidden', () => {
  const conditional = { ...ownerUndecided, rule: 'delegate_unless_lower', ruleRevision: 1, ruleDate: '2026-11-01T00:00:00Z' };
  const out = render(state({ owners: [conditional] }));
  assert.match(out, /<p class="v3-rnw-help" data-testid="renewal-rule-terms-first">依屋主的規則，新租金不低於現在就交給管理方。請先填新條件。<\/p><form class="v3-rnw-card v3-rnw-form"[^>]*data-testid="renewal-terms-form">/);
  assert.match(out, /<h2>屋主・張先生<\/h2><span class="v3-rnw-tags"><span class="v3-wide-status v3-wide-warn" data-manager-status="尚未決定">/);
  assert.doesNotMatch(out, /兩方都要續約：|<h2>接下來|建立續約租約<\/button>|新租金比現在低/);
  assert.doesNotMatch(render(state({ owners: [conditional] }, { canWrite: false })), /依屋主的規則/, 'P-ACC: no editor, no line');
  assert.doesNotMatch(render(state({ owners: [ownerRule] })), /依屋主的規則|新租金比現在低/, 'delegate_notify: no conditional lines');
  // Spec-Change: copy audit E2
  assert.match(render(state({ owners: [conditional] }), 'en'), /Under the owner&#x27;s rule, it is left to the property management company if the new rent is not lower than now\. Enter the new terms first\./);
});

test('hub #234 (b): saved new rent lower than now → owner stays 尚未決定; the approved line sits above 記下意向 / 在訊息問; no skip button; not lower → 依授權規則', () => {
  const conditional = { ...ownerUndecided, rule: 'delegate_unless_lower', ruleRevision: 1, ruleDate: '2026-11-01T00:00:00Z' };
  const lowerSaved = { inputs: { startDate: '2027-01-01', months: '12', rent: '17000', dueDay: '5', depositMonths: '2' }, revision: 1, deposit_override_reason: null };
  const out = render(state({ owners: [conditional], savedTerms: lowerSaved, ready: false }));
  const owner = out.split('屋主・張先生')[1];
  assert.match(owner, /<p class="v3-rnw-help" data-testid="renewal-rule-lower">新租金比現在低，依屋主的規則需由屋主決定。如屋主已同意，請記下意向。<\/p><div class="v3-rnw-actions"><button type="submit" class="v3-rnw-primary"[^>]*>記下意向<\/button>/);
  assert.match(owner, /data-manager-status="尚未決定"/);
  assert.equal((out.match(/<button/g) ?? []).length, (render(state({ owners: [conditional], savedTerms: saved, ready: false })).match(/<button/g) ?? []).length, 'no extra (skip) button');
  assert.doesNotMatch(out, /依屋主的規則，新租金不低於現在|建立續約租約<\/button>|兩方都要續約：/);
  assert.match(render(state({ owners: [conditional], savedTerms: lowerSaved, ready: false }), 'en'), /The new rent is lower than now, so under the owner&#x27;s rule the owner decides\. If the owner has already agreed, record the intent\./);
  // Not lower: S1 resolves the rule → 依授權規則：交給管理方 and R3-RNW-CMP with 建立續約租約.
  const resolved = render(state({ owners: [{ ...conditional, choice: 'renew' }], savedTerms: saved, ready: true }));
  assert.match(resolved, /data-manager-status="依授權規則：交給管理方"/); assert.match(resolved, /建立續約租約<\/button>/); assert.doesNotMatch(resolved, /新租金比現在低|依屋主的規則，/);
  // Staff recorded 要續約 for the owner (path 2): explicit renew → CMP appears, no rule lines.
  const recorded = render(state({ owners: [{ ...conditional, revision: 1, choice: 'renew' }], history: [v('tenant', 1, 'renew'), v(OWNER, 1, 'renew')], savedTerms: lowerSaved, ready: true }));
  assert.match(recorded, /建立續約租約<\/button>/); assert.doesNotMatch(recorded, /新租金比現在低|依屋主的規則，/);
});

test('Review r1 #1 regression: a conditional owner rule (租金不降就交給管理方) with the tenant renewing opens the terms editor; 建立續約租約 stays gated', () => {
  const conditional = { ...ownerUndecided, rule: 'delegate_unless_lower', ruleRevision: 1, ruleDate: '2026-11-01T00:00:00Z' };
  const st = state({ owners: [conditional] });
  const out = render(st);
  const probe = { bothRenew: st.state === 'ready' && st.view.bothRenew, termsEditor: /data-testid="renewal-terms-form"/.test(out), editTerms: />修改新條件</.test(out), create: /建立續約租約<\/button>/.test(out) };
  assert.deepEqual(probe, { bothRenew: false, termsEditor: true, editTerms: false, create: false });
  for (const label of ['起租日', '租期（月）', '月租', '每月繳租日', '幾個月租金']) assert.match(out, new RegExp(`>${label.replace(/[()（）]/g, '.')}</label>`));
  assert.doesNotMatch(out, /兩方都要續約：|接下來/, 'no approved lead for this state, so none is shown');
  // Saved candidate that the rule still does not accept (lower rent): no hand-off, editor reachable via 修改新條件.
  const lower = render(state({ owners: [conditional], savedTerms: saved, ready: false }));
  assert.match(lower, />修改新條件</); assert.doesNotMatch(lower, /建立續約租約<\/button>/);
  // An explicit answer or another rule is not a conditional delegation.
  assert.doesNotMatch(render(state({ owners: [{ ...conditional, rule: 'ask_every_time' }] })), /renewal-terms-form/);
  assert.doesNotMatch(render(state({ owners: [conditional] }, { canWrite: false })), /renewal-terms-form|<button/);
});

test('MGT-130-AC9 shared states: skeleton has no values, read error + 再試一次, B1-NOPERM + 回到首頁; EN lane', () => {
  const loading = render({ state: 'loading' });
  assert.match(loading, /aria-busy="true"/); assert.doesNotMatch(loading.replace(/<[^>]+>/g, ''), /\d|NT\$|要續約|尚未決定/);
  assert.match(render({ state: 'error' }), /目前無法載入，請再試一次。.*>再試一次</);
  const denied = render({ state: 'denied' });
  assert.match(denied, /data-v3-illustration="26"/); assert.match(denied, /你目前的角色無法查看此頁。如有需要，請公司管理員為你開啟權限。/); assert.match(denied, /href="\/m">回到首頁</);
  const en = render(state({ owners: [ownerRule], savedTerms: saved, ready: true }), 'en');
  assert.match(en, /Tenant・陳怡君/); assert.match(en, /Create renewal lease/); assert.match(en, /Day 5 of each month/);
  assert.doesNotMatch(en.replace(/<[^>]+>/g, ' '), /[要續約租客屋主記下意向]{3}/u, 'EN visible text (status keys stay canonical zh attributes)');
});

test('MGT-130-AC9 zero outbound and no draft: the S2 modules import no sender, notifier, outbox or thread creator', () => {
  for (const file of ['src/components/v3/m/renewal/screen.tsx', 'src/components/v3/m/renewal/page.tsx', 'src/components/v3/m/renewal/entry.tsx', 'src/components/v3/m/renewal/wizard.tsx',
    'src/server/b071-renewal-ui.ts', 'src/server/b071-renewal-ui-actions.ts', 'src/server/b071-renewal-lane.ts']) {
    const text = read(file);
    // ./reminder-foundation is the dependency-free civil-date helper (localReminderDate); it sends nothing.
    assert.doesNotMatch(text.replace(/from '\.\/reminder-foundation'/g, ''), /from ['"][^'"]*(?:line|sms|email|mail|notif|outbox|reminder|queueDemo|messages?|thread)[^'"]*['"]/i, file);
    assert.doesNotMatch(text, /actionMessage|insertMessage|createThread|sendLine|queueDemoNotice|fetch\(/, file);
  }
  // 「在訊息問」 is only a link to the existing lease thread.
  assert.match(read('src/lib/b071-renewal-ui.ts'), /threadHref: side === 'tenant' && extras\.canWrite && extras\.threadId && UUID\.test\(extras\.threadId\) \? `\/m\/messages\/\$\{extras\.threadId\}` : null/);
});

/* ---------- Actions: order, 403 for P-ACC writes, AC5 errors, stale ---------- */
test('MGT-130-AC9 actions: consent → session → lane → admission → input; P-ACC/P-MNT write is forbidden (403) with no input read', async () => {
  for (const name of ['actionRecordRenewalIntent', 'actionCompareRenewalTerms', 'actionSaveRenewalTerms', 'actionReadRenewal'] as const) for (const role of ['admin', 'accountant', 'maintenance']) {
    const calls: string[] = [];
    const write = name !== 'actionReadRenewal';
    const actions = compile(read('src/server/b071-renewal-ui-actions.ts'), {
      'next/navigation': { notFound: notFound(calls) },
      './consent-gate': { requireCurrentConsent: async () => { calls.push('consent'); } },
      './session': { getSession: async () => { calls.push('session'); return { orgId: ORG, kind: 'staff', role }; } },
      './b017-custom-role-governance': { guardEffectiveSession: async (s: unknown, key: string) => { calls.push('guard:' + key); return s; } }, './errors': { FlowError },
      './b071-renewal-lane': { renewalLane: async () => { calls.push('lane'); return 'v3'; } },
      './b071-renewal': { requireRenewalAdmission: async (_s: unknown, w: boolean) => { calls.push('admission:' + w);
        if (role === 'maintenance' || (w && role === 'accountant')) throw new FlowError('errors.forbidden'); } },
      './b071-renewal-ui': {
        loadRenewalState: async () => { calls.push('read'); return { state: 'loading' }; },
        recordRenewalIntentFor: async (_s: unknown, input: () => unknown) => { calls.push('input'); input(); return { status: 'saved' }; },
        saveRenewalTermsFor: async (_s: unknown, input: () => unknown) => { calls.push('input'); input(); return { status: 'saved' }; },
        compareRenewalTermsFor: async (_s: unknown, input: () => unknown) => { calls.push('input'); input(); return { status: 'saved' }; },
      },
    });
    const result = await (actions[name] as (i: unknown) => Promise<{ status?: string; state?: string }>)({ leaseId: LEASE });
    const denied = role === 'maintenance' || (write && role === 'accountant');
    assert.equal(result.status ?? result.state, denied ? 'denied' : write ? 'saved' : 'loading', `${name} ${role}`);
    assert.deepEqual(calls.slice(0, 4), ['consent', 'session', 'lane', 'admission:' + write]);
    if (denied) assert.ok(!calls.includes('input') && !calls.includes('read'));
    if (write && !denied) assert.ok(calls.indexOf('guard:leases.edit') < calls.indexOf('input'));
  }
});

function termsUi(over: Record<string, unknown>, calls: string[], receipts?: Map<string, { payload: string; result: unknown }>, revision = { n: 0 }) {
  const fingerprint = () => 'fp-rev' + revision.n;
  return compile(read('src/server/b071-renewal-ui.ts'), {
    './b017-custom-role-governance': { guardEffectiveSession: async (s: unknown) => s }, './db': { tx: () => assert.fail('db') }, './errors': { FlowError },
    './perms': { can: () => true }, './queries': { leaseDetail: () => assert.fail('detail'), vacantRooms: () => assert.fail('rooms') },
    './reminder-foundation': { localReminderDate: () => assert.fail('date') },
    './b071-renewal': {
      readRenewal: () => assert.fail('read'), recordPartyIntent: () => assert.fail('intent'),
      compareRenewalTerms: async (_s: unknown, input: () => { inputs: unknown }) => { calls.push('compare'); input();
        return { currentTerms: { currency: 'TWD', minorUnit: 2 }, mutable: true, ready: true, termsRevision: revision.n, noticeRevision: 0, intentRevision: 1, owners: [], fingerprint: fingerprint(), depositState: 'none', ...over }; },
      // S1-shaped receipt-aware save (b071_save_renewal_terms): replay on same key+payload, conflict on stale fingerprint.
      saveRenewalTerms: async (_s: unknown, input: () => { requestId: string; fingerprint: string; inputs: unknown; depositReason: string }) => {
        const form = input(); calls.push('save:' + form.fingerprint + ':' + form.depositReason);
        const payload = JSON.stringify([form.fingerprint, form.inputs, form.depositReason]);
        const prior = receipts?.get(form.requestId);
        if (prior) return prior.payload === payload ? { ...(prior.result as object), replayed: true } : { status: 'conflict' };
        if (form.fingerprint !== fingerprint()) return { status: 'conflict' };
        revision.n += 1; const result = { status: 'saved', revision: revision.n }; receipts?.set(form.requestId, { payload, result }); return result;
      },
    },
  }, 'src/server');
}
test('MGT-130-AC5 terms compare: shared field errors before any write; stale page refused; deposit; readiness incl. conditional owner', async () => {
  const run = async (inputs: Record<string, string>, over: Record<string, unknown> = {}, form: Record<string, unknown> = {}) => {
    const calls: string[] = [];
    const check = termsUi(over, calls).compareRenewalTermsFor as (s: unknown, i: () => unknown) => Promise<unknown>;
    return { reply: await check({}, () => ({ leaseId: LEASE, inputs, depositReason: '', base: { termsRevision: 0, noticeRevision: 0, parties: 'tenant:1' }, ...form })), calls };
  };
  const good = { startDate: '2027-01-01', months: '12', rent: '18500', dueDay: '5', depositMonths: '2' };
  assert.deepEqual(await run({ startDate: '', months: '', rent: '', dueDay: '40', depositMonths: '1.2' }),
    { reply: { status: 'invalid', fields: { startDate: 'dateRequired', months: 'incomplete', rent: 'amountRequired', dueDay: 'incomplete', depositMonths: 'halfStep' } }, calls: ['compare'] });
  assert.deepEqual((await run(good, { termsRevision: 2 })).reply, { status: 'conflict' });
  assert.deepEqual((await run(good, { owners: [{ partyKey: OWNER, revision: 1 }] })).reply, { status: 'conflict' });
  assert.deepEqual((await run(good, { mutable: false })).reply, { status: 'conflict' });
  assert.deepEqual((await run(good, { depositState: 'block' })).reply, { status: 'invalid', deposit: 'block' });
  assert.deepEqual((await run(good, { depositState: 'reason' })).reply, { status: 'invalid', deposit: 'reason' });
  assert.deepEqual((await run(good, { ready: false })).reply, { status: 'not_ready' });
  assert.deepEqual((await run(good, { ready: false, owners: [{ partyKey: OWNER, revision: 0, choice: 'undecided' }] }, { base: { termsRevision: 0, noticeRevision: 0, parties: `tenant:1,${OWNER}:0` } })).reply, { status: 'not_ready', reason: 'owner' });
  assert.deepEqual((await run(good, { ready: false, owners: [{ partyKey: OWNER, revision: 0, choice: 'undecided', rule: 'delegate_unless_lower' }] }, { base: { termsRevision: 0, noticeRevision: 0, parties: `tenant:1,${OWNER}:0` } })).reply,
    { status: 'not_ready', reason: 'owner', ruleOwners: [OWNER] }, 'hub #234: the owner whose rule does not accept a lower rent');
  assert.deepEqual(await run(good, { depositState: 'reason' }, { depositReason: 'Synthetic reason' }), { reply: { status: 'ready', fingerprint: 'fp-rev0' }, calls: ['compare'] });
});

test('Review r1 #2 regression: an identical lost-reply terms retry replays S1\'s saved result; a stale different save still conflicts', async () => {
  const calls: string[] = [], receipts = new Map<string, { payload: string; result: unknown }>(), revision = { n: 0 };
  const ui = termsUi({}, calls, receipts, revision);
  const check = ui.compareRenewalTermsFor as (s: unknown, i: () => unknown) => Promise<{ status: string; fingerprint?: string }>;
  const save = ui.saveRenewalTermsFor as (s: unknown, i: () => unknown) => Promise<unknown>;
  const inputs = { startDate: '2027-01-01', months: '12', rent: '18500', dueDay: '5', depositMonths: '2' };
  const checked = await check({}, () => ({ leaseId: LEASE, inputs, depositReason: '', base: { termsRevision: 0, noticeRevision: 0, parties: 'tenant:1' } }));
  const form = { leaseId: LEASE, requestId: STAFF, fingerprint: checked.fingerprint!, inputs, depositReason: '' };
  assert.deepEqual(await save({}, () => form), { status: 'saved', revision: 1 }, 'first save commits (its reply is then lost)');
  assert.deepEqual(await save({}, () => form), { status: 'saved', revision: 1 }, 'identical retry: same key + fingerprint → S1 replay');
  assert.deepEqual(await save({}, () => ({ ...form, requestId: LEASE, inputs: { ...inputs, rent: '19000' } })), { status: 'conflict' }, 'stale different save');
  assert.deepEqual(calls, ['compare', 'save:fp-rev0:', 'save:fp-rev0:', 'save:fp-rev0:'], 'every save reaches S1; no fresh fingerprint is swapped in');
  assert.equal(revision.n, 1);
});

/* ---------- AC6 hand-off: S1 action replies, the gated adapter and the unchanged ordinary wizard ---------- */
test('MGT-130-AC6 S1 actions reply with locale-neutral keys and keep createLease field errors (actual overlap dates)', async () => {
  for (const [thrown, expected] of [
    [new FlowError('errors.roomLease', { start: '2026-01-01', end: '2026-12-31' }), { error: 'errors.roomLease', vars: { start: '2026-01-01', end: '2026-12-31' } }],
    [new FlowError('b071.conflict'), { error: 'b071.conflict' }], [new FlowError('errors.forbidden'), { error: 'b071.denied' }], [Error('db'), { error: 'b071.saveFailed' }],
  ] as const) {
    const actions = compile(read('src/server/b071-renewal-actions.ts'), {
      'next/navigation': { notFound: () => assert.fail('404') }, 'next/cache': { revalidatePath: () => {} },
      './consent-gate': { requireCurrentConsent: async () => {} }, './session': { getSession: async () => ({}) },
      './b017-custom-role-governance': { guardEffectiveSession: async (s: unknown) => s },
      './b071-renewal': { requireRenewalAdmission: async (s: unknown) => s, openRenewalCreate: async () => { throw thrown; } },
      './lease-form': { createRenewalLeaseFromForm: async () => { throw thrown; } }, './errors': { FlowError },
      '../lib/b071-renewal': await import('../lib/b071-renewal'),
    });
    assert.deepEqual(await (actions.actionCreateRenewalLease as (p: unknown, f: unknown) => Promise<unknown>)({ error: '' }, new FormData()), expected);
    const open = await (actions.actionOpenRenewalCreate as (p: unknown) => Promise<{ error: string }>)({ leaseId: LEASE, termsRevision: 1, fingerprint: 'f' });
    assert.equal(open.error, expected.error === 'errors.roomLease' ? 'b071.saveFailed' : expected.error);
  }
});

test('MGT-130-AC6 adapter: write admission before params; forged/expired/stale handoff never reaches ordinary create; exact prefill', async () => {
  const handoff = { handoffId: STAFF, leaseId: LEASE, targetId: 'room-1', tenantContactId: 'contact-1', tenantUserId: 'u', inputs: { startDate: '2027-01-01', months: '12', rent: '18500', dueDay: '5', depositMonths: '2' }, fingerprint: 'f', termsRevision: 1, depositReason: '' };
  const run = async (admission: 'ok' | 'notFound' | 'forbidden', prefill: 'ok' | 'conflict' | 'forged' | 'expired') => {
    const calls: string[] = [];
    let props: Record<string, unknown> | null = null;
    const createRenewal = async () => ({ error: '' }), createOrdinary = () => assert.fail('ordinary create');
    const mod = compile(read('src/components/v3/m/renewal/wizard.tsx'), {
      react: React, 'next/navigation': { notFound: notFound(calls) },
      '../../../lease-wizard': { LeaseWizard: (p: Record<string, unknown>) => { props = p; return <form data-wizard="" />; } },
      '../../../ui': { PageHeader: ({ title }: { title: string }) => <h1>{title}</h1> },
      '../../../../server/b071-renewal': { requireRenewalAdmission: async (_s: unknown, write: boolean) => { calls.push('admission:' + write);
        if (admission === 'notFound') throw new FlowError('errors.notFound'); if (admission === 'forbidden') throw new FlowError('errors.forbidden'); },
        readRenewalPrefill: async (_s: unknown, input: () => { handoffId: string }) => { calls.push('prefill:' + input().handoffId);
          if (prefill === 'conflict' || prefill === 'expired') throw new FlowError('b071.conflict'); if (prefill === 'forged') throw new FlowError('errors.leaseFailed'); return handoff; } },
      '../../../../server/b017-custom-role-governance': { guardEffectiveSession: async (s: unknown, key: string) => { calls.push('guard:' + key); return s; } },
      '../../../../server/b071-renewal-actions': { actionCreateRenewalLease: createRenewal, actionCreateLease: createOrdinary },
      '../../../../server/billing-preview-rules': { billingPreviewsEnabled: async () => false }, '../../../../server/db': { tx: async () => false },
      '../../../../server/demo': { showDemoLineCopy: () => false }, '../../../../server/errors': { FlowError }, '../../../../server/nav-v3': { landingV3: () => '/m' },
      '../../../../server/org-country': { loadOrgCountry: async () => ({ callingCode: '+886' }) },
      '../../../../server/queries': { vacantRooms: async () => { calls.push('rooms'); return [{ id: 'room-1' }]; }, listTenants: async () => [{ id: 'contact-1', name: '陳怡君' }], loadFirm: async () => ({ defaultLocale: 'zh-TW' }) },
      './screen': { RenewalDenied: () => <b>denied</b> }, './page': { RenewalStyles: () => null },
    }, 'src/components/v3/m/renewal');
    try { return { html: html(await (mod.RenewalWizardPage as (p: unknown) => Promise<React.ReactNode>)({ session: { orgId: ORG, locale: 'zh-TW' }, params: thenable(calls, STAFF) })), calls, props, createRenewal }; }
    catch (error) { return { html: String(error), calls, props, createRenewal }; }
  };
  assert.deepEqual((await run('notFound', 'ok')).calls, ['admission:true', '404']);
  assert.match((await run('forbidden', 'ok')).html, /denied/);
  const forged = await run('ok', 'forged'); assert.equal(forged.html, 'Error: NEXT_NOT_FOUND'); assert.equal(forged.props, null);
  for (const mode of ['conflict', 'expired'] as const) { const stale = await run('ok', mode); assert.match(stale.html, /狀態已變更，請重新整理。/); assert.equal(stale.props, null); }
  const ok = await run('ok', 'ok');
  assert.deepEqual(ok.calls.slice(0, 4), ['admission:true', 'guard:leases.edit', 'params', `prefill:${STAFF}`]);
  const renewal = (ok.props as unknown as { renewal: Record<string, unknown> }).renewal;
  assert.equal(renewal.action, ok.createRenewal);
  assert.deepEqual({ ...renewal, action: undefined, messages: undefined }, { handoffId: STAFF, roomId: 'room-1', tenantContactId: 'contact-1', tenantName: '陳怡君', start: '2027-01-01', months: '12',
    rent: '18500', dueDay: '5', depositMonths: '2', depositReason: '', action: undefined, messages: undefined });
  assert.deepEqual(renewal.messages, { 'b071.conflict': '狀態已變更，請重新整理。', 'b071.saveFailed': '沒有存成功，請再試一次。', 'b071.denied': '你目前的角色無法查看此頁。如有需要，請公司管理員為你開啟權限。' });
});

function wizardMocks(saves: string[]) {
  return {
    'next/navigation': { useRouter: () => ({ push: () => {} }) }, '@/components/link': { __esModule: true, default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> },
    '@/server/actions': { actionCreateLease: async () => { saves.push('ordinary'); return { error: '' }; } },
    '@/server/deposit-rules-actions': { actionDepositPolicy: async () => null },
  };
}
// Spec-Change: after-start 12/23: the rooms stand in two groups, and a let room says until when.
const LIST_RENT_HINT = '<div class="hint">s_759b7ba</div>'; // the retired key, as its name
const withoutLetNote = (html: string) => html.replace(/<optgroup label="(?:待出租|已有租約)">|<\/optgroup>/g, '').replace(/(<option value="[^"]*">[^<]*?) · (?:租約到 [^<]*|已出租)(?=<)/g, '$1').replace(/<p class="hint" role="status" data-testid="lease-room-let">[^<]*<\/p>/, '');
test('MGT-130-AC6: ordinary 新增租約 wizard markup is unchanged; renewal mode is prefilled, read-only on linked fields, carries only the opaque id', () => {
  const rooms = [{ id: 'room-1', label: 'A', unitLabel: '2F', propertyName: '信義', currency: 'TWD', baseRentMinor: 1800000, unitRooms: [], leases: [{ start: '2026-01-01', end: '2026-12-31' }] }];
  const tenants = [{ id: 'contact-1', name: '陳怡君', phone: null, email: null }];
  const props = { rooms, tenants, firmLocale: 'zh-TW' as const };
  (globalThis as { React?: typeof React }).React = React; // classic-runtime helpers (form-enter) under tsx
  const ssr = (source: string, extra: Record<string, unknown> = {}) => {
    const Wizard = compile(source, wizardMocks([]), 'src/components').LeaseWizard as React.FC<Record<string, unknown>>;
    return renderToStaticMarkup(<Wizard {...props} {...extra} />);
  };
  // Spec-Change: UX review 12/07 (c) and step-8 summary; leave all other ordinary SSR bytes pinned.
  const ordinary = ssr(base('src/components/lease-wizard.tsx'))
    .replace('inputMode="decimal" placeholder="2" value="2"', 'inputMode="decimal" value="2"')
    .replace('inputMode="numeric" placeholder="5" value="5"', 'inputMode="numeric" value="5"')
    // Spec-Change: UX 12/07 follow-up — Design removes value-like placeholders (#485 follow-up)
    // The historical source uses the current catalog, so retired keys render as their key names.
    .replace('data-testid="term-months" inputMode="numeric" placeholder="i_ph_term"', 'data-testid="term-months" inputMode="numeric"')
    .replace('data-testid="rent" inputMode="decimal" placeholder="i_ph_rent"', 'data-testid="rent" inputMode="decimal"')
    // Spec-Change: the hint said the list rent is filled in, and nothing was (Design's list of 2026-12-23).
    .replace(LIST_RENT_HINT, '')
    .replace('<tr><td>月租</td>', '<tr><td>起租日</td><td></td></tr><tr><td>到期日</td><td></td></tr><tr><td>租期（月）</td><td></td></tr><tr><td>每月繳租日</td><td>5</td></tr><tr><td>合約範本語言</td><td>繁體中文</td></tr><tr><td>月租</td>');
  assert.equal(withoutLetNote(ssr(read('src/components/lease-wizard.tsx'))), ordinary, 'no renewal prop: only the specified UX changes');
  const out = ssr(read('src/components/lease-wizard.tsx'), { renewal: { handoffId: STAFF, roomId: 'room-1', tenantContactId: 'contact-1', tenantName: '陳怡君', start: '2027-01-01', months: '12',
    rent: '18500', dueDay: '5', depositMonths: '2', depositReason: '', action: async () => ({ error: '' }), messages: {} } });
  assert.match(out, new RegExp(`<input type="hidden" name="renewalHandoffId" value="${STAFF}"/>`));
  for (const [testid, value] of [['start-date', '2027-01-01'], ['term-months', '12'], ['rent', '18500'], ['due-day', '5'], ['deposit-months', '2']])
    assert.match(out, new RegExp(`data-testid="${testid}"[^>]*readOnly=""[^>]*value="${value}"|data-testid="${testid}"[^>]*value="${value}"[^>]*readOnly=""|readOnly=""[^>]*data-testid="${testid}"[^>]*value="${value}"`), testid);
  assert.match(out, /data-testid="lease-room" disabled=""/);
  assert.match(out, /<input type="hidden" name="roomId" value="room-1"\/>/);
  assert.match(out, /<input type="hidden" name="tenantMode" value="contact-1"\/>/);
});

test('after-start 12/23: vacant rooms come first, each list in the order a person counts, and 確認 says a first month that is not a whole one', () => {
  (globalThis as { React?: typeof React }).React = React;
  const source = read('src/components/lease-wizard.tsx');
  const room = (id: string, propertyName: string, unitLabel: string, label: string, let_ = false) => ({ id, label, unitLabel, propertyName, currency: 'TWD', baseRentMinor: 1200000, unitRooms: [],
    leases: let_ ? [{ start: '2000-01-01', end: id === 'let-2' ? '2000-01-01' : '9998-12-31' }] : [{ start: '9998-01-01', end: '9998-12-31' }] });
  const rooms = [room('let-2', 'B 大樓', '2F', '', true), room('v10', 'A 大樓', '10F', 'B'), room('v2b', 'A 大樓', '2F', 'B'), room('let-1', 'A 大樓', '1F', '', true), room('v2a', 'A 大樓', '2F', 'A')];
  const Wizard = compile(source, wizardMocks([]), 'src/components').LeaseWizard as React.FC<Record<string, unknown>>;
  const select = renderToStaticMarkup(<Wizard rooms={rooms} tenants={[]} firmLocale="zh-TW" />).match(/<select[^>]*data-testid="lease-room".*?<\/select>/)![0];
  assert.deepEqual([...select.matchAll(/<option value="([^"]+)">([^<]*)</g)].map(m => [m[1], m[2]]), [['v2a', 'A 大樓 · 2F A'], ['v2b', 'A 大樓 · 2F B'], ['v10', 'A 大樓 · 10F B'],
    ['let-1', 'A 大樓 · 1F · 租約到 9998年12月31日'], ['let-2', 'B 大樓 · 2F · 已出租']]);
  assert.deepEqual([...select.matchAll(/<optgroup label="([^"]*)">(.*?)<\/optgroup>/g)].map(m => [m[1], m[2].split('<option').length - 1]), [['待出租', 3], ['已有租約', 2]]);
  // A let room can be chosen for the next tenant, and the page says how; a vacant one needs no sentence.
  const chosen = (id: string) => renderToStaticMarkup(<Wizard rooms={rooms} tenants={[]} firmLocale="zh-TW" initialRoomId={id} />).match(/data-testid="lease-room-let">([^<]*)</)?.[1];
  assert.deepEqual([chosen('let-1'), chosen('v2a')], ['可以先為下一位租客建立租約，起租日請選在目前租約到期之後。', undefined]);
  // MGT-202-AC5b/5d: a recorded move-out day stands in place of the end date, also on the first day; 確認 names the limit it then has.
  const leaving = [{ ...room('out-1', 'A 大樓', '1F', ''), leases: [{ start: '2000-01-01', end: '9998-06-30', leaves: true as const, tenant: '陳怡君' }] },
    { ...room('out-2', 'A 大樓', '2F', ''), leases: [{ start: '2000-01-01', end: '2000-01-01', leaves: true as const, tenant: '林小美' }] }];
  const page = (locale: 'zh-TW' | 'en') => renderToStaticMarkup(<Wizard rooms={leaving} tenants={[]} firmLocale={locale} initialRoomId="out-1" />);
  assert.match(page('zh-TW'), /A 大樓 · 1F · 租客 9998年6月30日 搬離</);
  assert.match(page('zh-TW'), /data-testid="lease-room-let">可以先為下一位租客建立租約，起租日最早為搬離日的隔天。</);
  assert.match(page('zh-TW'), /<optgroup label="待出租"><option value="out-2">A 大樓 · 2F</);
  // 確認 is in the markup from the start; only the visible step differs.
  const confirm = (start: string, prorate: boolean, props: Record<string, unknown>) => {
    const names = [...source.matchAll(/const \[(\w+),\s*\w+\] = useState(?:<[^\n]*?>)?\(/g)].map(m => m[1]), values: Record<string, unknown> = { step: 8, rent: '30000', months: '12', start, prorateFirst: prorate };
    let index = 0;
    const At8 = compile(source, { ...wizardMocks([]), react: { ...React, useState: (initial: unknown) => { const key = names[index++]; return [key in values ? values[key] : typeof initial === 'function' ? (initial as () => unknown)() : initial, () => {}]; } } }, 'src/components').LeaseWizard as React.FC<Record<string, unknown>>;
    return renderToStaticMarkup(<At8 rooms={rooms} tenants={[]} firmLocale="zh-TW" billingEnabled {...props} />);
  };
  const first = (start: string, prorate: boolean) => confirm(start, prorate, {}).match(/<td>([^<]*)<\/td><td data-testid="lease-confirm-first-rent">([^<]*)</)?.slice(1);
  assert.deepEqual(first('2026-12-16', true), ['首月租金', 'NT$16,000']);
  assert.equal(first('2026-12-16', false), undefined, 'a whole first month is the 月租 line above');
  assert.equal(first('2026-12-01', true), undefined);
  const limit = (props: Record<string, unknown>) => confirm('9998-07-01', false, { rooms: leaving, ...props }).match(/data-testid="lease-leaving">([^<]*)</)?.[1];
  assert.equal(limit({ initialRoomId: 'out-1' }), '陳怡君預定 9998年6月30日 搬離。下一份租約建立後，搬離日須早於 9998年7月1日。');
  assert.equal(limit({ initialRoomId: 'out-2' }), undefined, 'the tenant has left');
  assert.equal(limit({ rooms, initialRoomId: 'let-1' }), undefined, 'no day recorded');
});

test('UX 12/07: lease wizard selects only a visible room passed by the room invite entry', () => {
  const rooms = [{ id: 'room-1', label: 'A', unitLabel: '2F', propertyName: 'Synthetic', currency: 'TWD', baseRentMinor: 1200000, unitRooms: [], leases: [] }];
  (globalThis as { React?: typeof React }).React = React;
  const Wizard = compile(read('src/components/lease-wizard.tsx'), wizardMocks([]), 'src/components').LeaseWizard as React.FC<Record<string, unknown>>;
  for (const initialRoomId of ['room-1', 'archived-or-unseen', undefined]) {
    const out = renderToStaticMarkup(<Wizard rooms={rooms} tenants={[]} firmLocale="zh-TW" initialRoomId={initialRoomId} />);
    assert.match(out, initialRoomId === 'room-1' ? /<option value="room-1" selected="">/ : /<option value="" selected="">/);
    assert.match(out, initialRoomId === 'room-1' ? /name="roomId" value="room-1"/ : /name="roomId" value=""/);
  }
  assert.match(read('src/app/m/leases/new/page.tsx'), /initialRoomId=\{params.roomId\}/);
});

test('UX 12/07: no lease wizard rendered field has a placeholder matching its value', () => {
  (globalThis as { React?: typeof React }).React = React;
  const Wizard = compile(read('src/components/lease-wizard.tsx'), wizardMocks([]), 'src/components').LeaseWizard as React.FC<Record<string, unknown>>;
  const rooms = [{ id: 'room-1', label: 'A', unitLabel: '2F', propertyName: 'Synthetic', currency: 'TWD', baseRentMinor: 1200000, unitRooms: [], leases: [] }];
  const renewal = { handoffId: STAFF, roomId: 'room-1', tenantContactId: 'contact-1', tenantName: 'Synthetic', start: '2027-01-01', months: '12',
    rent: '12000', dueDay: '5', depositMonths: '2', depositReason: '', action: async () => ({ error: '' }), messages: {} };
  for (const seed of [undefined, renewal]) {
    const out = renderToStaticMarkup(<Wizard rooms={rooms} tenants={[]} firmLocale="zh-TW" renewal={seed} />);
    for (const [field] of out.matchAll(/<(?:input|textarea)\b[^>]*>/g)) {
      const ph = /placeholder="([^"]*)"/.exec(field)?.[1];
      const value = /value="([^"]*)"/.exec(field)?.[1];
      if (ph !== undefined) assert.notEqual(ph, value, field);
    }
  }
});

test('UX 12/07 follow-up: lease wizard terms step omits value-like placeholders', () => {
  (globalThis as { React?: typeof React }).React = React;
  let stateIndex = 0;
  const Wizard = compile(read('src/components/lease-wizard.tsx'), {
    ...wizardMocks([]),
    react: { ...React, useState: (initial: unknown) => React.useState(++stateIndex === 3 ? 3 : initial) },
  }, 'src/components').LeaseWizard as React.FC<Record<string, unknown>>;
  const out = renderToStaticMarkup(<Wizard rooms={[]} tenants={[]} firmLocale="zh-TW" />);
  assert.doesNotMatch(out, /placeholder="(?:松德路|台北市|松山區|100|12000|6\.00|12)"/);
  for (const testid of ['term-months', 'rent']) {
    const field = out.match(new RegExp(`<input[^>]*data-testid="${testid}"[^>]*>`))?.[0];
    assert.ok(field, testid);
    assert.doesNotMatch(field, /\bplaceholder=/, testid);
  }
});

test('UX 12/07: confirmation displays the agreed dates, term, due day and language with existing labels', () => {
  (globalThis as { React?: typeof React }).React = React;
  const Wizard = compile(read('src/components/lease-wizard.tsx'), wizardMocks([]), 'src/components').LeaseWizard as React.FC<Record<string, unknown>>;
  const rooms = [{ id: 'room-1', label: 'A', unitLabel: '2F', propertyName: 'Synthetic', currency: 'TWD', baseRentMinor: 1200000, unitRooms: [], leases: [] }];
  const renewal = { handoffId: STAFF, roomId: 'room-1', tenantContactId: 'contact-1', tenantName: 'Synthetic', start: '2026-12-16', months: '12',
    rent: '12000', dueDay: '5', depositMonths: '2', depositReason: '', action: async () => ({ error: '' }), messages: {} };
  const out = renderToStaticMarkup(<Wizard rooms={rooms} tenants={[]} firmLocale="zh-TW" renewal={renewal} />);
  // B-008 (Ron, 2026-12-26): only a new lease starts with the first month by day; a renewal from the 16th doesn't.
  assert.match(renderToStaticMarkup(<Wizard rooms={rooms} tenants={[]} firmLocale="zh-TW" billingEnabled renewal={renewal} />), /name="firstPeriodProrate" value="false"/);
  for (const [label, value] of [['起租日', '2026年12月16日'], ['到期日', '2027年12月15日'], ['租期（月）', '12'], ['每月繳租日', '5'], ['合約範本語言', '繁體中文']]) {
    assert.ok(out.includes(`<td>${label}</td><td>${value}</td>`), label);
  }
});

test('MGT-130 R2: a valid lower-rent comparison gives a save fingerprint without changing readiness', async () => {
  const calls: string[] = [];
  const ui = termsUi({ ready: false, proposalSavable: true, owners: [{ partyKey: OWNER, revision: 0, choice: 'undecided', rule: 'delegate_unless_lower' }] }, calls);
  const check = ui.compareRenewalTermsFor as (s: unknown, i: () => unknown) => Promise<unknown>;
  const inputs = { startDate: '2027-01-01', months: '12', rent: '17000', dueDay: '5', depositMonths: '2' };
  assert.deepEqual(await check({}, () => ({ leaseId: LEASE, inputs, depositReason: '', base: { termsRevision: 0, noticeRevision: 0, parties: `tenant:1,${OWNER}:0` } })),
    { status: 'not_ready', fingerprint: 'fp-rev0', reason: 'owner', ruleOwners: [OWNER] });
  assert.deepEqual(calls, ['compare']);
});

// Spec-Change: MGT-172 AC3/AC4. Existing options only; omitted prefill keeps the existing SSR pin.
test("MGT-172 wizard preselects admitted room and existing tenant",()=>{
  (globalThis as {React?:typeof React}).React=React;
  const Wizard=compile(read("src/components/lease-wizard.tsx"),wizardMocks([]),"src/components").LeaseWizard as React.FC<Record<string,unknown>>;
  const props={rooms:[{id:"room-1",label:"A",unitLabel:"2F",propertyName:"Synthetic",currency:"TWD",baseRentMinor:1200000,unitRooms:[],leases:[]}],
    tenants:[{id:"contact-1",name:"Synthetic",email:null,phone:null}],firmLocale:"zh-TW"};
  const out=renderToStaticMarkup(<Wizard {...props} initialRoomId="room-1" initialTenantId="contact-1"/>);
  assert.match(out,/name="tenantMode" value="contact-1"/);
  assert.match(out,/name="roomId" value="room-1"/);
  const invalid=renderToStaticMarkup(<Wizard {...props} initialRoomId="not-listed" initialTenantId="contact-1"/>);
  assert.match(invalid,/name="tenantMode" value="new"/);
});

// MGT-172 AC6/7/8/9 and Rule 6: simulate the actual wizard hooks at step 8.
// Keep the original SSR OFF comparison above unchanged.
test("MGT-172 step 8 tenant branches, disabled no-pair, multipart submit and one AC24 refusal",async()=>{
  (globalThis as { React?: typeof React }).React = React;
  const {makeT}=await import("../i18n");
  const {parseSigningForm}=await import("./esign/send-form-input");
  const {PDFDocument}=await import("pdf-lib");
  const doc=await PDFDocument.create();doc.addPage();
  const bytes=await doc.save(), file=new File([Buffer.from(bytes)],"fixture.pdf");
  const source=read("src/components/lease-wizard.tsx");
  const room={id:"room-1",label:"A",unitLabel:"2F",propertyName:"Synthetic",currency:"TWD",baseRentMinor:1200000,unitRooms:[],leases:[]};
  const config=({on=true,withFile=true,pair="",joined=false,hasEmail=false,newTenant=false,reason,sourceOverride=source,invitationEmailEnabled=true,locale="zh-TW",v3=false}:{
    on?:boolean;withFile?:boolean;pair?:string;joined?:boolean;hasEmail?:boolean;newTenant?:boolean;reason?:"owner"|"mail_limit";sourceOverride?:string;invitationEmailEnabled?:boolean;locale?:"zh-TW"|"en";v3?:boolean;
  }={})=>{
    const hookNames=[...sourceOverride.matchAll(/const \[(\w+),\s*\w+\] = useState(?:<[^\n]*?>)?\(/g)].map(m=>m[1]);
    let index=0, calls=0;
    let posted:FormData|undefined;
    let invoke:((p:unknown,f:FormData)=>Promise<unknown>)|undefined;
    const tenantId=newTenant?"wizard:tenant":"22222222-2222-4222-8222-222222222222";
    const company="11111111-1111-4111-8111-111111111111";
    const data={organization:{name:"測試公司",timezone:"Asia/Taipei",firm_kind:"firm",created_by:company,today:"2026-12-07",maximum:"2027-01-06"},
      companySigners:[{id:company,name:"測試管理員"}],defaultCompanySigner:company,tenants:[{contactId:tenantId,name:"測試租客",joined}],owners:[],ownerOption:false,onlineSendBlocked:false};
    const values:Record<string,unknown>={step:8,submitReady:true,tenant:"測試租客",tenantEmail:hasEmail?"fixture@example.invalid":"",
      rent:"12000",months:"12",start:"2026-12-16",depositPolicy:{regionalEnabled:false,ruleId:null,maxMonths:null,enforcement:null},policyLoading:false,
      signingFile:withFile?file:null,signingData:data,signingPair:pair,signingCompany:company,signingDate:data.organization.maximum,signingForeign:[tenantId]};
    const Wizard=compile(sourceOverride,{
      ...wizardMocks([]),
      react:{...React,useState:(initial:unknown)=>{const key=hookNames[index++];return [key in values?values[key]:initial,()=>{}];},
        useRef:(initial:unknown)=>({current:initial}),useMemo:(fn:()=>unknown)=>fn(),useEffect:()=>{},
        useActionState:(action:typeof invoke)=>{invoke=action;return [reason?{error:"errors.leaseFailed",signingRefusal:reason}:{error:""},()=>{},false];}},
      "./locale":{useLocale:()=>locale,useT:()=>makeT(locale)},
      "@/server/actions":{actionCreateLease:async(_prev:unknown,form:FormData)=>{calls++;posted=form;return {error:""};}},
    },"src/components").LeaseWizard as React.FC<Record<string,unknown>>;
    const out=renderToStaticMarkup(<Wizard rooms={[room]} tenants={newTenant?[]:[{id:tenantId,name:"測試租客",phone:null,email:hasEmail?"fixture@example.invalid":null}]}
      initialRoomId={room.id} initialTenantId={newTenant?undefined:tenantId} firmLocale={locale} wizardSigningOn={on} invitationEmailEnabled={invitationEmailEnabled} v3={v3}/>);
    return {out,submit:()=>invoke!({error:""},new FormData()),calls:()=>calls,posted:()=>posted};
  };
  const offBase=execFileSync("git",["show","3273ca68095eaf347a17a0af5a3318397647c51f:src/components/lease-wizard.tsx"],{encoding:"utf8"});
  assert.equal(withoutLetNote(config({on:false,withFile:false}).out),config({on:false,withFile:false,sourceOverride:offBase}).out.replace(LIST_RENT_HINT,""));
  for(const newTenant of [true,false]) for(const hasEmail of [true,false]) {
    const {out}=config({newTenant,hasEmail,pair:"company_tenant"});
    assert.match(out,/data-testid="wizard-signing"/);
    assert.ok(out.includes(hasEmail?"建立後，系統會寄邀請給租客，租客點開即可加入並簽署。":"建立後，請在租約頁分享或複製連結，傳給租客。"));
  }
  // Spec-Change: MGT-160-AC11 W8 — an email address alone cannot promise delivery. MGT-172-AC6 (Ron 12/19): share or copy.
  for (const locale of ["zh-TW", "en"] as const) for (const invitationEmailEnabled of [true, false]) {
    const {mgt172Copy}=await import("../i18n/lanes/brand-v3-mgt172");
    const c=mgt172Copy(locale);
    const {out}=config({hasEmail:true,pair:"company_tenant",locale,invitationEmailEnabled});
    assert.ok(out.includes(invitationEmailEnabled?c.emailReview:c.linkReview));
    assert.ok(!out.includes(invitationEmailEnabled?c.linkReview:c.emailReview));
  }
  assert.match(config({joined:true,pair:"company_tenant"}).out,/建立後，系統會通知租客簽署。/);
  // MGT-172-AC6, 12/22 corrections: nothing goes to a joined tenant yet; and with signing off nothing is sent for signing.
  const joinedToday=config({joined:true,pair:"company_tenant",invitationEmailEnabled:false}).out;
  assert.match(joinedToday,/建立後，租客登入後即可在首頁簽署。系統不會寄出 Email 或 LINE，請提醒租客。/);
  assert.doesNotMatch(joinedToday,/系統會通知租客簽署/);
  const rate="電價若高於台電平均，原因會寫進稽核紀錄。";
  assert.ok(config({on:false,v3:true}).out.includes("<p>建立後不會自動送出簽署。"+rate+"</p>"));
  assert.ok(config({on:false,v3:true,locale:"en"}).out.includes("<p>Creating the lease does not send it for signing. If the rate"));
  assert.ok(config({on:false}).out.includes("<p>確認後送出給租客簽名。"+rate+"</p>"),"2.0 unchanged");
  const none=config({withFile:false});
  assert.match(none.out,/租約檔案/);
  assert.doesNotMatch(none.out,/建立後，系統會|建立後，請在租約頁|簽約方式/);
  assert.doesNotMatch(none.out,/data-testid="submit-lease"[^>]*disabled/);
  await none.submit();assert.equal(none.calls(),1);assert.equal(none.posted()!.has("pdf"),false);
  const noPair=config();
  assert.match(noPair.out,/data-testid="submit-lease"[^>]*disabled/);
  assert.match(noPair.out,/請先選擇簽約方式/);
  await noPair.submit();assert.equal(noPair.calls(),0);
  const ready=config({newTenant:true,pair:"company_tenant"});
  await ready.submit();assert.equal(ready.calls(),1);
  const input=await parseSigningForm(ready.posted()!);
  assert.deepEqual(input.pdf,bytes);assert.deepEqual(input.foreign,["wizard:tenant"]);
  const refused=config({pair:"owner_tenant",reason:"owner"});
  const sentence="此租約尚無屋主，無法送出簽署。請先在租約中加入屋主。";
  assert.equal(refused.out.split(sentence).length-1,1);
  assert.ok(refused.out.indexOf(sentence)>refused.out.indexOf('data-testid="submit-lease"'));
  await refused.submit();assert.equal(refused.calls(),0);
  assert.ok(config({pair:"company_tenant",reason:"mail_limit"}).out.includes("租約尚未建立。今天的測試信已達上限，這次沒有寄出。請明天再試。"));
});
