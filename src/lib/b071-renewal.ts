import { renewalMinor, renewalDiff, validRenewalDate, type RenewalTerms } from './renewal-comparison';
import { addCalendarMonths } from '../server/money';

/** MGT-130 AC5: exactly the existing wizard's five fields, lossless prefill. */
export type RenewalInputs = { startDate: string; months: string; rent: string; dueDay: string; depositMonths: string };
export type RenewalChoice = 'renew' | 'decline' | 'undecided';
export function renewalTerms(inputs: RenewalInputs, currency: string, minorUnit: number): RenewalTerms | null {
  if (!inputs || Object.keys(inputs).length !== 5 || !['startDate','months','rent','dueDay','depositMonths'].every(k => typeof inputs[k as keyof RenewalInputs] === 'string')) return null;
  if (!validRenewalDate(inputs.startDate) || !/^[1-9][0-9]{0,3}$/.test(inputs.months) || !/^([1-9]|[12][0-9]|3[01])$/.test(inputs.dueDay)
    || !/^[0-9]+(?:\.0|\.5)?$/.test(inputs.depositMonths)) return null;
  const minor = renewalMinor(inputs.rent, minorUnit);
  if (minor === null || (currency === 'TWD' && BigInt(minor) % BigInt(100) !== BigInt(0))) return null;
  const half = Number(inputs.depositMonths) * 2;
  if (!Number.isSafeInteger(half) || BigInt(minor) > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  const deposit = currency === 'TWD'
    ? ((BigInt(minor) / BigInt(100) * BigInt(half) + BigInt(1)) / BigInt(2)) * BigInt(100)
    : (BigInt(minor) * BigInt(half) + BigInt(1)) / BigInt(2);
  if (deposit > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  const endDate = addCalendarMonths(inputs.startDate, Number(inputs.months));
  if (!validRenewalDate(endDate) || endDate < inputs.startDate) return null;
  return { startDate: inputs.startDate, endDate, rentMinor: minor, frequency: 'monthly', dueDay: Number(inputs.dueDay), depositMinor: deposit.toString(), currency, minorUnit };
}
/** MGT-130 AC1: Taipei calendar, inclusive day 0 and day 60. */
export function renewalEntry(lease: { status: string; startDate: string; endDate: string | null; terminated?: boolean; renewed?: boolean; linked?: boolean }, now: Date): boolean {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(now);
  if (!lease.endDate || lease.status !== 'active' || lease.terminated || lease.renewed || lease.linked || lease.startDate > today) return false;
  const days = (Date.parse(lease.endDate + 'T00:00:00Z') - Date.parse(today + 'T00:00:00Z')) / 86400000;
  return days >= 0 && days <= 60;
}
/** MGT-130 AC2: explicit undecided/decline also wins; exact rational monthly rent. */
export function effectiveOwnerIntent(explicit: RenewalChoice | null, rule: { enabled: boolean; value?: string; revision?: number; date?: string }, old: Pick<RenewalTerms,'rentMinor'|'frequency'|'currency'>, candidate: Pick<RenewalTerms,'rentMinor'|'currency'> | null): RenewalChoice {
  if (explicit !== null) return explicit;
  if (!rule.enabled) return 'undecided';
  const value = rule.revision === 0 ? 'delegate_notify' : rule.value;
  if (value === 'delegate_notify') return 'renew';
  const divisor = {monthly:1,quarterly:3,yearly:12}[old.frequency];
  if (value !== 'delegate_unless_lower' || !divisor || !candidate || old.currency !== candidate.currency || !/^\d+$/.test(old.rentMinor) || !/^\d+$/.test(candidate.rentMinor)) return 'undecided';
  return BigInt(candidate.rentMinor) * BigInt(divisor) >= BigInt(old.rentMinor) ? 'renew' : 'undecided';
}
export const renewalReady = (tenant: RenewalChoice | null, owners: RenewalChoice[]) => tenant === 'renew' && owners.every(c => c === 'renew');
export { renewalDiff };
/** Approved r2 §7 error mapping only; no new product copy. */
export const RENEWAL_ERRORS = {
  conflict: '狀態已變更，請重新整理。', error: '沒有存成功，請再試一次。',
  load: '目前無法載入，請再試一次。', dateRequired: '請填日期。', amountRequired: '請填金額。',
  denied: '你目前的角色無法查看此頁。如有需要，請公司管理員為你開啟權限。',
} as const;
/** S2: action replies carry these keys; the client renders them from the B-071 lane copy in its locale. */
export const RENEWAL_REPLY_KEYS = { conflict: 'b071.conflict', error: 'b071.saveFailed', denied: 'b071.denied' } as const;

/** r2 §7: existing wizard field-template copy, plus the two approved missing-field messages. */
export function renewalInputErrors(inputs: RenewalInputs, currency: string, minorUnit: number): Partial<Record<keyof RenewalInputs,string>> {
  inputs = inputs ?? {startDate:'',months:'',rent:'',dueDay:'',depositMonths:''};
  const errors: Partial<Record<keyof RenewalInputs,string>> = {};
  if (!inputs.startDate) errors.startDate=RENEWAL_ERRORS.dateRequired;
  else if (!validRenewalDate(inputs.startDate)) errors.startDate='請輸入有效的日期。';
  if (!/^[1-9][0-9]{0,3}$/.test(inputs.months)) errors.months='租期（月）未完成，請確認後再繼續。';
  const rent=renewalMinor(inputs.rent,minorUnit);
  if (!inputs.rent) errors.rent=RENEWAL_ERRORS.amountRequired;
  else if (rent===null || (currency==='TWD' && BigInt(rent)%BigInt(100)!==BigInt(0))) errors.rent='月租未完成，請確認後再繼續。';
  if (!/^([1-9]|[12][0-9]|3[01])$/.test(inputs.dueDay)) errors.dueDay='每月繳租日未完成，請確認後再繼續。';
  if (!inputs.depositMonths || !Number.isFinite(Number(inputs.depositMonths)) || Number(inputs.depositMonths)<0) errors.depositMonths='幾個月租金未完成，請確認後再繼續。';
  else if (!/^[0-9]+(?:\.0|\.5)?$/.test(inputs.depositMonths)) errors.depositMonths='押金以 0.5 個月為單位';
  if (Object.keys(errors).length===0 && !renewalTerms(inputs,currency,minorUnit)) errors.months='租期（月）未完成，請確認後再繼續。';
  return errors;
}
