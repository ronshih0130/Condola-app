// Spec-Change: docs/b001-s3-signer-r2.md; PR-085 a and Round 24.
import assert from 'node:assert/strict';
import test from 'node:test';
import { signingDate3, maskSignerEmail3, type SignerView3 } from '../../lib/esign-signer-v3';
import { signerLeaseUI3, signerTasksUI3, ownerLeaseFilesUI3, type SignerReadDeps } from './signer-ui';
import { EsignDenied, EsignUnavailable } from './access';
import { brandV3ReadForOrg } from '../brand-v3';
import { EsignFlowV3 } from './v3';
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
test('TEN-60 S11: transport availability is explicit and never sends', () => {
  assert.deepEqual(new EsignFlowV3().identityAvailability(), { email: false, line: false });
  assert.deepEqual(new EsignFlowV3({ mail: async () => { throw new Error('must not send'); } }).identityAvailability(), { email: true, line: false });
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

test('TEN-60-AC3: personally signed keeps waiting frame while other signers are pending, without home task', async () => {
  const d = deps({ ...base, status: 'completed', versionStatus: 'signing' });
  assert.equal((await signerLeaseUI3(session, 'lease', d))?.status, 'completed');
  assert.deepEqual(await signerTasksUI3(session, undefined, d), []);
});
