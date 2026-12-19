import assert from 'node:assert/strict';
import test from 'node:test';
import { eventMail } from './b129-email-copy';
import { handoffContent, type HandoffContext } from './line/handoff-pushes';

const ctx: HandoffContext = {
  kind: 'repair_approval_requested', persona: 'owner', contactId: null,
  claimId: 'claim', notificationId: 'notification', channelId: null, linkId: null, liffId: null,
  email: 'owner@example.invalid', locale: 'zh-TW', company: '測試公司',
  vars: { property: '測試物件', amount_minor: '250000', repair_category: '漏水',
    item: 'Synthetic Alice 0900000000', case: 'Synthetic Alice 0900000000' },
  destination: '/o?ticket=synthetic',
};
const mail = (input: HandoffContext) => eventMail({ ...input, name: 'Recipient', url: 'https://example.invalid' + input.destination });

test('F15 repair title cannot enter LINE or Email bodies', () => {
  const line = handoffContent(ctx);
  const email = mail(ctx);
  assert.ok(line && email);
  assert.doesNotMatch(line.text + email.text + email.html, /Synthetic Alice|0900000000/, 'F15 repair title leaked into outbound body');
  assert.equal(line.text, '測試物件・漏水的估價 NT$2,500，待你核准。');
  assert.ok(email.text.includes(line.text));
});

test('F15 missing or unrecognized category withholds the repair sentence', () => {
  for (const category of ['', 'Synthetic Alice 0900000000', '__proto__']) {
    const input = { ...ctx, vars: { ...ctx.vars, repair_category: category } };
    assert.equal(handoffContent(input), null);
    assert.equal(mail(input), null);
  }
});

test('F15 reopened vendor repair uses the same controlled category in both templates', () => {
  const input = { ...ctx, kind: 'vendor_case_reopened', persona: 'vendor' as const,
    destination: '/v/synthetic', vars: { ...ctx.vars, date: '2026-12-19', repair_category: 'hvac' } };
  assert.equal(handoffContent(input)?.text, '測試公司已於 2026-12-19 重開「空調」，請再約時間。');
  assert.ok(mail(input)?.text.includes('測試公司於 2026-12-19 重新開啟「空調」，請再約時間。'));
});

test('F15 non-repair approved sentence stays unchanged', () => {
  const input = { ...ctx, kind: 'payment_confirmed', vars: { month: '11', amount_minor: '123400' } };
  assert.equal(handoffContent(input)?.text, '測試公司已確認你 11 月的繳款 NT$1,234。');
  assert.ok(mail(input)?.text.includes('測試公司已確認你 11 月的繳款 NT$1,234。'));
});

test('F15 sentences requiring a third-party name are withheld', () => {
  const input = { ...ctx, kind: 'owner_agreement_disputed',
    vars: { ...ctx.vars, owner: 'Synthetic Alice 0900000000' } };
  assert.equal(handoffContent(input), null);
  assert.equal(mail(input), null);
});
