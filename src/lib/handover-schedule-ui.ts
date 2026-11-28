import type { HandoverScheduleResult, HandoverScheduleInput } from '../server/r34-handover-schedule';
import type { CalendarMode } from '../server/types';
import type { Locale } from '../i18n';
import { listDate } from '../components/v3/m/wide-list-format';

export type ScheduleReply = Partial<ScheduleView> & {
  status: HandoverScheduleResult['status'] | 'error' | 'unknown' | 'denied';
  revision?: number; key?: string; message?: string;
};
export type ScheduleCurrent = { scheduled_on: string; scheduled_time: string | null; note?: string };
export type ScheduleView = Pick<HandoverScheduleInput, 'expectedRevision' | 'contextFingerprint' | 'intentRevision' | 'noticeRevision'> & {
  current: ScheduleCurrent | null; canWrite: boolean;
};
export type ScheduleState = { state: 'ready'; view: ScheduleView } | { state: 'error' | 'denied' | 'off' | 'loading' };
export function scheduleState(r: ScheduleReply): ScheduleState {
  if (r.status === 'disabled' || r.status === 'not_found') return { state: 'off' };
  if (r.status === 'denied') return { state: 'denied' };
  if (r.status !== 'ready' || !Number.isInteger(r.expectedRevision) || typeof r.contextFingerprint !== 'string'
    || !Number.isInteger(r.intentRevision) || !Number.isInteger(r.noticeRevision) || typeof r.canWrite !== 'boolean') return { state: 'error' };
  const c = r.current as ScheduleCurrent | null;
  if (c !== null && (!c || typeof c.scheduled_on !== 'string' || !(c.scheduled_time === null || typeof c.scheduled_time === 'string') || (r.canWrite && typeof c.note !== 'string'))) return { state: 'error' };
  return { state: 'ready', view: { current: c === null ? null : { scheduled_on: c.scheduled_on, scheduled_time: c.scheduled_time, ...(r.canWrite ? { note: c.note } : {}) }, canWrite: r.canWrite, expectedRevision: r.expectedRevision as number,
    contextFingerprint: r.contextFingerprint, intentRevision: r.intentRevision as number, noticeRevision: r.noticeRevision as number } };
}
/** SQL civil dates/times stay civil: no local timezone conversion or fabricated midnight. */
export function scheduleDate(current: ScheduleCurrent, _locale: Locale, _calendar: CalendarMode) {
  // M/D is identical for ROC and Gregorian; locale/calendar remain API-compatible.
  void _locale; void _calendar;
  const day = listDate(current.scheduled_on, current.scheduled_on);
  return day + (current.scheduled_time ? ` ${current.scheduled_time.slice(0, 5)}` : '');
}
export type ScheduleDraft = { date: string; time: string; note: string };
export const scheduleDraft = (current: ScheduleCurrent | null): ScheduleDraft => ({ date: current?.scheduled_on ?? '', time: current?.scheduled_time?.slice(0, 5) ?? '', note: current?.note ?? '' });

/** Only acknowledged domain replies release the idempotency key. Malformed replies remain unknown. */
export function definitiveScheduleReply(value: ScheduleReply): boolean {
  if (!value || !['saved', 'unchanged', 'stale', 'conflict', 'invalid', 'disabled', 'not_found', 'denied'].includes(value.status)) return false;
  return !['saved', 'unchanged'].includes(value.status) || (Number.isInteger(value.revision) && Number(value.revision) > 0);
}
/** Next notFound is a definitive HTTP refusal, distinct from a lost transport reply. */
export function scheduleNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'digest' in error
    && error.digest === 'NEXT_HTTP_ERROR_FALLBACK;404';
}
