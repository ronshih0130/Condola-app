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

test('TEN-60-AC5 one reducer budget: first code is free, exact 60-second boundary, five resends per day', () => {
  let state = createCase({ versionId: 'v', body: 'fixture', documentDigest: 'a'.repeat(64), signers: [{ id: 't', role: 'tenant' }, { id: 'o', role: 'owner' }] });
  state.versions[0].v3 = true;
  state.versions[0].signers[0].identityMethods = ['email'];
  state.versions[0].signBy = '2026-11-27T00:00:00.000Z';
  const at = (seconds: number) => new Date(Date.UTC(2026, 10, 24) + seconds * 1000).toISOString();
  const base = { actorId: 't', signerId: 't', role: 'tenant' as const, versionId: 'v' };
  state = transition(state, { actorId: 'admin', role: 'company_admin', versionId: 'v', type: 'send', at: at(0), presumedConsentDeadline: at(259200), termsVersion: 'fixture' });
  state = transition(state, { ...base, type: 'consent', kind: 'explicit', at: at(0) });
  const issue = (seconds: number, day = '2026-11-24') => transition(state, { ...base, type: 'issue_identity', method: 'email', at: at(seconds), expiresAt: at(seconds + 600), day, attemptCap: 5 });
  state = issue(0);
  assert.equal(state.versions[0].signers[0].emailResends?.length ?? 0, 0);
  assert.throws(() => issue(59.001), (error: unknown) => {
    assert.equal((error as Error).message, 'Resend too soon');
    assert.equal((error as { retryAfterSeconds: number }).retryAfterSeconds, 1);
    return true;
  });
  for (let n = 1; n <= 5; n++) {
    state = issue(n * 60);
    assert.equal(state.versions[0].signers[0].emailResends?.length, n);
  }
  const before = structuredClone(state);
  assert.throws(() => issue(360), /Resend limit/);
  assert.deepEqual(state, before);
  state = issue(86400, '2026-11-25');
  assert.equal(state.versions[0].signers[0].emailResends?.filter(r => r.day === '2026-11-25').length, 1);
});
