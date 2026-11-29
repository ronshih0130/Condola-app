import type { IntentChoice, IntentInput, IntentResult } from '../../../server/b089-tenant-intent';
import type { CalendarMode } from '../../../server/types';

export type TenantIntentView = {
  status: 'ready'; revision?: number; fingerprint?: string; today: string; endDate: string;
  calendar: CalendarMode; active: boolean; eligible: boolean; editable: boolean; staffActed: boolean; isAnswerer: boolean;
  questionHidden?: boolean;
  choice: IntentChoice | null; answererName: string | null; recordedOn: string | null;
  notice: { planned_on: string | null; source: string | null } | null;
};
export type IntentFrame = 'ask' | 'notice' | 'renew' | 'undecided' | 'cotenant' | 'locked' | 'nolease' | 'none';
export type IntentCommand = { action: 'answer' | 'file' | 'change' | 'withdraw'; form: IntentInput };
export function intentFrame(view: TenantIntentView, home = false): IntentFrame {
  if (view.questionHidden) return 'none';
  if (home) return view.active && view.eligible && !view.choice && !view.staffActed ? 'ask' : 'none';
  if (!view.active) return 'nolease';
  if (view.eligible && !view.choice && !view.staffActed) return 'ask';
  if (!view.choice) return 'none';
  if (view.staffActed && view.isAnswerer) return 'locked';
  if (!view.editable) return 'cotenant';
  return view.choice === 'decline' ? 'notice' : view.choice;
}
export function validMoveOutDate(value: string, view: Pick<TenantIntentView, 'today' | 'endDate'>) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value && value >= view.today && value <= view.endDate;
}
/** A definitive refusal invalidates the id; only an ambiguous outcome keeps the exact command. */
export function retainRequest(reply: IntentResult | null) {
  return reply === null || reply.status === 'unknown' || reply.status === 'unknown_outcome';
}
export function makeIntentCommand(view: TenantIntentView, leaseId: string, requestId: string, action: IntentCommand['action'], choice?: IntentChoice, plannedOn?: string): IntentCommand {
  if (typeof view.revision !== 'number' || typeof view.fingerprint !== 'string') throw new Error('Missing intent write tokens');
  return { action, form: { leaseId, requestId, expectedRevision: view.revision, fingerprint: view.fingerprint, choice, plannedOn } };
}
/** Shared server-side allowlist for the RSC props and GET JSON; also validates reloads.
 * Never interpret a partial or unexpected payload as a question or permit a write. */
export function asIntentView(result: IntentResult): TenantIntentView | null {
  if (result.status !== 'ready' || typeof result.today !== 'string' || (result.endDate !== null && typeof result.endDate !== 'string') ||
      !['gregorian','roc'].includes(String(result.calendar)) ||
      ['active','staffActed','isAnswerer'].some(k => typeof result[k] !== 'boolean') ||
      ['eligible','editable'].some(k => result[k] !== null && typeof result[k] !== 'boolean') ||
      !(result.choice === null || ['renew','decline','undecided'].includes(String(result.choice)))) return null;
  const view: TenantIntentView = {
    status:'ready', today: result.today,
    endDate: typeof result.endDate === 'string' ? result.endDate : '', calendar: result.calendar as CalendarMode,
    active: result.active === true, eligible: result.questionHidden !== true && result.eligible === true, editable: result.questionHidden !== true && result.editable === true,
    questionHidden: result.questionHidden === true,
    staffActed: result.staffActed === true, isAnswerer: result.isAnswerer === true,
    choice: result.choice as IntentChoice | null,
    answererName: typeof result.answererName === 'string' ? result.answererName : null,
    recordedOn: typeof result.recordedOn === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(result.recordedOn) ? result.recordedOn : null,
    notice: result.questionHidden !== true && result.notice && typeof result.notice === 'object' ? {
      planned_on: typeof (result.notice as TenantIntentView['notice'])?.planned_on === 'string' ? (result.notice as NonNullable<TenantIntentView['notice']>).planned_on : null,
      source: typeof (result.notice as TenantIntentView['notice'])?.source === 'string' ? (result.notice as NonNullable<TenantIntentView['notice']>).source : null,
    } : null,
  };
  const frame = intentFrame(view);
  if (frame === 'ask' || (view.editable && !view.staffActed && ['notice','renew','undecided'].includes(frame))) {
    if (!Number.isInteger(result.revision) || typeof result.fingerprint !== 'string') return null;
    view.revision = result.revision;
    view.fingerprint = result.fingerprint;
  }
  return view;
}
