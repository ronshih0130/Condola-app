/** PLT-57-AC1/2/4/5/6. Pure renderers: callers supply server-resolved brand/data. */
import { accountCopy, emailShared, eventCopy, eventCopyEn, invitationCopy, paymentCopyNoMonth } from '../i18n/lanes/brand-v3-email';
import { isRepairCategory, type RepairCategory } from '../lib/repair-category';
import type { REPAIR_CATS } from '../lib/repair-labels';
import { shortDay } from '../lib/short-day';
import { MAIL_FOOTER, passwordResetMail, renderTemplate, signupConfirmMail } from './mail-copy';

function safeVars(vars: Record<string, string>): boolean {
  return Object.values(vars).every(v => typeof v === 'string' && !/[\r\n\u0000-\u001f\u007f{}]/.test(v) && !/\[[^\]]*\]\(/.test(v));
}
export function mailDestination(value: string): string | null {
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && url.pathname !== '/'
      && !/[\s<>"\\()\[\]]/.test(value) ? url.href : null;
  } catch { return null; }
}
function render(subject: string, body: string, vars: Record<string, string>) {
  if (!safeVars(vars)) return null;
  for (const match of (subject + body).matchAll(/\{(\w+)\}/g)) if (!vars[match[1]]?.trim()) return null;
  return renderTemplate(subject, body + '\n\n' + MAIL_FOOTER, vars);
}
export function accountMail(kind: 'signup' | 'reset', url: string, brandV3: boolean) {
  if (!brandV3) return (kind === 'signup' ? signupConfirmMail : passwordResetMail)(url);
  return accountMailV3(kind, url);
}
export function accountMailV3(kind: keyof typeof accountCopy, url: string) {
  const destination = mailDestination(url);
  if (!destination) return null;
  const copy = accountCopy[kind];
  return render(copy.subject, `${copy.body}\n\n[${copy.cta}]({url})`, { url: destination });
}
export type InvitationMailRow = {
  kind: 'tenant' | 'owner' | 'staff'; company: string; property?: string; inviter?: string; role?: string;
  expires_at: string | Date; org_timezone?: string | null; signing_version_id?: string | null;
};
/** PLT-57-AC5: real persisted expiry, rendered in the company's timezone. */
export function formatResendValidity(remainingMs: number, expiresAt: string | Date, timeZone = 'Asia/Taipei'): string | null {
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) return null;
  if (remainingMs >= 7 * 86_400_000) return '此邀請連結 7 天內有效。';
  const expiry = new Date(expiresAt);
  if (!Number.isFinite(expiry.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(expiry);
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(p => p.type === type)!.value;
  return `此邀請連結有效到 ${part('month')}/${part('day')} ${part('hour')}:${part('minute')}。`;
}
export function invitationMail(row: InvitationMailRow, url: string, brandV3: boolean, now: Date, mode: 'fresh' | 'resend' = 'fresh') {
  // Legacy invitation flows are link-only. Signing is owned by S3a, never duplicated here.
  if (!brandV3 || row.signing_version_id) return null;
  const destination = mailDestination(url), remaining = new Date(row.expires_at).getTime() - now.getTime();
  if (!destination || !Number.isFinite(remaining) || remaining <= 0) return null;
  const validity = mode === 'resend' ? formatResendValidity(remaining, row.expires_at, row.org_timezone ?? 'Asia/Taipei') : '此邀請連結 7 天內有效。';
  if (!validity) return null;
  const copy = invitationCopy[row.kind];
  return render(copy.subject, [copy.body, validity, emailShared.ignore,
    `[${emailShared.accept}]({url})`, ...(row.kind === 'staff' ? [] : [emailShared.behalf])].join('\n\n'),
  { company: row.company, property: row.property ?? '', inviter: row.inviter ?? '', role: row.role ?? '', url: destination });
}
/** TEN-56-AC11: map legacy ticket categories to the six approved labels. */
const legacyRepairLabels: Record<(typeof REPAIR_CATS)[number], RepairCategory> = {
  plumbing: '漏水',
  electrical: '電力',
  appliance: '其他',
  hvac: '冷氣',
  structural: '其他',
  pest: '其他',
  locks_keys: '門鎖',
  internet: '其他',
  cleaning: '其他',
  other: '其他',
};
export function outboundRepairLabel(category: string | undefined): RepairCategory | undefined {
  if (isRepairCategory(category)) return category;
  if (category && Object.hasOwn(legacyRepairLabels, category)) {
    return legacyRepairLabels[category as keyof typeof legacyRepairLabels];
  }
  return undefined;
}

/** Classify a failed render only when supplying a controlled category in memory
 * would make it succeed. The diagnostic render is never sent. */
export function repairTextWithheld(kind: string, vars: Record<string, string>,
  renderWithCategory: (vars: Record<string, string>) => unknown): boolean {
  return Object.hasOwn(eventCopy, kind)
    && eventCopy[kind as keyof typeof eventCopy].body.includes('{repair_label}')
    && !outboundRepairLabel(vars.repair_category)
    && Boolean(renderWithCategory({ ...vars, repair_category: '其他' }));
}
export function eventSentence(kind: string, locale: string, input: Record<string, string | undefined>) {
  const oneMonth = /^(?:[1-9]|1[0-2])$/.test(input.month ?? '');
  const copy: { subject: string; body: string } | null = locale === 'zh-TW' && !oneMonth && Object.hasOwn(paymentCopyNoMonth, kind)
    ? { subject: eventCopy[kind as keyof typeof paymentCopyNoMonth].subject, body: paymentCopyNoMonth[kind as keyof typeof paymentCopyNoMonth] }
    : locale === 'zh-TW' && Object.hasOwn(eventCopy, kind) ? eventCopy[kind as keyof typeof eventCopy]
    : locale === 'en' && Object.hasOwn(eventCopyEn, kind) ? eventCopyEn[kind as keyof typeof eventCopyEn] : null;
  if (!copy) return null;
  const vars: Record<string, string> = Object.fromEntries(Object.entries(input).map(([k,v]) => [k,v ?? '']));
  delete vars.amount;
  if (vars.amount_minor) {
    if (!/^\d{1,20}$/.test(vars.amount_minor)) return null;
    vars.amount = new Intl.NumberFormat('zh-TW').format((BigInt(vars.amount_minor) + BigInt(50)) / BigInt(100));
  }
  if (vars.phase) vars.phase = vars.phase === 'move_in' ? '入住' : vars.phase === 'move_out' ? '退租' : '';
  if (kind === 'repair_decision_recorded') {
    if (vars.decision === 'more_information') return eventSentence('repair_more_information_requested', locale, input);
    vars.decision = vars.decision === 'approved' ? '核准' : vars.decision === 'rejected' ? '拒絕' : '';
  }
  const category = outboundRepairLabel(input.repair_category);
  delete vars.repair_category;
  delete vars.item;
  delete vars.case;
  delete vars.repair_label;
  // The EN LINE templates call the same controlled label {item} (hub #509).
  if (category) vars[locale === 'en' ? 'item' : 'repair_label'] = category;
  if (copy.body.includes('{month}') && !oneMonth) return null;
  if (copy.body.includes('{date}') && !/^\d{4}-\d{2}-\d{2}$/.test(vars.date ?? '')) return null;
  if (copy.body.includes('{expiry}') && !/^\d{4}-\d{2}-\d{2}$/.test(vars.expiry ?? '')) return null;
  if (copy.body.includes('{time}') && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(vars.time ?? '')) return null;
  if (copy.body.includes('{date}') && copy.body.includes('{time}')) vars.date = shortDay(vars.date, locale);
  if (copy.body.includes('{source}') && !/^(?:電話|LINE|當面|其他)$/.test(vars.source ?? '')) return null;
  const result = render(copy.subject, copy.body, vars);
  return result ? { title: result.subject, text: result.text.slice(0, -('\n\n' + MAIL_FOOTER).length) } : null;
}
export function eventMail(input: { kind: string; locale: string; vars: Record<string, string>; company: string;
  name: string; persona: 'staff' | 'tenant' | 'owner' | 'vendor'; url: string }) {
  // Hub #509 supplies LINE copy only; Email still requires its approved locale.
  if (input.locale !== 'zh-TW') return null;
  const sentence = eventSentence(input.kind, input.locale, { ...input.vars, company: input.company });
  const url = mailDestination(input.url);
  if (!sentence || !url || !input.name.trim()) return null;
  return render(`租多啦｜${sentence.title}`, `{name}你好：\n\n${sentence.text}\n\n[${emailShared.open}]({url})\n\n${input.persona === 'staff' ? emailShared.staff : emailShared.behalf}`,
    { name: input.name, company: input.company, url });
}
