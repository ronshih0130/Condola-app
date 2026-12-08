// PR-081, design amendment 1, MGT-158-AC24 / TEN-60-AC11. Offline phase-2 regression.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import ts from 'typescript';
import { PDFDocument } from 'pdf-lib';
import type { EsignFlowV3 } from './v3';
import type { Connection } from './repo';
import type { Session } from '../types';
import { buildStoredConsent } from '../consent';

const requireHere = createRequire(import.meta.url);
// Only the lock/storage/authority boundaries are supplied; production send/renderer/dispatch run unchanged.
const code = ts.transpileModule(readFileSync(new URL('./v3.ts', import.meta.url), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const loaded: { EsignFlowV3?: typeof EsignFlowV3 } = {};
new Function('require', 'exports', code)((name: string) => name === './lock'
  ? { lockSigningLeaseForCreate: async () => {} } : requireHere(name), loaded);
const Flow = loaded.EsignFlowV3!;
const admin = '11111111-1111-4111-8111-111111111111';
const tenant = '22222222-2222-4222-8222-222222222222';
const lease = '33333333-3333-4333-8333-333333333333';
const otherStaff = '44444444-4444-4444-8444-444444444444';
const session = { userId: admin, orgId: 'org', liveOrgId: 'org', kind: 'staff', role: 'admin',
  environment: 'live', locale: 'en', consent: buildStoredConsent('reconsent') } as Session;

test('phase 2 awaits every notice before commit, suppresses sender, and rolls back every failure', async () => {
  const saved = [process.env.ESIGN_V3_MAIL_ENABLED, process.env.CONDOLA_SITE_URL, process.env.MAIL_PROVIDER];
  const { useEmailBinding: setBinding } = requireHere('../mail') as typeof import('../mail');
  setBinding(null); process.env.MAIL_PROVIDER = 'cloudflare';
  process.env.ESIGN_V3_MAIL_ENABLED = 'true'; process.env.CONDOLA_SITE_URL = 'https://staging.condola.app';
  try {
    const pdfDoc = await PDFDocument.create(); pdfDoc.addPage(); const pdf = await pdfDoc.save();
    for (const mode of ['sent', 'rejected', 'unknown', 'timeout', 'paused', 'off', 'sandbox'] as const) {
      let transaction = false, committed = false, writes = 0;
      const recipients: string[] = [];
      const events: string[] = [];
      process.env.ESIGN_V3_MAIL_ENABLED = mode === 'off' ? 'false' : 'true';
      const client = { query: async (sql: string) => {
        if (sql.includes('SELECT o.firm_kind')) return { rows: [{ firm_kind: 'company', created_by: admin, admin: true }] };
        if (sql.includes('b001s3a_company_signer_ok')) return { rows: [{ ok: true }] };
        if (sql.includes(' AS today')) return { rows: [{ today: '2026-11-24', maximum: '2026-12-24', timezone: 'Asia/Taipei' }] };
        if (sql.includes(' AS sign_by')) return { rows: [{ sign_by: new Date('2026-12-24T16:00:00Z') }] };
        if (sql === 'SELECT name FROM organizations WHERE id=$1') return { rows: [{ name: '安居物業' }] };
        if (sql.includes('AS case_id')) return { rows: [] };
        if (sql.includes('b001s3_bell_signer')) { writes++; return { rows: [] }; }
        if (sql.includes('o.name AS company')) return { rows: [{ company: '安居物業', property: '測試物件', deadline: '2026-12-24' }] };
        // room_invite_v1 read: OFF keeps the legacy user_id signer classification this test pins.
        if (sql.includes("rs.key='room_invite_v1'")) return { rows: [{ enabled: false }] };
        throw new Error('Unexpected fixture query: ' + sql);
      } } as unknown as Connection;
      const flow = new Flow({ enabled: () => true, timeoutMs: 5,
        run: async (_actor, work) => {
          transaction = true;
          try { const result = await work(client); committed = true; events.push('commit'); return result; }
          catch (error) { writes = 0; events.push('rollback'); throw error; }
          finally { transaction = false; }
        },
        mail: mode === 'paused' ? undefined : async message => {
          assert.equal(transaction, true); assert.equal(committed, false); assert.ok(writes > 0);
          recipients.push(message.to); events.push('mail');
          assert.match(message.text, /12\/24（四）/);
          assert.match(message.text, /電子形式同意須知/);
          // Fail on the second recipient, proving earlier accepted notices cannot commit partial DB state.
          if (recipients.length === 2) {
            if (mode === 'rejected') return { ok: false, skipped: true, reason: 'provider rejected', outcome: 'rejected' };
            if (mode === 'unknown') throw new Error('Synthetic disconnect');
            if (mode === 'timeout') return new Promise(() => {});
          }
          return { ok: true, messageId: 'fixture', provider: 'cloudflare' };
        },
      });
      Object.assign(flow, {
        v3Org: async () => {}, staff: async () => {},
        parties: async () => [{ contactId: 'contact', userId: tenant, email: 'tenant@example.invalid', loginEmail: null, lineLinked: false, staff: false }],
        facts: async () => ({ loginEmail: 'company@example.invalid', lineLinked: false }),
        signerEmail: async (_c: unknown, _s: unknown, _v: unknown, signer: { id: string }) => signer.id === tenant ? 'tenant@example.invalid' : 'company@example.invalid',
        repo: () => ({ createCase3: async () => { writes++; }, apply: async () => { writes++; } }),
      });
      const input = { leaseId: lease, pair: 'company_tenant' as const, pdf, foreign: [], companySignerId: otherStaff };
      const actor = mode === 'sandbox' ? { ...session, environment: 'sandbox' as const, orgId: 'sandbox' } : session;
      if (['rejected', 'unknown', 'timeout', 'paused'].includes(mode)) {
        await assert.rejects(flow.send(actor, input), (error: unknown) =>
          (error as { outcome: string }).outcome === (mode === 'paused' ? 'paused' : mode === 'rejected' ? 'rejected' : 'unknown'));
        assert.equal(writes, 0); assert.equal(committed, false); assert.deepEqual(events, mode === 'paused' ? ['rollback'] : ['mail', 'mail', 'rollback']);
      } else {
        await flow.send(actor, input);
        assert.equal(committed, true);
        assert.deepEqual(recipients, mode === 'sent' ? ['tenant@example.invalid', 'company@example.invalid'] : []);
        assert.equal(events.at(-1), 'commit');
        if (mode === 'sent') {
          recipients.length = 0; events.length = 0; committed = false;
          await flow.send(actor, { ...input, companySignerId: admin });
          assert.deepEqual(recipients, ['tenant@example.invalid']);
          assert.deepEqual(events, ['mail', 'commit']);
        }
      }
    }
  } finally {
    setBinding(undefined);
    for (const [key, value] of [['ESIGN_V3_MAIL_ENABLED', saved[0]], ['CONDOLA_SITE_URL', saved[1]], ['MAIL_PROVIDER', saved[2]]]) {
      if (value === undefined) delete process.env[key!]; else process.env[key!] = value;
    }
  }
});
