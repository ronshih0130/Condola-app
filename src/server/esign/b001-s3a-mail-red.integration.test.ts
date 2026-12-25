/** TEN-60-AC5/AC8/AC11/AC12, OWN-37-AC4, PR-078 OQ-2. Disposable DB ONLY; committed fixtures + scoped cleanup.
 * Spec-Change: hub 07-brand/brand-3.0-1113/stories.md Round 24, PR #98 ff07f99e.
 * Base-compatible imports, production singleton + useEmailBinding, never deps.mail.
 * Proof: --base 90e64020 --test <this file> --expect B001S3AMAIL-RED
 *        --cmd "bash scripts/red-on-base-db.sh {tests}"
 * NOT RUN by the offline author. Copy below is synthetic, never production approval.
 */
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import ts from 'typescript';
import { PDFDocument } from 'pdf-lib';
import { disposableDbUrl } from '../test-disposable-db';
import { query, withClient } from '../db';
import { buildStoredConsent } from '../consent';
import { insertTestAuthSession } from '../test-auth-session';
import { useEmailBinding as setEmailBinding, type MailMessage } from '../mail';
import type { Session } from '../types';
import { issuePortalInvite } from '../portal-invite';
import { signingTermsOn } from './lease-terms';
import { esignFlowV3 } from './v3';

disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);

// The existing singleton already owns a deps object on base. Only copy/clock are installed here;
// the production transport and transaction runner MUST remain the defaults on both base and head.
const internal = esignFlowV3 as unknown as { deps: Record<string, unknown> };
const fixtureCatalog = {
  code: { approved: true, approval: 'TEST Round24-Q1', version: 'test', subject: 'TEST', body: 'TEST {code} {minutes}' },
  signing: { approved: true, approval: 'TEST Round24-Q2-Q3-Q5', version: 'test', subject: 'TEST signing',
    body: 'TEST {company} {property} {deadline}', legalNotice: 'TEST legal', cta: 'TEST open' },
};

// Execute the production action with only its Next/request admission boundary supplied.
// The real singleton, transaction, renderer and transport remain intact. Loaded AFTER
// the base transport marker, so newer action imports cannot make the base proof red.
function actions(session: Session) {
  const source = readFileSync(new URL('./actions-v3.ts', import.meta.url), 'utf8');
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports: { actionEsignEmail3?: (form: FormData) => Promise<unknown>; actionEsignSend3?: (form: FormData) => Promise<unknown> } = {};
  const requireHere = createRequire(import.meta.url);
  const mocks: Record<string, unknown> = {
    '@/server/b017-custom-role-governance': { guardEffectiveSession: async () => session },
    'next/headers': { headers: async () => new Map() },
    'next/navigation': { notFound: () => { throw new Error('NEXT_NOT_FOUND'); } },
    'next/cache': { revalidatePath: () => {} },
    '../brand-v3': { brandV3ReadForOrg: async () => true },
    '../consent-gate': { requireCurrentConsent: async () => {} },
    '../session': { getSession: async () => session },
    './v3': { esignFlowV3 },
  };
  new Function('require', 'exports', code)((name: string) => name in mocks ? mocks[name] : requireHere(name), exports);
  return exports;
}

const emailAction = (session: Session) => actions(session).actionEsignEmail3!;

test('B001-S3a-mail production composition, rollback and recipient binding', async t => {
  const envKeys = ['ESIGN_ENABLED', 'ESIGN_V3_MAIL_ENABLED', 'ESIGN_EMAIL_SECRET', 'MAIL_PROVIDER', 'BREVO_API_KEY', 'CONDOLA_SITE_URL', 'CONDOLA_ENV', 'MAIL_ALLOWED_RECIPIENTS', 'MAIL_ALLOWED_UNTIL', 'MAIL_DAILY_LIMIT'] as const;
  const savedEnv = envKeys.map(key => [key, process.env[key]] as const);
  const savedDeps = internal.deps, savedFetch = globalThis.fetch;
  const org = randomUUID(), admin = randomUUID(), tenant = randomUUID(), contact = randomUUID();
  const users = [admin, tenant];
  process.env.CONDOLA_ENV = 'test';
  process.env.MAIL_ALLOWED_UNTIL = new Date(Date.now() + 3_600_000).toISOString();
  process.env.MAIL_DAILY_LIMIT = '200';
  process.env.MAIL_ALLOWED_RECIPIENTS = `${tenant}@example.invalid,${admin}@example.invalid,pending@example.invalid`;
  const captured: MailMessage[] = [];
  const logs: unknown[] = [];
  const originals = { info: console.info, warn: console.warn, error: console.error };
  let clock = new Date();
  // The steps move this clock about three minutes ahead, the database keeps the real time, and both count days in the
  // organization's timezone. The last hour of the day in Taipei is the first one in Tokyo, so they never see two days.
  const timezone = clock.getUTCHours() === 15 ? 'Asia/Tokyo' : 'Asia/Taipei';
  const install = (catalog: unknown = fixtureCatalog) => { internal.deps = { catalog, now: () => clock }; };
  const capture = () => setEmailBinding({ send: async m => { captured.push(m as MailMessage); return { messageId: 'capture-only' }; } });
  process.env.ESIGN_ENABLED = 'true'; process.env.ESIGN_V3_MAIL_ENABLED = 'true';
  process.env.ESIGN_EMAIL_SECRET = 'synthetic-only-b001-s3a-mail-secret-0123456789';
  process.env.MAIL_PROVIDER = 'cloudflare'; process.env.CONDOLA_SITE_URL = 'https://staging.condola.app';
  globalThis.fetch = async () => { throw new Error('Network forbidden'); };
  for (const key of ['info', 'warn', 'error'] as const) console[key] = (...args) => { logs.push(args); };
  install({ code: fixtureCatalog.code, signing: null }); capture();
  try {
    // New org avoids modifying seeded flags. All identifiers belong to this test.
    await query(`INSERT INTO organizations(id,name,country_code,default_currency,timezone,live_enabled,feature_flags)
      VALUES($1,'Mail fixture','TW','TWD',$2,true,'{"esign":true,"brand_v2":true,"brand_v3":true}')`, [org, timezone]);
    for (const user of users) {
      await query(`INSERT INTO auth.users(id,email,email_confirmed_at,last_sign_in_at,raw_user_meta_data,role,aud)
        VALUES($1,$2,now(),now(),'{}','authenticated','authenticated')`, [user, `${user}@example.invalid`]);
      await query(`INSERT INTO profiles(id,display_name) VALUES($1,'Mail fixture') ON CONFLICT(id) DO NOTHING`, [user]);
    }
    await query(`INSERT INTO org_members(org_id,user_id,role,status) VALUES($1,$2,'admin','active')`, [org, admin]);
    await query(`INSERT INTO contacts(id,org_id,display_name,email,user_id,is_tenant) VALUES($1,$2,'Mail tenant',$3,$4,true)`, [contact, org, `${tenant}@example.invalid`, tenant]);
    const session = async (userId: string, kind: 'staff' | 'tenant'): Promise<Session> => ({
      userId, sessionId: await withClient(c => insertTestAuthSession(c, userId)), orgId: org, liveOrgId: org, environment: 'live',
      kind, role: kind === 'staff' ? 'admin' : null, email: `${userId}@example.invalid`, name: 'Fixture', locale: 'zh-TW',
      calendar: 'gregorian', leaseId: null, consent: buildStoredConsent('reconsent'),
    });
    const manager = await session(admin, 'staff'), signer = await session(tenant, 'tenant');
    const newLease = async (party = contact) => {
      const property = randomUUID(), unit = randomUUID(), id = randomUUID();
      await query(`INSERT INTO properties(id,org_id,name,country_code,currency,timezone) VALUES($1,$2,'Mail property','TW','TWD',$3)`, [property, org, timezone]);
      await query(`INSERT INTO units(id,org_id,property_id,label) VALUES($1,$2,$3,'Mail unit')`, [unit, org, property]);
      await query(`INSERT INTO leases(id,org_id,property_id,unit_id,target_unit_id,start_date,end_date,currency,rent_amount_minor)
        VALUES($1,$2,$3,$4,$4,'2032-01-01','2033-12-31','TWD',0)`, [id, org, property, unit]);
      await query(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'primary')`, [org, id, party]);
      return id;
    };
    const doc = await PDFDocument.create(); doc.addPage(); const pdf = new Uint8Array(await doc.save());
    const send = (leaseId: string) => esignFlowV3.send(manager, { leaseId, pair: 'company_tenant', foreign: [], pdf });
    const sent = await send(await newLease());
    // TEN-62: this mail fixture starts with a ready passport. No object storage or external transport.
    await query(`WITH doc AS (
      INSERT INTO identity_documents(org_id,contact_id,lease_id,doc_type,number_masked,storage_path,encryption_key_ref,review_status,created_by)
      VALUES ($1,$2,$3,'passport','***',$4,'fixture','pending_review',$5) RETURNING id,org_id,storage_path
    ) INSERT INTO identity_document_photos(org_id,document_id,slot,storage_path,mime_type,size_bytes,sha256)
      SELECT org_id,id,slot,storage_path || '/' || slot,'image/jpeg',4,'abc' FROM doc CROSS JOIN unnest(ARRAY['front','selfie']) slot`,
    [org, contact, sent.leaseId, randomUUID(), tenant]);
    const step = (type: 'email' | 'consent', who = signer) => esignFlowV3.step(who, { type, caseId: sent.caseId, versionId: sent.versionId });
    const state = async () => (await query<{ state: { signers: { id: string; emailChallenge?: unknown; emailResends?: unknown[] }[] } }>('SELECT state FROM esign_versions WHERE id=$1', [sent.versionId])).rows[0].state;
    await step('consent');
    let issueError: unknown;
    try { await step('email'); } catch (error) { issueError = error; }
    // Only the known base unavailable outcome may reach the marker. Unrelated fixture/DB failures aren't proof.
    // Known base outcomes only: pre-#341 `EsignUnavailable('Email code unavailable')`, or #341's injected-only path
    // refusing with FlowError 'esign.email.paused' when no `deps.mail` is wired. Anything else is not proof.
    if (issueError) {
      const known = (issueError as { reason?: string }).reason === 'Email code unavailable'
        || (issueError as { key?: string }).key === 'esign.email.paused';
      assert.ok(known, `unexpected base failure: ${String(issueError)}`);
    }
    assert.equal(captured.length, 1, 'B001S3AMAIL-RED: default v3 composition did not synchronously dispatch one code');
    assert.equal(issueError, undefined);
    const firstCode = /TEST (\d{6}) /.exec(captured[0].text)![1];
    assert.match(firstCode, /^\d{6}$/);
    assert.equal(captured[0].to, `${tenant}@example.invalid`);

    await t.test('unapproved catalog and OFF switch: no send, unavailable UI, unchanged state', async () => {
      const before = await state(), count = captured.length;
      install({ code: null, signing: null });
      await assert.rejects(step('email'));
      assert.equal((await esignFlowV3.signerView(signer, sent.caseId, sent.versionId)).emailAvailable, false);
      install({ code: fixtureCatalog.code, signing: null }); process.env.ESIGN_V3_MAIL_ENABLED = 'false';
      await assert.rejects(step('email')); assert.deepEqual(await state(), before);
      assert.equal(captured.length, count); process.env.ESIGN_V3_MAIL_ENABLED = 'true';
    });
    await t.test('one signer outside the test list stops the whole send before the first Email', async () => {
      const second = randomUUID(), other = randomUUID(), listed = process.env.MAIL_ALLOWED_RECIPIENTS!, count = captured.length;
      users.push(second);
      // The same mailbox name with two tags is two people. Only the first tag is on the list.
      const tagged = `${second}+two@example.invalid`;
      await query(`INSERT INTO auth.users(id,email,email_confirmed_at,last_sign_in_at,raw_user_meta_data,role,aud) VALUES($1,$2,now(),now(),'{}','authenticated','authenticated')`, [second, tagged]);
      await query(`INSERT INTO profiles(id,display_name) VALUES($1,'Mail fixture') ON CONFLICT(id) DO NOTHING`, [second]);
      await query(`INSERT INTO contacts(id,org_id,display_name,email,user_id,is_tenant) VALUES($1,$2,'Second tenant',$3,$4,true)`, [other, org, tagged, second]);
      const leaseId = await newLease();
      await query(`INSERT INTO lease_parties(org_id,lease_id,contact_id,role) VALUES($1,$2,$3,'co_tenant')`, [org, leaseId, other]);
      const cases = async () => (await query('SELECT 1 FROM esign_cases WHERE lease_id=$1', [leaseId])).rowCount;
      const form = new FormData();
      form.set('leaseId', leaseId); form.set('pair', 'company_tenant'); form.set('preparedTerms', await withClient(c => signingTermsOn(c, org, leaseId))); form.set('pdf', new File([pdf], 'lease.pdf', { type: 'application/pdf' }));
      install();
      process.env.MAIL_ALLOWED_RECIPIENTS = `${listed},${second}+one@example.invalid`;
      const { actionEsignSend3 } = actions(manager);
      assert.deepEqual(await actionEsignSend3!(form), { ok: false, error: 'errors.generic', emailOutcome: 'rejected', reason: 'recipient' });
      assert.equal(captured.length, count, 'the listed first signer gets nothing either');
      assert.equal(await cases(), 0, 'nothing is saved');
      process.env.MAIL_ALLOWED_RECIPIENTS = `${listed},${tagged}`;
      assert.equal((await send(leaseId)).leaseId, leaseId);
      assert.deepEqual(captured.slice(count).map(m => m.to).sort(), [`${tenant}@example.invalid`, tagged].sort());
      captured.length = count; process.env.MAIL_ALLOWED_RECIPIENTS = listed; install({ code: fixtureCatalog.code, signing: null });
    });
    await t.test('AC12 definite rejection rolls back without a wait; unknown keeps challenge and countdown; no automatic retry', async () => {
      clock = new Date(clock.getTime() + 61_000);
      const before = await state();
      const auditCount = async () => (await query('SELECT id FROM esign_audit_events WHERE case_id=$1', [sent.caseId])).rowCount;
      const beforeAudit = await auditCount();
      const action = emailAction(signer), form = new FormData();
      form.set('caseId', sent.caseId); form.set('versionId', sent.versionId);
      let rejections = 0;
      // Exercise an actual provider rejection through sendMail using an offline HTTP response.
      process.env.MAIL_PROVIDER = 'brevo'; process.env.BREVO_API_KEY = 'synthetic-test-only';
      const blockedFetch = globalThis.fetch;
      globalThis.fetch = async () => { rejections++; return new Response('{}', { status: 400 }); };
      try {
        assert.deepEqual(await action(form), { ok: false, error: 'errors.generic', emailOutcome: 'rejected' });
      } finally { process.env.MAIL_PROVIDER = 'cloudflare'; globalThis.fetch = blockedFetch; }
      assert.deepEqual(await state(), before); assert.equal(await auditCount(), beforeAudit);
      assert.equal(rejections, 1);
      let bindingRejects = 0;
      setEmailBinding({ send: async () => { bindingRejects++; return { error: 'Synthetic rejection' }; } });
      assert.deepEqual(await action(form), { ok: false, error: 'errors.generic', emailOutcome: 'rejected' });
      assert.deepEqual(await state(), before); assert.equal(await auditCount(), beforeAudit);
      assert.equal(bindingRejects, 1);
      const rejectedView = await esignFlowV3.signerView(signer, sent.caseId, sent.versionId);
      assert.equal(rejectedView.secondsUntilResend, 0); assert.equal(rejectedView.remainingResends, 5);
      assert.equal(rejectedView.canRequestCode, true);
      let resends = 0;
      for (const mode of ['timeout', 'disconnect']) {
        let calls = 0;
        const prior = await state(), priorAudit = await auditCount();
        setEmailBinding({ send: async () => {
          calls++;
          if (mode === 'timeout') return new Promise(() => {});
          if (mode === 'disconnect') throw new Error('Synthetic disconnect');
          throw new Error('Unexpected transport mode');
        } });
        assert.deepEqual(await action(form), { ok: true, leaseId: sent.leaseId, emailOutcome: 'unknown' });
        const current = await state(), currentSigner = current.signers.find(s => s.id === tenant)!;
        assert.ok(currentSigner.emailChallenge); assert.notDeepEqual(current, prior);
        assert.equal(currentSigner.emailResends?.length, ++resends);
        assert.ok((await auditCount())! > priorAudit!);
        const view = await esignFlowV3.signerView(signer, sent.caseId, sent.versionId);
        assert.equal(view.secondsUntilResend, 60); assert.equal(view.remainingResends, 5 - resends);
        assert.equal(view.canRequestCode, false);
        await assert.rejects(step('email')); // Immediate manual retry cannot bypass the wait.
        assert.deepEqual(await state(), current); assert.equal(calls, 1);
        clock = new Date(clock.getTime() + 61_000);
      }
      capture(); await step('email');
      assert.equal((await state()).signers.find(s => s.id === tenant)?.emailResends?.length, resends + 1);
    });
    await t.test('company current login email must still equal frozen email', async () => {
      await step('consent', manager);
      await query('UPDATE auth.users SET email=$2 WHERE id=$1', [admin, `changed.${admin}@example.invalid`]);
      const count = captured.length;
      await assert.rejects(step('email', manager)); assert.equal(captured.length, count);
      await query('UPDATE auth.users SET email=$2 WHERE id=$1', [admin, `${admin}@example.invalid`]);
    });
    await t.test('AC11 joined/pending notices are synchronous, sender suppressed, all failures roll back', async t => {
      install(); capture();
      const joinedLease = await newLease(), start = captured.length;
      await query("UPDATE profiles SET locale='en' WHERE id=ANY($1::uuid[])", [users]);
      await query("UPDATE contacts SET locale='en' WHERE id=$1", [contact]);
      await send(joinedLease);
      assert.equal(captured.length, start + 1);
      const joinedNotices = captured.slice(start);
      assert.deepEqual(joinedNotices.map(m => m.to).sort(), [`${tenant}@example.invalid`]);
      // Spec-Change: TEN-63-AC3, the tenant's link opens the signing's own lease through its route instead of /t/lease.
      assert.ok(joinedNotices.find(m => m.to === `${tenant}@example.invalid`)!.text.includes('https://staging.condola.app/t/lease/signing?'));
      assert.equal(joinedNotices.some(m => m.to === `${admin}@example.invalid`), false);
      const pending = randomUUID(), invitation = randomUUID(), token = randomUUID().replaceAll('-', '');
      await query(`INSERT INTO contacts(id,org_id,display_name,email,is_tenant) VALUES($1,$2,'Pending','pending@example.invalid',true)`, [pending, org]);
      const leaseId = await newLease(pending);
      await query(`INSERT INTO invitations(id,org_id,kind,contact_id,lease_id,email,code_hash,status,expires_at,invited_by)
        VALUES($1,$2,'tenant',$3,$4,'wrong@example.invalid',$5,'pending',clock_timestamp()+interval '14 days',$6)`,
        [invitation, org, pending, leaseId, createHash('sha256').update(token).digest('hex'), admin]);
      await query('INSERT INTO portal_invite_secrets(invitation_id,token) VALUES($1,$2)', [invitation, token]);
      const count = captured.length;
      await assert.rejects(send(leaseId)); assert.equal(captured.length, count);
      assert.equal((await query('SELECT id FROM esign_cases WHERE lease_id=$1', [leaseId])).rowCount, 0);
      await query("UPDATE invitations SET email='pending@example.invalid' WHERE id=$1", [invitation]);
      const pendingSigning = await send(leaseId); assert.equal(captured.length, count + 1);
      const pendingNotices = captured.slice(count);
      assert.deepEqual(pendingNotices.map(m => m.to).sort(), ['pending@example.invalid']);
      assert.ok(pendingNotices.find(m => m.to === 'pending@example.invalid')!.text.includes(`/accept/${token}`));
      await t.test('migration runtime: invite validity, expiry, rotation, missing-token refusal, terminal revoke and ordinary rotation', async () => {
        // Runtime migration coverage: expiry comes from the signing, not the generic invite TTL.
        const bound = async () => (await query<{ status: string; signing_version_id: string; expires_at: Date; sign_by: Date }>(
          `SELECT i.status,i.signing_version_id,i.expires_at,v.sign_by FROM invitations i
            JOIN esign_versions v ON v.id=i.signing_version_id WHERE i.id=$1`, [invitation])).rows[0];
        assert.equal((await bound()).signing_version_id, pendingSigning.versionId);
        await assert.rejects(query("UPDATE invitations SET signing_version_id=$2 WHERE id=$1", [invitation, sent.versionId]), /Signing invitation binding is immutable/);
        await assert.rejects(query("UPDATE invitations SET status='revoked' WHERE id=$1", [invitation]), /Signing invitation cannot rotate/);
        const suppressed = await query<{ blocked: boolean; other_org: boolean }>(
          `SELECT app.b001s3a_generic_invite_suppressed($1,'invitation',$2) AS blocked,
            app.b001s3a_generic_invite_suppressed($3,'invitation',$2) AS other_org`, [org, invitation, randomUUID()]);
        assert.deepEqual(suppressed.rows[0], { blocked: true, other_org: false });
        assert.equal((await bound()).expires_at.toISOString(), (await bound()).sign_by.toISOString());
        await query("UPDATE invitations SET expires_at=clock_timestamp()+interval '1 hour' WHERE id=$1", [invitation]);
        assert.equal((await bound()).expires_at.toISOString(), (await bound()).sign_by.toISOString());
        // Both rotate=true and a missing-token replacement refuse atomically. An unrelated signer can still progress.
        const inviteInput = { kind: 'tenant' as const, contactId: pending, pageId: leaseId, leaseId, signing: true };
        await assert.rejects(issuePortalInvite(manager, { ...inviteInput, rotate: true }, 'https://staging.condola.app'), (error: unknown) => (error as { cause?: { code?: string } }).cause?.code === '23514');
        assert.equal((await bound()).status, 'pending');
        assert.equal((await query('SELECT id FROM invitations WHERE org_id=$1 AND contact_id=$2', [org, pending])).rowCount, 1);
        await query('DELETE FROM portal_invite_secrets WHERE invitation_id=$1', [invitation]);
        await assert.rejects(issuePortalInvite(manager, inviteInput, 'https://staging.condola.app'), (error: unknown) => (error as { cause?: { code?: string } }).cause?.code === '23514');
        assert.equal((await bound()).status, 'pending');
        await query('INSERT INTO portal_invite_secrets(invitation_id,token) VALUES($1,$2)', [invitation, token]);
        await esignFlowV3.step(manager, { type: 'consent', caseId: pendingSigning.caseId, versionId: pendingSigning.versionId });
        await esignFlowV3.step(manager, { type: 'void', caseId: pendingSigning.caseId, versionId: pendingSigning.versionId, reason: 'Fixture void' });
        assert.equal((await bound()).status, 'revoked');
        await assert.rejects(query("UPDATE invitations SET status='accepted' WHERE id=$1", [invitation]), /Signing invitation expired/);
        const ordinary = await issuePortalInvite(manager, inviteInput, 'https://staging.condola.app');
        assert.equal(ordinary.activated, false);
        const rotated = await issuePortalInvite(manager, { ...inviteInput, rotate: true }, 'https://staging.condola.app');
        assert.equal(rotated.activated, false);
        if (!ordinary.activated && !rotated.activated) assert.notEqual(rotated.token, ordinary.token);
      });

      for (const outcome of ['rejected', 'disconnect', 'timeout'] as const) {
        const failedLease = await newLease();
        let failedCalls = 0;
        const committedAtDispatch: (number | null)[] = [];
        setEmailBinding({ send: async () => {
          failedCalls++;
          // A separate connection must not see uncommitted phase-2 writes.
          committedAtDispatch.push((await query(`SELECT v.id FROM esign_versions v JOIN esign_cases c ON c.id=v.case_id
            WHERE c.lease_id=$1 AND v.status='sent'`, [failedLease])).rowCount);
          if (outcome === 'disconnect') throw new Error('Synthetic disconnect');
          if (outcome === 'timeout') return new Promise(() => {});
          return { error: 'Synthetic rejection' };
        } });
        await assert.rejects(send(failedLease), (error: unknown) =>
          (error as { outcome: string }).outcome === (outcome === 'rejected' ? 'rejected' : 'unknown'));
        assert.deepEqual(committedAtDispatch, [0]);
        assert.equal((await query('SELECT id FROM esign_cases WHERE lease_id=$1', [failedLease])).rowCount, 0);
        assert.equal((await query('SELECT id FROM invitations WHERE signing_version_id IN (SELECT id FROM esign_versions WHERE case_id IN (SELECT id FROM esign_cases WHERE lease_id=$1))', [failedLease])).rowCount, 0);
        assert.equal(failedCalls, 1, 'no automatic resend');
      }
      const audit = await query(`SELECT a.payload FROM esign_audit_events a JOIN esign_cases c ON c.id=a.case_id WHERE c.org_id=$1`, [org]);
      const events = await query(`SELECT vars FROM app.b028_notification_events WHERE org_id=$1`, [org]);
      const output = JSON.stringify([audit.rows, events.rows, logs]);
      for (const sensitive of [firstCode, token, 'https://staging.condola.app/accept/']) assert.ok(!output.includes(sensitive));
    });
  } finally {
    internal.deps = savedDeps; globalThis.fetch = savedFetch; setEmailBinding(undefined);
    Object.assign(console, originals);
    for (const [key, value] of savedEnv) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    // Committed fixture cleanup only, on a revalidated disposable DB. Retention triggers otherwise deliberately
    // forbid deleting signing evidence. No schema/trigger definitions or production RLS are changed.
    disposableDbUrl(process.env.DATABASE_URL, process.env.CONDOLA_RLS_DISPOSABLE);
    await withClient(async c => {
      await c.query('BEGIN');
      try {
        await c.query("SET LOCAL session_replication_role = 'replica'");
        const versions = `SELECT v.id FROM esign_versions v JOIN esign_cases ec ON ec.id=v.case_id WHERE ec.org_id=$1`;
        for (const table of ['esign_signature_images', 'esign_signers']) await c.query(`DELETE FROM ${table} WHERE version_id IN (${versions})`, [org]);
        for (const table of ['esign_audit_events', 'esign_retention_extensions']) await c.query(`DELETE FROM ${table} WHERE case_id IN (SELECT id FROM esign_cases WHERE org_id=$1)`, [org]);
        await c.query('DELETE FROM portal_invite_secrets WHERE invitation_id IN (SELECT id FROM invitations WHERE org_id=$1)', [org]);
        await c.query('DELETE FROM invitations WHERE org_id=$1', [org]);
        await c.query(`DELETE FROM esign_versions WHERE id IN (${versions})`, [org]);
        const tables = await c.query<{ table_schema: string; table_name: string }>(`SELECT table_schema,table_name FROM information_schema.columns c
          WHERE table_schema IN ('public','app') AND column_name='org_id'
            AND EXISTS (SELECT 1 FROM pg_tables p WHERE p.schemaname=c.table_schema AND p.tablename=c.table_name)`);
        for (const { table_schema, table_name } of tables.rows) await c.query(
          `DELETE FROM "${table_schema}"."${table_name.replaceAll('"', '""')}" WHERE org_id=$1`, [org]);
        await c.query('DELETE FROM organizations WHERE id=$1', [org]);
        await c.query('DELETE FROM auth_sessions WHERE user_id=ANY($1::uuid[])', [users]);
        await c.query('DELETE FROM profiles WHERE id=ANY($1::uuid[])', [users]);
        await c.query('DELETE FROM auth.users WHERE id=ANY($1::uuid[])', [users]);
        await c.query('COMMIT');
      } catch (error) { await c.query('ROLLBACK'); throw error; }
    });
  }
});
