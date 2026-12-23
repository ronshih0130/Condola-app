import { esignMailLocales, type EsignMailCatalog } from '../../i18n/lanes/brand-v3-esign-mail';
import { holdMail, MAIL_RECIPIENT_REFUSED, mailLimited, mailReady, mailRecipientListed, reserveMailRecipients, sendMail, spendHeldSlot, type MailHold, type MailKind, type MailMessage, type MailRefusal, type MailResult } from '../mail';
import type { Session } from '../types';
import { EsignUnavailable } from './access';
import { emailCodeKeyReady } from './email-v3';

export type MailKind3 = keyof EsignMailCatalog;
export type MailOptions3 = {
  catalog?: EsignMailCatalog;
  locale?: string;
  pending?: boolean;
  mail?: typeof sendMail;
  secret?: string;
  timeoutMs?: number;
  /** Slots of a limited environment's day, taken before anything was created. */
  held?: MailHold;
};
export function mailCopy3(kind: MailKind3, options: MailOptions3 = {}) {
  // Round 24 approves zh-TW for every signer, regardless of profile/session locale.
  const entry = (options.catalog ?? esignMailLocales['zh-TW'])?.[kind];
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
  const notice = kind === 'signing' ? (options.catalog ?? esignMailLocales['zh-TW'])!.signing! : null;
  const body = interpolate(options.pending && notice ? notice.pendingBody ?? notice.body : copy.body);
  const text = notice ? `${body}\n\n${interpolate(notice.legalNotice)}\n\n${interpolate(notice.cta)}\n${values.url}` : body;
  const escape = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
  let html = '<p>' + escape(body).replace(/\n/g, '<br>') + '</p>';
  if (notice) {
    const url = new URL(values.url);
    if (url.protocol !== 'https:') throw new EsignUnavailable('Email unavailable');
    html += '<p>' + escape(interpolate(notice.legalNotice)).replace(/\n/g, '<br>') + '</p>'
      + '<a href="' + escape(url.toString()) + '">' + escape(interpolate(notice.cta)) + '</a>';
  }
  return { subject, text, html };
}
export class MailDispatchError3 extends EsignUnavailable {
  /** `limit`, test environments only: today's Emails are used up, or this send needs more than a whole day allows. */
  constructor(readonly outcome: 'paused' | 'rejected' | 'unknown', readonly recipient = false, readonly limit: false | 'day' | 'people' = false) { super('Email unavailable'); }
}
const refusal3 = (reason: MailRefusal) =>
  new MailDispatchError3('rejected', reason === 'recipient', reason === 'limit' ? 'day' : reason === 'over' ? 'people' : false);
/** Outside production only listed addresses receive mail. Asked before invitations are created. Spends nothing. */
export async function requireListedSigners3(session: Session, addresses: string[], options: MailOptions3 = {}) {
  if (options.mail || !(await mailAvailable3(session, 'signing', options))) return;
  if (addresses.some(to => !mailRecipientListed(to, 'signing_notice'))) throw new MailDispatchError3('rejected', true);
}
/** Outside production: one slot for every notice of this send or none, before an invitation or signing is created.
 * Adds only what `options.held` lacks. The caller ends with releaseMail. */
export async function holdNotices3(session: Session, addresses: string[], options: MailOptions3 = {}): Promise<MailHold | undefined> {
  if (!mailLimited() || !addresses.length || options.mail || !(await mailAvailable3(session, 'signing', options))) return options.held;
  const held = await holdMail(addresses, 'signing_notice', options.held);
  if (typeof held === 'string') throw refusal3(held);
  return held;
}
/** Every address and every slot of today's limit, before the first notice. Paused mail keeps its own answer from dispatchMail3. */
export async function reserveNotices3(session: Session, messages: MailMessage[], options: MailOptions3 = {}) {
  if (!messages.length || options.mail || !(await mailAvailable3(session, 'signing', options))) return;
  const result = await reserveMailRecipients(messages, 'signing_notice', options.held);
  if (result !== 'ok') throw refusal3(result);
}

/** A timeout is ambiguous and cannot cancel binding.send. Never retry or fall back to another provider. */
export async function dispatchMail3(session: Session, kind: MailKind3, message: MailMessage, options: MailOptions3 = {}) {
  if (!(await mailAvailable3(session, kind, options)) || !mailEnabled3(session)) throw new MailDispatchError3('paused');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      Promise.resolve().then(async () => {
        if (!mailEnabled3(session)) throw new MailDispatchError3('paused');
        const kinds: Record<MailKind3, MailKind> = {
          // Also the notice that invites a signer who has not joined yet to join and sign.
          signing: 'signing_notice',
          code: 'signing_code',
        };
        let held = options.held;
        if (kind === 'code' && !options.mail && mailLimited()) {
          // Asked here, not by the send right below, so that the signer hears of a used-up day.
          const slot = await holdMail([message.to], kinds.code);
          if (typeof slot === 'string') throw refusal3(slot);
          held = slot;
        }
        spendHeldSlot(message, held);
        return (options.mail ?? sendMail)(message, kinds[kind]);
      }),
      new Promise<MailResult>((resolve) => { timer = setTimeout(() => resolve({ ok: false, skipped: true, reason: 'timeout', outcome: 'unknown' }), options.timeoutMs ?? 5000); }),
    ]);
    if (!result.ok) {
      // Explicit non-ok results are definite. Older transports report caught throws with these reasons.
      throw new MailDispatchError3(result.outcome ?? (['send failed', 'timeout'].includes(result.reason) ? 'unknown' : 'rejected'), result.reason === MAIL_RECIPIENT_REFUSED && !mailRecipientListed(message.to, kind === 'code' ? 'signing_code' : 'signing_notice'));
    }
  } catch (error) {
    if (error instanceof MailDispatchError3) throw error;
    throw new MailDispatchError3('unknown');
  }
  finally { if (timer) clearTimeout(timer); }
}

/** AC12: the caller's transaction commits an ambiguous challenge; definitive failures escape and roll back. */
export async function codeMailOutcome3(send: () => Promise<void>): Promise<'sent' | 'unknown'> {
  try { await send(); return 'sent'; }
  catch (error) {
    if (error instanceof MailDispatchError3 && error.outcome === 'unknown') return 'unknown';
    throw error;
  }
}

/** The input is already the org-local date from the signing deadline query. */
export function signingMailDeadline3(day: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new EsignUnavailable('Email unavailable');
  const date = new Date(day + 'T00:00:00Z');
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day) throw new EsignUnavailable('Email unavailable');
  return `${date.getUTCMonth() + 1}/${date.getUTCDate()}（${'日一二三四五六'[date.getUTCDay()]}）`;
}
