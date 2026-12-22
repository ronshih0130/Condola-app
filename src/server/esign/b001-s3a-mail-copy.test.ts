// Round 24 TEN-60-AC10/AC11/AC12. No DB or network.
import assert from 'node:assert/strict';
import test from 'node:test';
import { renderMail3, mailCopy3, dispatchMail3, signingMailDeadline3 } from './mail-v3';
import type { Session } from '../types';

const values = { company: '安居物業', property: '信義路 2 樓', place: '信義路 2 樓 A 房', deadline: '12/24（四）', code: '012345', minutes: '10', url: 'https://example.invalid/accept/test' };
test('TEN-60-AC10 verbatim five lines, no code in subject, no link/button', () => {
  const mail = renderMail3('code', values);
  assert.equal(mail.subject, '租多啦｜簽署身分驗證碼');
  assert.equal(mail.text, '你的驗證碼：012345\n請於 10 分鐘內在簽署頁面輸入此驗證碼，以確認是你本人。\n驗證碼僅能使用一次；重新寄送後，先前的驗證碼即失效。\n如你並未進行簽署，請忽略此信，或聯絡安居物業。\n租多啦不會以電話或訊息向你索取驗證碼。');
  assert.doesNotMatch(mail.html, /<a\b|<button\b|https?:/);
});
test('TEN-60-AC11 joined/pending copy and four-line consent block, one CTA, no attachment', () => {
  for (const pending of [false, true]) {
    const mail = renderMail3('signing', values, { pending });
    // Spec-Change: TEN-60-AC11, signing walk 2026-12-22: the subject names the place, joined or not.
    assert.equal(mail.subject, '租多啦｜安居物業邀請你簽署租約（信義路 2 樓 A 房）');
    assert.equal(mail.text, (pending ? '安居物業邀請你加入租多啦並簽署信義路 2 樓的租約，簽署期限為 12/24（四）。\n加入後將直接進入簽署步驟。' : '安居物業邀請你簽署信義路 2 樓的租約，簽署期限為 12/24（四）。') + '\n\n電子形式同意須知\n安居物業邀請你以電子方式簽署本租約，簽署期限為 12/24（四）。\n是否同意以電子方式簽署，請於簽署頁面第 1 步選擇；收到此信不代表你已同意。\n如不同意以電子方式簽署，可改為紙本簽約。\n簽署期限過後，尚未簽署的人即無法簽署。\n\n前往簽署\n' + values.url);
    assert.equal((mail.html.match(/<a /g) ?? []).length, 1);
    assert.deepEqual(Object.keys(mail).sort(), ['html', 'subject', 'text']);
  }
});
test('Round 24 approved zh-TW copy is used for every recipient locale', () => {
  for (const locale of ['en', 'ja', 'zh-TW']) {
    assert.deepEqual(mailCopy3('code', { locale }), mailCopy3('code'));
    assert.deepEqual(renderMail3('signing', values, { locale }), renderMail3('signing', values));
  }
});
test('TEN-60-AC12 distinguishes definitive rejection from unknown outcome with no retry', async () => {
  const old = process.env.ESIGN_V3_MAIL_ENABLED;
  process.env.ESIGN_V3_MAIL_ENABLED = 'true';
  const session = { environment: 'live', orgId: 'org', liveOrgId: 'org', locale: 'zh-TW' } as Session;
  try {
    for (const reason of ['brevo rejected', 'resend rejected', 'send failed', 'no messageId', 'timeout']) {
      let calls = 0;
      await assert.rejects(dispatchMail3(session, 'code', { to: 'test@example.invalid', ...renderMail3('code', values) }, {
        secret: 'synthetic-key-longer-than-thirty-two-characters',
        mail: async () => { calls++; return { ok: false, skipped: true, reason }; },
      }), (error: unknown) => (error as { outcome: string }).outcome === (['send failed', 'timeout'].includes(reason) ? 'unknown' : 'rejected'));
      assert.equal(calls, 1);
    }
  } finally { if (old === undefined) delete process.env.ESIGN_V3_MAIL_ENABLED; else process.env.ESIGN_V3_MAIL_ENABLED = old; }
});

test('AC11 org-local deadline follows the approved frame', () => {
  assert.equal(signingMailDeadline3('2026-12-24'), '12/24（四）');
  assert.equal(signingMailDeadline3('2026-12-27'), '12/27（日）');
  assert.throws(() => signingMailDeadline3('2026-02-30'));
});
