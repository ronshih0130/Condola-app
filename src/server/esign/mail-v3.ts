import { esignMailCatalog, type EsignMailCatalog } from '../../i18n/lanes/brand-v3-esign-mail';
import { mailReady, sendMail, type MailMessage, type MailResult } from '../mail';
import type { Session } from '../types';
import { EsignUnavailable } from './access';
import { emailCodeKeyReady } from './email-v3';

export type MailKind3 = keyof EsignMailCatalog;
export type MailOptions3 = {
  catalog?: EsignMailCatalog;
  mail?: (message: MailMessage) => Promise<MailResult>;
  secret?: string;
  timeoutMs?: number;
};
export function mailCopy3(kind: MailKind3, options: MailOptions3 = {}) {
  const entry = (options.catalog ?? esignMailCatalog)[kind];
  if (!entry?.approved || !entry.approval || !entry.version || !entry.subject || !entry.body) return null;
  if (kind === 'signing' && (!('legalNotice' in entry) || !entry.legalNotice || !('cta' in entry) || !entry.cta)) return null;
  return entry;
}
export function mailEnabled3(session: Session) {
  return process.env.ESIGN_V3_MAIL_ENABLED === 'true' && session.environment === 'live' && session.orgId === session.liveOrgId;
}
/** Normal e-sign/session/brand admission belongs to the caller; this check never sends or probes a provider. */
export async function mailAvailable3(session: Session, kind: MailKind3, options: MailOptions3 = {}) {
  if (!mailEnabled3(session) || !mailCopy3(kind, options) || (kind === 'code' && !emailCodeKeyReady(options.secret))) return false;
  try { return !!options.mail || (await mailReady()).ok; } catch { return false; }
}
export function renderMail3(kind: MailKind3, values: Record<string, string>, options: MailOptions3 = {}) {
  const copy = mailCopy3(kind, options);
  if (!copy) throw new EsignUnavailable('Email unavailable');
  const interpolate = (s: string) => s.replace(/\{(\w+)\}/g, (_match, key: string) => {
    if (!(key in values)) throw new EsignUnavailable('Email unavailable');
    return values[key];
  });
  const subject = interpolate(copy.subject).replace(/[\r\n]/g, ' ');
  const body = interpolate(copy.body);
  const notice = kind === 'signing' ? (options.catalog ?? esignMailCatalog).signing! : null;
  const text = notice ? `${body}\n\n${interpolate(notice.legalNotice)}\n\n${interpolate(notice.cta)}\n${values.url}` : body;
  const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
  return { subject, text, html: '<p>' + escape(text).replace(/\n/g, '<br>') + '</p>' };
}
/** A timeout is ambiguous and cannot cancel binding.send. Never retry or fall back to another provider. */
export async function dispatchMail3(session: Session, kind: MailKind3, message: MailMessage, options: MailOptions3 = {}) {
  if (!(await mailAvailable3(session, kind, options)) || !mailEnabled3(session)) throw new EsignUnavailable('Email unavailable');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      Promise.resolve().then(() => {
        if (!mailEnabled3(session)) throw new EsignUnavailable('Email unavailable');
        return (options.mail ?? sendMail)(message);
      }),
      new Promise<MailResult>((resolve) => { timer = setTimeout(() => resolve({ ok: false, skipped: true, reason: 'timeout' }), options.timeoutMs ?? 5000); }),
    ]);
    if (!result.ok) throw new EsignUnavailable('Email unavailable');
  } catch { throw new EsignUnavailable('Email unavailable'); }
  finally { if (timer) clearTimeout(timer); }
}
