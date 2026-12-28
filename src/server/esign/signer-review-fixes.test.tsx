// Spec-Change: docs/b001-s3-signer-r3.md; PR-086 a (R3-B1).
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import * as signerReads from './signer-ui';
import type { SignerActions3 } from '../../components/esign-signer-v3';
import { signingDate3, maskSignerEmail3, type SignerView3 } from '../../lib/esign-signer-v3';
import { signerLeaseUI3, signerTasksUI3, ownerLeaseFilesUI3, type SignerReadDeps } from './signer-ui';
import { EsignDenied, EsignUnavailable } from './access';
import { brandV3ReadForOrg } from '../brand-v3';
import { EsignFlowV3 } from './v3';
import { buildStoredConsent } from '../consent';
import type { Session } from '../types';

const session = { kind: 'tenant', orgId: 'org' } as Session;
const base = { caseId: 'case', versionId: 'version', leaseId: 'lease', status: 'pending_review',
  versionStatus: 'sent', expired: false, halted: null, identityMethods: ['email'],
  identityAvailable: { email: false, line: false }, documentCheckPending: false, challenge: null } as SignerView3;
function deps(view = base): SignerReadDeps {
  return { enabled: () => true, brand: async () => true, available: async () => true, flow: {
    signerLeaseVersion: async () => ({ caseId: 'case', versionId: 'version' }), signerView: async () => view,
    tasks: async () => [{ caseId: 'case', versionId: 'version', leaseId: 'lease', signBy: '' }],
  } };
}
test('TEN-60-AC3 / OWN-37-AC2 B1: completed versions and halted/expired states fall through', async () => {
  for (const patch of [{ versionStatus: 'completed' }, { versionStatus: 'superseded' },
    { halted: 'objection' }, { halted: 'identity_failed' }, { expired: true }] as Partial<SignerView3>[]) {
    const d = deps({ ...base, ...patch });
    assert.equal(await signerLeaseUI3(session, 'lease', d), null, JSON.stringify(patch));
    assert.deepEqual(await signerTasksUI3(session, undefined, d), [], JSON.stringify(patch));
  }
});
test('TEN-60-AC2/5/6 S11: unavailable identity hides home entry; step 2 keeps recovery screen', async () => {
  for (const status of ['pending_consent', 'pending_identity'] as const) {
    for (const identityMethods of [['email'], ['line'], ['email', 'line'], []] as SignerView3['identityMethods'][]) {
      const d = deps({ ...base, status, identityMethods });
      assert.equal((await signerLeaseUI3(session, 'lease', d))?.status ?? null, status === 'pending_identity' ? status : null);
      assert.deepEqual(await signerTasksUI3(session, undefined, d), []);
    }
  }
  assert.equal((await signerLeaseUI3(session, 'lease', deps()))?.status, 'pending_review');
});
test('TEN-60 S8: generic optional read failure never breaks the host page', async () => {
  const d = deps(); d.flow.signerView = async () => { throw new Error('synthetic read failure'); };
  assert.equal(await signerLeaseUI3(session, 'lease', d), null);
  assert.deepEqual(await signerTasksUI3(session, undefined, d), []);
});
test('TEN-60 S1: deadline exactly matches the approved weekday format', () => {
  assert.equal(signingDate3('2026-12-01T16:00:00Z', 'Asia/Taipei'), '12/01（二）');
  assert.equal(signingDate3('2026-11-02T08:00:00Z', 'America/Los_Angeles'), '11/01（日）');
});
test('TEN-60 S11: transport availability is explicit and never sends', async (t) => {
  const old = process.env.ESIGN_V3_MAIL_ENABLED;
  t.after(() => { if (old === undefined) delete process.env.ESIGN_V3_MAIL_ENABLED; else process.env.ESIGN_V3_MAIL_ENABLED = old; });
  const live = { ...session, consent: buildStoredConsent('reconsent'), environment: 'live', liveOrgId: session.orgId } as Session;
  const flow = new EsignFlowV3({ enabled: () => true, secret: 'synthetic-key-longer-than-thirty-two-characters', mail: async () => { throw new Error('must not send'); } });
  process.env.ESIGN_V3_MAIL_ENABLED = 'false';
  assert.equal(await flow.emailAvailable(live), false);
  process.env.ESIGN_V3_MAIL_ENABLED = 'true';
  assert.equal(await flow.emailAvailable(live), true);
  assert.equal(await flow.emailAvailable({ ...live, environment: 'sandbox' } as Session), false);
});

test('TEN-60 / OWN-37 S9: a home task cannot link an obsolete version', async () => {
  const d = deps(); d.flow.signerLeaseVersion = async () => ({ caseId: 'new-case', versionId: 'new-version' });
  assert.deepEqual(await signerTasksUI3(session, undefined, d), []);
});


test('OWN-37 S8: files gate hides denied, unavailable and arbitrary read errors', async () => {
  for (const error of [new EsignDenied('synthetic'), new EsignUnavailable('synthetic'), new Error('read')]) {
    const d = { ...deps(), ownerFiles: async () => { throw error; } };
    assert.equal(await ownerLeaseFilesUI3({ ...session, kind: 'owner' } as Session, { leaseId: 'lease' }, d), null);
  }
});
test('S8: shared brand admission implements effective-v2 AND org-v3', async () => {
  for (const env of [{}, { BRAND_V2: 'true' }]) for (const v2 of [true, false, undefined]) for (const v3 of [true, false, 'true', undefined]) {
    assert.equal(await brandV3ReadForOrg('org', env, async () => ({ v2, v3 })),
      (env.BRAND_V2 === 'true' || v2 === true) && v3 === true);
  }
});
test('TEN-60: malformed signer addresses are masked as well', () => {
  assert.equal(maskSignerEmail3('private-address'), '***');
  assert.equal(maskSignerEmail3('abc@example.invalid'), 'a***@example.invalid');
  assert.equal(maskSignerEmail3(null), null);
});

// Compile the real route/component with only infrastructure reads and React hooks stubbed.
(globalThis as typeof globalThis & { React?: typeof React }).React = React;
function compile(file: string, mocks: Record<string, unknown>) {
  const req = createRequire(resolve(file));
  const code = ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, esModuleInterop: true,
  } }).outputText;
  const exports: Record<string, any> = {}; // eslint-disable-line @typescript-eslint/no-explicit-any
  new Function('require', 'exports', code)((name: string) => name in mocks ? mocks[name] : req(name), exports);
  return exports;
}
function elements(node: React.ReactNode): React.ReactElement<Record<string, any>>[] { // eslint-disable-line @typescript-eslint/no-explicit-any
  if (!React.isValidElement<Record<string, any>>(node)) return []; // eslint-disable-line @typescript-eslint/no-explicit-any
  return [node, ...React.Children.toArray(node.props.children).flatMap(elements)];
}
const routeParts = compile('src/components/esign-signer-v3-route.tsx', {
  '../server/esign/actions-v3': {}, '../server/esign/signer-ui': {},
  './esign-signer-v3': { SignerV3: () => <section data-testid="unexpected-signer-page" /> },
});
async function visit(patch: Partial<SignerView3>, party: 't' | 'o') {
  const view = { ...base, company: '安居物業', ...patch }, d = deps(view);
  const reads = Object.fromEntries(Object.entries({ signerLeaseUI3: signerReads.signerLeaseUI3, signerCompletedUI3: signerReads.signerCompletedUI3,
    signerVoidedUI3: signerReads.signerVoidedUI3 }).map(([name, read]) =>
    [name, (s: Session, id: string) => read(s, id, d)]));
  const parts = { ...routeParts, SignerPaper3: async () => null };
  const actor = { ...session, kind: party === 't' ? 'tenant' : 'owner', locale: 'zh-TW', calendar: 'gregorian' } as Session;
  if (party === 'o') {
    const page = compile('src/app/o/leases/[id]/esign/page.tsx', {
      '@/server/esign/signer-ui': { ...reads, ownerLeaseFilesUI3: async () => ({ leaseId: 'lease', v3: true,
        completed: false, startDate: '2026-01-01', endDate: '2027-01-01' }) },
      '@/server/brand-v4': { pageBrandV4: async () => false }, '@/components/v4/signer-pages': {}, // 4.0 has its own test
      '@/components/esign-signer-v3-route': parts,
      '@/server/consent-gate': { requireCurrentConsent: async () => {} },
      '@/server/session': { getSession: async () => actor },
      '@/server/esign/access': { esignEnabled: () => true, esignAvailableFor: async () => true },
      '@/server/esign/flow': { esignFlow: { list: async () => { throw new Error('unexpected legacy read'); } } },
      '@/components/esign-section': {},
    });
    return renderToStaticMarkup(await page.default({ params: Promise.resolve({ id: 'lease' }) }));
  }
  const route = compile('src/components/v3/tenant/lease-route.tsx', {
    '../../../server/brand-v4': { pageBrandV4: async () => false }, '../../v4/signer-pages': {}, '../../v4/tenant-lease': {}, // 4.0 has its own test
    '../../../server/esign/signer-ui': reads, '../../esign-signer-v3-route': parts,
    '../../../server/b090-tenant-lease-repair': { tenantLeaseView: async () => ({ state: 'ready',
      terms: { start: '2026-01-01', end: '2027-01-01', rentMinor: 100000, depositMinor: 200000, currency: 'TWD', dueDay: 5 },
      signedPdfs: [{ id: 'existing-copy', current: true, created_at: '2026-01-01T00:00:00Z' }],
      money: { lease: { place: '信義路', firm: '公司' } } }) },
    './handover-entry': { TenantHandoverLeaseEntry: () => <p>existing handover</p> }, '../topup/entry': { TenantSettlementEntry: () => null },
    '../../first-period-summary': { FirstPeriodSummary: () => <p>existing first period</p> },
    '../../pdf-download-button': { PdfDownloadButton: () => <p>existing lease PDF</p> },
  });
  const shell = route.TenantLeaseV3Route({ session: actor, leaseId: 'lease' }).props.children;
  return renderToStaticMarkup(await shell.props.children.type(shell.props.children.props));
}
test('TEN-62-AC2: a personally signed open lease keeps its terms alongside the upload step', async () => {
  const html = await visit({ status: 'completed', versionStatus: 'signing', needsIdPhotos: true }, 't');
  // Spec-Change: MGT-203-AC6: a tenant is offered only signed copies, never the file this app would make.
  assert.match(html, /我的租約.*unexpected-signer-page.*tenant-lease-terms/);
  assert.doesNotMatch(html, /existing lease PDF/);
});
for (const party of ['t', 'o'] as const) {
  // Spec-Change: db6c17ba 07-brand/brand-3.0-1113/stories.md:2475 (TEN-62). No standalone ID gate on ordinary/voided leases.
  test(`TEN-60-AC3 / OWN-37 R3-B1 ${party}: later personally completed visit retains the lease`, async () => {
    const html = await visit({ status: 'completed', versionStatus: 'signing' }, party);
    assert.match(html, party === 't' ? /我的租約/ : /租約與合約/);
    assert.doesNotMatch(html, /unexpected-signer-page|你已完成簽署。/);
    if (party === 't') assert.doesNotMatch(html, /idv-gate|\/t\/id/);
    if (party === 't') for (const content of ['tenant-lease-terms',
      'existing-copy', 'existing first period', 'existing handover']) assert.ok(html.includes(content), content);
    assert.deepEqual(await signerTasksUI3(session, undefined, deps({ ...base, status: 'completed' })), []);
  });
  test(`TEN-60-AC14 / OWN-37 R3-B1 ${party}: voided notice card precedes the intact lease`, async () => {
    const html = await visit({ versionStatus: 'voided' }, party);
    assert.match(html, party === 't' ? /我的租約/ : /租約與合約/);
    assert.match(html, /class="card pad"[^>]*data-testid="signer-voided-v3"/);
    assert.match(html, /此份簽署已由安居物業作廢，你無需再簽署。/);
    assert.match(html, /如安居物業重新送出，你會另外收到通知。/);
    assert.ok(html.indexOf('signer-voided-v3') < html.indexOf(party === 't' ? '我的租約' : '租約與合約'));
    assert.doesNotMatch(html, /unexpected-signer-page/);
    if (party === 't') assert.doesNotMatch(html, /idv-gate|\/t\/id/);
    if (party === 't') for (const content of ['tenant-lease-terms',
      'existing-copy', 'existing first period', 'existing handover']) assert.ok(html.includes(content), content);
  });
  test(`TEN-60-AC3 / OWN-37 R3-B1 ${party}: sign action completion alone shows the immediate done heading`, async () => {
    for (const completion of ['done', 'complete'] as const) {
      const slots: unknown[] = []; let index = 0;
      const ui = compile('src/components/esign-signer-v3.tsx', {
        react: { ...React, useEffect() {}, useRef: () => ({ current: null }), useContext: () => () => {}, useTransition: () => [false, () => {}],
          useState: (initial: unknown) => { const i = index++; if (!(i in slots)) slots[i] = initial;
            return [slots[i], (value: unknown) => { slots[i] = value; }]; } },
        'next/navigation': { useRouter: () => ({ refresh() { throw new Error('completion must stay local'); } }) },
        './esign-review': { EsignReview: () => null },
      });
      let calls = 0;
      const actions: SignerActions3 = { email: async () => { throw new Error('unexpected email'); }, step: async () => { throw new Error('unexpected step'); },
        sign: async () => { calls++; return { ok: true, leaseId: 'lease', completion }; } };
      const draw = () => { index = 0; return elements(ui.SignerV3({
        view: { ...base, status: 'pending_signature', signBy: null }, party, actions })); };
      await draw().find(n => n.props.onSubmit)!.props.onSubmit({ strokes: [] });
      const nodes = draw();
      assert.equal(calls, 1);
      assert.equal(nodes.find(n => n.type === 'h1')!.props.children, completion === 'done' ? '你已完成簽署。' : '租約已完成簽署。');
      assert.equal(nodes.some(n => n.props.onSubmit), false);
      // Spec-Change: TEN-60-AC3 / OWN-37-AC3, WALK-1222 E6: 「我的租約」 is a tenant page, so an owner is not sent there.
      const waiting = nodes.some(n => n.props.children === '所有簽署人完成後，即可在「我的租約」下載已簽署的租約。');
      assert.equal(waiting, completion === 'done' && party === 't');
      assert.equal(nodes.some(n => n.props.children === '下載已簽署的租約'), completion === 'complete');
    }
  });
}
