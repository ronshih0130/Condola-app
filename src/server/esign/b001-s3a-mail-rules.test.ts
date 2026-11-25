// TEN-60-AC5; binding design review amendment 5: cumulative wrong attempts per signer/version.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createCase, transition, type Event } from './rules';

test('v3 wrong attempts survive resends and halt on the fifth wrong response', () => {
  let state = createCase({ versionId: 'v', body: 'fixture', documentDigest: 'a'.repeat(64), signers: [{ id: 't', role: 'tenant' }, { id: 'o', role: 'owner' }] });
  state.versions[0].v3 = true;
  state.versions[0].signBy = '2026-11-25T00:00:00Z';
  state.versions[0].signers[0].identityMethods = ['email'];
  const base = { actorId: 't', signerId: 't', role: 'tenant' as const, versionId: 'v' };
  const at = (n: number) => new Date(Date.UTC(2026, 10, 24, 0, n)).toISOString();
  const act = (event: Event) => { state = transition(state, event); };
  act({ actorId: 'admin', role: 'company_admin', versionId: 'v', type: 'send', at: at(0), presumedConsentDeadline: '2026-11-25T00:00:00Z', termsVersion: 'fixture' });
  act({ ...base, type: 'consent', kind: 'explicit', at: at(0) });
  for (let n = 0; n < 5; n++) {
    act({ ...base, type: 'issue_identity', method: 'email', at: at(n), expiresAt: at(n + 10), day: '2026-11-24', attemptCap: 5 });
    act({ ...base, type: 'check_identity', method: 'email', at: at(n), codeMatches: false });
  }
  assert.equal(state.versions[0].halted, 'identity_failed', 'resends must not reset the wrong-attempt budget');
});
