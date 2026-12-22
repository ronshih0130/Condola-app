// TEN-60-AC12: production step + domain transitions, with an in-memory transaction runner. No DB/network.
import assert from 'node:assert/strict';
import test from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { buildStoredConsent } from '../consent';
import type { Session } from '../types';
import { EsignFlowV3 } from './v3';
import { EsignDenied } from './access';
import { createCase, transition, type Event } from './rules';
import type { Connection } from './repo';
import type { MailResult } from '../mail';
import { genericSigningInviteSuppressed } from '../notification-delivery';
import type { Client } from 'pg';

const signerId = '11111111-1111-4111-8111-111111111111';
const versionId = '22222222-2222-4222-8222-222222222222';
const caseId = '33333333-3333-4333-8333-333333333333';
const session = { userId: signerId, kind: 'tenant', orgId: 'org', liveOrgId: 'org', environment: 'live', locale: 'zh-TW', consent: buildStoredConsent('reconsent') } as Session;

test('AC12 definite failures roll back; timeout/disconnect keep challenge, resend budget and countdown', async () => {
  const old = process.env.ESIGN_V3_MAIL_ENABLED;
  process.env.ESIGN_V3_MAIL_ENABLED = 'true';
  try {
    let now = '2026-11-24T00:00:00.000Z';
    let state = createCase({ versionId, body: 'fixture', documentDigest: 'a'.repeat(64), signers: [{ id: signerId, role: 'tenant' }, { id: 'owner', role: 'owner' }] });
    state.versions[0].v3 = true;
    state.versions[0].signBy = '2026-11-25T00:00:00Z';
    state.versions[0].signers[0].identityMethods = ['email'];
    const apply = (event: Event) => { state = transition(state, event); };
    apply({ type: 'send', actorId: 'admin', role: 'company_admin', versionId, at: now, presumedConsentDeadline: '2026-11-25T00:00:00Z', termsVersion: 'fixture' });
    apply({ type: 'consent', kind: 'explicit', actorId: signerId, signerId, role: 'tenant', versionId, at: now });
    let outcome: 'accepted' | 'rejected' | 'disconnect' | 'timeout' = 'rejected';
    let sends = 0;
    const c = { query: async (sql: string) => {
      if (sql.includes('AS is_primary')) return { rows: [] }; // No activation gate in this mail fixture.
      if (sql.includes(' AS day FROM organizations')) return { rows: [{ day: '2026-11-24' }] };
      if (sql === 'SELECT name FROM organizations WHERE id=$1') return { rows: [{ name: '安居物業' }] };
      if (sql.includes('SELECT o.name AS company')) return { rows: [{ company: '安居物業', timezone: 'Asia/Taipei', place: 'Fixture', tenantName: null }] };
      if (sql.includes('SELECT email FROM esign_signers')) return { rows: [{ email: 'test@example.invalid' }] };
      throw new Error('Unexpected SQL in offline fixture');
    } } as unknown as Connection;
    const doc = await PDFDocument.create(); doc.addPage(); const pdf = await doc.save();
    const flow = new EsignFlowV3({ enabled: () => true, secret: 'synthetic-key-longer-than-thirty-two-characters', now: () => new Date(now), timeoutMs: 5,
      run: async (_actor, work) => {
        const before = structuredClone(state);
        try { return await work(c); } catch (error) { state = before; throw error; }
      },
      mail: async (): Promise<MailResult> => {
        sends++;
        if (outcome === 'disconnect') throw new Error('Synthetic disconnect');
        if (outcome === 'timeout') return new Promise(() => {});
        return outcome === 'accepted' ? { ok: true, messageId: 'capture', provider: 'cloudflare' } : { ok: false, skipped: true, reason: 'brevo rejected' };
      },
    });
    // Replace only authorization/storage boundaries; run the real step dispatcher and renderer.
    Object.assign(flow, {
      load: async () => ({ leaseId: 'lease', state: state.versions[0], status: 'sent', sign_by: new Date('2026-11-25T00:00:00Z'), pdf_bytes: pdf }),
      signerEmail: async () => 'test@example.invalid',
      repo: () => ({ apply: async (_session: Session, _case: string, event: Event) => apply({ ...event, actorId: signerId, role: 'tenant' }) }),
    });
    const request = () => flow.step(session, { type: 'email', caseId, versionId });
    const initial = structuredClone(state);
    await assert.rejects(request(), (e: unknown) => (e as { outcome: string }).outcome === 'rejected');
    assert.deepEqual(state, initial);
    assert.equal((await flow.signerView(session, caseId, versionId)).secondsUntilResend, 0);
    outcome = 'timeout';
    assert.equal((await request()).emailOutcome, 'unknown');
    let view = await flow.signerView(session, caseId, versionId);
    assert.equal(view.secondsUntilResend, 60);
    assert.equal(view.company, '安居物業');
    assert.equal(view.maskedEmail, 't***@example.invalid');
    assert.equal(JSON.stringify(view).includes('test@example.invalid'), false);
    assert.equal(view.emailAvailable, true);
    assert.deepEqual(view.identityAvailable, { email: true, line: false });
    assert.equal(view.canRequestCode, false);
    assert.equal(view.retryAt, '2026-11-24T00:01:00.000Z');
    assert.equal(view.challenge?.expiresAt, view.challengeExpiresAt);
    assert.equal(view.remainingResends, 5);
    assert.ok(view.challengeExpiresAt);
    Object.assign(flow, { signerEmail: async () => { throw new Error('contact changed'); } });
    const changedContact = await flow.signerView(session, caseId, versionId);
    assert.equal(changedContact.emailAvailable, false);
    assert.equal(changedContact.identityAvailable.email, false);
    assert.equal(changedContact.canRequestCode, false);
    Object.assign(flow, { signerEmail: async () => 'test@example.invalid' });
    const committed = structuredClone(state);
    const calls = sends;
    await assert.rejects(request()); assert.equal(sends, calls); assert.deepEqual(state, committed);
    // TEN-60-AC5: reducer-only enforcement retains staff countdown, with no send or budget write.
    now = '2026-11-24T00:00:36.500Z';
    await assert.rejects(request(), (error: unknown) => {
      assert.ok(error instanceof EsignDenied);
      assert.equal(error.reason, 'Resend too soon');
      assert.deepEqual(error.vars, { retryAfterSeconds: 24 });
      return true;
    });
    assert.equal(sends, calls); assert.deepEqual(state, committed);
    now = '2026-11-24T00:01:01.000Z';
    outcome = 'rejected'; await assert.rejects(request()); assert.deepEqual(state, committed);
    view = await flow.signerView(session, caseId, versionId);
    assert.equal(view.canRequestCode, true); assert.equal(view.secondsUntilResend, 0); assert.equal(view.remainingResends, 5);
    outcome = 'disconnect'; assert.equal((await request()).emailOutcome, 'unknown');
    assert.equal((await flow.signerView(session, caseId, versionId)).remainingResends, 4);
    const last = structuredClone(state);
    process.env.ESIGN_V3_MAIL_ENABLED = 'false';
    await assert.rejects(request(), (e: unknown) => (e as { outcome: string }).outcome === 'paused');
    assert.deepEqual(state, last);
    assert.equal((await flow.signerView(session, caseId, versionId)).canRequestCode, false);
    process.env.ESIGN_V3_MAIL_ENABLED = 'true';
    now = '2026-11-24T00:02:02.000Z';
    outcome = 'accepted';
    assert.equal((await flow.step({ ...session, locale: 'en' }, { type: 'email', caseId, versionId })).emailOutcome, 'sent');
  } finally { if (old === undefined) delete process.env.ESIGN_V3_MAIL_ENABLED; else process.env.ESIGN_V3_MAIL_ENABLED = old; }
});

test('AC11 dispatcher suppresses only email signing invitations, not ordinary invitations or LINE', async () => {
  let calls = 0;
  const client = { query: async (_sql: string, args: unknown[]) => {
    calls++; assert.equal(args[0], 'org');
    return { rows: [{ suppressed: args[2] === 'signing-event' }] };
  } } as unknown as Client;
  assert.equal(await genericSigningInviteSuppressed(client, 'org', 'email', 'b028_event', 'signing-event'), true);
  assert.equal(await genericSigningInviteSuppressed(client, 'org', 'email', 'b028_event', 'ordinary-event'), false);
  assert.equal(await genericSigningInviteSuppressed(client, 'org', 'line', 'b028_event', 'signing-event'), false);
  assert.equal(await genericSigningInviteSuppressed(client, 'org', 'email', 'rent_due', 'signing-event'), false);
  assert.equal(calls, 2);
});
