// TEN-60-AC5/AC8, OWN-37-AC4; binding B001-S3a-mail review. No DB/network.
import { productionMailFixture } from "../../../tests/mail-env";
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
const esignMailCatalog = { code: null, signing: null }; // Explicit unapproved fixture after Round 24.
import { useEmailBinding as setEmailBinding, sendMail } from '../mail';
import type { Session } from '../types';
import { buildStoredConsent } from '../consent';
import { emailCode, matchesEmailCode } from './email';
import { emailCodeV3, matchesEmailCodeV3 } from './email-v3';
import { dispatchMail3, mailAvailable3, renderMail3 } from './mail-v3';
import { testMailCatalog } from './mail-v3-fixture';
import { EsignFlowV3 } from './v3';

const session = { environment: 'live', orgId: 'org', liveOrgId: 'org', consent: buildStoredConsent('reconsent') } as Session;
const secret = 'synthetic-only-mail-secret-32-bytes-long';
const options = { catalog: testMailCatalog, secret };
const message = { to: 'capture@example.invalid', subject: 'TEST', text: '123456 TOKEN https://example.invalid/secret', html: '<p>TEST</p>' };
productionMailFixture(test);
const oldSwitch = process.env.ESIGN_V3_MAIL_ENABLED, oldProvider = process.env.MAIL_PROVIDER;
const fetchBefore = globalThis.fetch;
test.before(() => { process.env.MAIL_PROVIDER = 'cloudflare'; globalThis.fetch = async () => { throw new Error('Network forbidden'); }; });
test.after(() => {
  globalThis.fetch = fetchBefore; setEmailBinding(undefined);
  for (const [key, value] of [['ESIGN_V3_MAIL_ENABLED', oldSwitch], ['MAIL_PROVIDER', oldProvider]]) {
    if (value === undefined) delete process.env[key!]; else process.env[key!] = value;
  }
});

// AC11 regression: approving copy must not activate notices on a local HTTP origin.
test('signing readiness requires an HTTPS app destination; code readiness and OFF remain independent', async () => {
  const site = process.env.CONDOLA_SITE_URL, environment = process.env.CONDOLA_ENV;
  let sends = 0;
  setEmailBinding({ send: async () => { sends++; return { messageId: 'capture' }; } });
  const flow = new EsignFlowV3({ enabled: () => true, secret });
  try {
    delete process.env.CONDOLA_SITE_URL; delete process.env.CONDOLA_ENV;
    process.env.ESIGN_V3_MAIL_ENABLED = 'true';
    assert.equal(await mailAvailable3(session, 'signing'), true, 'copy/provider alone are ready');
    assert.throws(() => renderMail3('signing', { company: 'Fixture', property: 'Fixture', deadline: '2026-12-24',
      url: 'http://127.0.0.1:43123/t/lease' }), (e: unknown) => (e as { key: string }).key === 'errors.notFound');
    assert.equal(await flow.signingMailAvailable(session), false, 'B001S3AMAIL-ORIGIN: HTTP notice destination must not enter rendering');
    assert.equal(await flow.emailAvailable(session), true, 'code mail has no link');
    process.env.CONDOLA_SITE_URL = 'https://staging.condola.app';
    assert.equal(await flow.signingMailAvailable(session), true);
    process.env.ESIGN_V3_MAIL_ENABLED = 'false';
    assert.equal(await flow.signingMailAvailable(session), false);
    assert.equal(await flow.emailAvailable(session), false);
    assert.equal(sends, 0);
  } finally {
    if (site === undefined) delete process.env.CONDOLA_SITE_URL; else process.env.CONDOLA_SITE_URL = site;
    if (environment === undefined) delete process.env.CONDOLA_ENV; else process.env.CONDOLA_ENV = environment;
  }
});

test('empty approved-copy catalog: unavailable, zero sends, no transaction or command-ID read', async () => {
  process.env.ESIGN_V3_MAIL_ENABLED = 'true';
  let sends = 0;
  setEmailBinding({ send: async () => { sends++; return { messageId: 'capture' }; } });
  assert.throws(() => renderMail3('code', { code: '123456', minutes: '10', company: 'Fixture' }, { catalog: esignMailCatalog }));
  assert.throws(() => renderMail3('signing', { company: 'Fixture', property: 'Fixture', deadline: '12/24（四）', url: 'https://example.invalid/' }, { catalog: esignMailCatalog }));
  assert.equal(await mailAvailable3(session, 'code', { secret, catalog: esignMailCatalog }), false);
  assert.equal(await mailAvailable3(session, 'signing', { catalog: esignMailCatalog }), false);
  const flow = new EsignFlowV3({ enabled: () => true, secret, catalog: esignMailCatalog, run: async () => { throw new Error('business DB read'); } });
  const command = { type: 'email' as const, get caseId(): string { throw new Error('ID read'); }, get versionId(): string { throw new Error('ID read'); } };
  await assert.rejects(flow.step(session, command), (e: unknown) => (e as { reason: string }).reason === 'Email unavailable');
  assert.equal(await flow.emailAvailable(session), false);
  assert.equal(await flow.signingMailAvailable(session), false);
  await assert.rejects(dispatchMail3(session, 'code', message, { secret, catalog: esignMailCatalog }));
  assert.equal(sends, 0);
});

test('exact true required; sandbox and wrong live-org tuple refused even with approved copy', async () => {
  let sends = 0;
  setEmailBinding({ send: async () => { sends++; return { messageId: 'capture' }; } });
  for (const value of ['', 'false', 'TRUE', ' true ', '1']) {
    process.env.ESIGN_V3_MAIL_ENABLED = value;
    await assert.rejects(dispatchMail3(session, 'code', message, options));
  }
  delete process.env.ESIGN_V3_MAIL_ENABLED;
  await assert.rejects(dispatchMail3(session, 'signing', message, options));
  process.env.ESIGN_V3_MAIL_ENABLED = 'true';
  for (const actor of [{ ...session, environment: 'sandbox' as const }, { ...session, liveOrgId: 'other' }]) {
    await assert.rejects(dispatchMail3(actor, 'code', message, options));
  }
  assert.equal(sends, 0);
});

test('approved fixture uses production sendMail/useEmailBinding synchronously, exactly once; logs contain no sensitive fields', async () => {
  process.env.ESIGN_V3_MAIL_ENABLED = 'true';
  const captured: unknown[] = [], logs: unknown[] = [];
  const info = console.info, error = console.error;
  console.info = (...args) => { logs.push(args); }; console.error = (...args) => { logs.push(args); };
  try {
    setEmailBinding({ send: async m => { captured.push(m); return { messageId: message.text }; } });
    await dispatchMail3(session, 'code', message, options);
    assert.equal(captured.length, 1);
    setEmailBinding({ send: async () => { throw new Error(message.text); } });
    await assert.rejects(dispatchMail3(session, 'code', message, options));
    assert.ok(!JSON.stringify(logs).includes('123456') && !JSON.stringify(logs).includes('TOKEN') && !JSON.stringify(logs).includes('https://'));
  } finally { console.info = info; console.error = error; }
});

test('non-ok, throw and timeout reject; late acceptance never retries; switch rechecked after readiness', async () => {
  process.env.ESIGN_V3_MAIL_ENABLED = 'true';
  for (const outcome of ['reject', 'throw', 'timeout'] as const) {
    let calls = 0;
    await assert.rejects(dispatchMail3(session, 'code', message, { ...options, timeoutMs: 5, mail: async () => {
      calls++;
      if (outcome === 'throw') throw new Error('sensitive provider error');
      if (outcome === 'timeout') await new Promise(resolve => setTimeout(resolve, 20));
      return outcome === 'reject' ? { ok: false, skipped: true, reason: 'test' } : { ok: true, messageId: 'test', provider: 'cloudflare' };
    } }));
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(calls, 1);
  }
  let sends = 0;
  process.env.ESIGN_V3_MAIL_ENABLED = 'true';
  await assert.rejects(dispatchMail3(session, 'code', message, {
    ...options,
    get mail() {
      process.env.ESIGN_V3_MAIL_ENABLED = 'false';
      return async () => { sends++; return { ok: true as const, messageId: 'test', provider: 'cloudflare' as const }; };
    },
  }));
  assert.equal(sends, 0);
});

test('v3 zero-padding, binding and normalization; legacy derivation stays 32 hex digits', async () => {
  const binding = { caseId: 'c', versionId: 'v', signerId: 's', email: 'capture@example.invalid', issuedAt: '2026-11-24T00:00:00Z' };
  let leading = '';
  for (let n = 0; n < 100 && !leading; n++) {
    const code = await emailCodeV3({ ...binding, issuedAt: String(n) }, secret);
    assert.match(code, /^\d{6}$/);
    if (code.startsWith('0')) leading = code;
  }
  assert.ok(leading, 'deterministic fixture has a leading-zero case');
  assert.equal(await matchesEmailCodeV3(leading, ' \n' + [...leading].map(n => String.fromCharCode(0xff10 + Number(n))).join(' ') + '\t'), true);
  assert.equal(await matchesEmailCodeV3(leading, leading.slice(1)), false);
  const code = await emailCodeV3(binding, secret);
  assert.equal(await emailCodeV3({ ...binding, email: " CAPTURE@EXAMPLE.INVALID " }, secret), code);
  assert.notEqual(await emailCodeV3({ ...binding, signerId: 'other' }, secret), code);
  assert.notEqual(await emailCodeV3({ ...binding, versionId: 'other' }, secret), code);
  const legacy = await emailCode(binding, secret);
  assert.match(legacy, /^[0-9a-f]{32}$/);
  assert.equal(await matchesEmailCode(legacy, legacy), true);
});

test('single approved source renders escaped HTML and refuses missing legal/CTA approval', () => {
  const rendered = renderMail3('signing', { company: '<script>', property: '& property', deadline: 'DATE', url: 'https://example.invalid/?a=1&b=2' }, options);
  assert.ok(!rendered.html.includes('<script>') && rendered.html.includes('&lt;script&gt;'));
  assert.ok(rendered.text.includes('TEST legal') && rendered.text.includes('TEST open'));
  assert.throws(() => renderMail3('code', { code: '123456', minutes: '10' }));
});

test('signing mail is OFF by default, ON in staging and production, and has no v3 legacy copy fallback', () => {
  const config = JSON.parse(readFileSync('wrangler.jsonc', 'utf8').replace(/^\s*\/\/.*$/gm, ''));
  assert.equal(config.vars.ESIGN_V3_MAIL_ENABLED, 'false'); assert.notEqual(config.vars.ESIGN_ENABLED, 'true');
  // Production signs online from the first partner on. The company setting still decides, and a deploy without the code key is refused.
  for (const name of ['ESIGN_ENABLED', 'ESIGN_V3_MAIL_ENABLED', 'PAPER_CONTRACT_V3_ENABLED', 'MOVE_OUT_NOTICE_ENABLED']) assert.equal(config.env.production.vars[name], 'true', name);
  assert.ok(config.env.production.secrets.required.includes('ESIGN_EMAIL_SECRET'));
  assert.equal(config.env.staging.vars.ESIGN_V3_MAIL_ENABLED, 'true');
  assert.equal(config.env.staging.vars.ESIGN_ENABLED, 'true');
  const workerTest = JSON.parse(readFileSync('src/server/esign/wrangler.test.jsonc', 'utf8'));
  assert.equal(workerTest.vars.ESIGN_V3_MAIL_ENABLED, 'false');
  for (const path of ['src/server/esign/v3.ts', 'src/i18n/lanes/brand-v3-esign-mail.ts', 'src/server/esign/mail-v3.ts']) {
    assert.doesNotMatch(readFileSync(path, 'utf8'), /您|您可向公司表示反對|請於 10 分鐘內在簽約頁面輸入/);
  }
});

// TEN-60-AC12: an explicit binding rejection is definite; a thrown call is ambiguous.
test('Cloudflare explicit error/reject rolls back while throws remain unknown', async () => {
  process.env.ESIGN_V3_MAIL_ENABLED = 'true';
  for (const result of [{ error: 'rejected' }, { rejected: true }, { ok: false }, { messageId: '' }]) {
    setEmailBinding({ send: async () => result });
    await assert.rejects(dispatchMail3(session, 'code', message, options),
      (error: unknown) => (error as { outcome: string }).outcome === 'rejected');
  }
});

test('backup providers preserve rejection reasons and distinguish returned failure from thrown transport', async () => {
  const saved = [process.env.MAIL_PROVIDER, process.env.BREVO_API_KEY, process.env.RESEND_API_KEY];
  try {
    process.env.BREVO_API_KEY = 'synthetic-test-only'; process.env.RESEND_API_KEY = 'synthetic-test-only';
    for (const provider of ['brevo', 'resend']) {
      process.env.MAIL_PROVIDER = provider;
      for (const status of [400, 200]) {
        const result = await sendMail(message, 'signing_code', async () => new Response('{}', { status }));
        assert.deepEqual(result, { ok: false, skipped: true, reason: provider + ' rejected', outcome: 'rejected' });
      }
      const thrown = await sendMail(message, 'signing_code', async () => { throw new Error('Synthetic disconnect'); });
      assert.deepEqual(thrown, { ok: false, skipped: true, reason: 'send failed', outcome: 'unknown' });
    }
  } finally {
    for (const [key, value] of [['MAIL_PROVIDER', saved[0]], ['BREVO_API_KEY', saved[1]], ['RESEND_API_KEY', saved[2]]]) {
      if (value === undefined) delete process.env[key!]; else process.env[key!] = value;
    }
  }
});
