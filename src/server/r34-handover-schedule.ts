import { HANDOVER_SCHEDULE_COPY } from "../i18n/lanes/brand-v3-handover-schedule";
import { brandV2Enabled } from './brand-v2';
import { guardEffectiveSession } from './b017-custom-role-governance';
import { svc, tx } from './db';
import { FlowError } from './errors';
import type { Session } from './types';

export type HandoverScheduleInput = {
  leaseId: string; requestId: string; expectedRevision: number; contextFingerprint: string;
  intentRevision: number; noticeRevision: number; date: string; time?: string; note?: string;
};
export type HandoverScheduleResult = {
  status: 'ready' | 'saved' | 'unchanged' | 'stale' | 'conflict' | 'invalid' | 'disabled' | 'not_found';
  reason?: 'schedule' | 'tenant' | 'context';
  key?: string; editorName?: string | null; expectedRevision?: number; contextFingerprint?: string;
  intentRevision?: number; noticeRevision?: number; canWrite?: boolean; revision?: number;
  [key: string]: unknown;
};
type Deps = {
  admission?: (s: Session, write: boolean) => Promise<boolean>;
  readTransaction?: typeof tx;
  writeTransaction?: typeof svc;
};
const pins = (s: Session) => [s.orgId, s.liveOrgId, s.environment, s.sessionId];
async function admission(s: Session, write: boolean): Promise<boolean> {
  // Do not catch scope/identity errors as OFF. Only rollout lookup failures are 404.
  return tx(s.userId, async c => {
    return (await c.query<{ enabled: boolean }>(
      'SELECT app.r34_admission($1,$2,$3,$4,$5,$6) enabled', [...pins(s), brandV2Enabled(), write],
    )).rows[0]?.enabled === true;
  }, { orgId: s.orgId, environment: s.environment }, { isolation: 'repeatable read', readOnly: true });
}
async function admitted(s: Session, write: boolean, deps: Deps) {
  if (!s.orgId || !s.liveOrgId || !s.sessionId || !s.userId || !['live', 'sandbox'].includes(s.environment)
    || (s.environment === 'live' && s.orgId !== s.liveOrgId)) throw new FlowError('errors.forbidden');
  let enabled: boolean;
  try { enabled = await (deps.admission ?? admission)(s, write); }
  catch (error) {
    if ((error as { code?: string }).code === '42501' || (error as { cause?: { code?: string } }).cause?.code === '42501') throw new FlowError('errors.forbidden');
    if (error instanceof FlowError && error.key !== 'errors.generic') throw error;
    throw new FlowError('errors.notFound');
  }
  if (!enabled) throw new FlowError('errors.notFound');
  if (s.kind !== 'staff' || !s.role || !(write ? ['admin', 'manager'] : ['admin', 'manager', 'accountant']).includes(s.role))
    throw new FlowError('errors.forbidden');
  return write ? guardEffectiveSession(s, 'leases.edit') : s;
}
function authorityError(error: unknown): never {
  if ((error as { code?: string }).code === '42501' || (error as { cause?: { code?: string } }).cause?.code === '42501') throw new FlowError('errors.forbidden');
  throw error;
}
function result(r: HandoverScheduleResult): HandoverScheduleResult {
  if (r.status === 'disabled' || r.status === 'not_found') throw new FlowError('errors.notFound');
  return r;
}
/** MGT-131-AC9: authenticated private projection; lazy input follows admission. */
export async function readHandoverSchedule(session: Session, input: () => { leaseId: string; historyCursor?: number }, deps: Deps = {}) {
  const s = await admitted(session, false, deps);
  const form = input();
  if (!uuid(form.leaseId) || (form.historyCursor !== undefined && (!Number.isInteger(form.historyCursor) || form.historyCursor < 1)))
    return { status: 'invalid', key: 'invalid_input' } as HandoverScheduleResult;
  return (deps.readTransaction ?? tx)(s.userId, async c => result((await c.query<{ r: HandoverScheduleResult }>(
    'SELECT app.r34_read_handover_schedule($1,$2,$3,$4,$5,$6,$7) r',
    [...pins(s), form.leaseId, form.historyCursor ?? null, brandV2Enabled()],
  )).rows[0].r), { orgId: s.orgId, environment: s.environment }, { isolation: 'repeatable read', readOnly: true }).catch(authorityError);
}
const uuid = (v: unknown) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
/** MGT-131-AC9 / TEN-57-AC8: one service transaction; no event or provider. */
export async function saveHandoverSchedule(session: Session, input: () => HandoverScheduleInput, deps: Deps = {}) {
  const s = await admitted(session, true, deps);
  const form = input();
  if (!uuid(form.leaseId) || !uuid(form.requestId) || ![form.expectedRevision, form.intentRevision, form.noticeRevision].every(n => Number.isInteger(n) && n >= 0)
    || typeof form.contextFingerprint !== 'string' || typeof form.date !== 'string'
    || (form.time !== undefined && typeof form.time !== 'string') || (form.note !== undefined && typeof form.note !== 'string'))
    return { status: 'invalid', key: 'invalid_input' } as HandoverScheduleResult;
  // Unicode White_Space plus BOM, identical to the explicit SQL btrim set.
  const note = (form.note ?? '').replace(/^[\p{White_Space}\uFEFF]+|[\p{White_Space}\uFEFF]+$/gu, '');
  if ([...note].length > 2000) return { status: 'invalid', key: 'noteTooLong' } as HandoverScheduleResult;
  return (deps.writeTransaction ?? svc)(s.userId, async c => {
    await c.query("SET LOCAL lock_timeout='3s'");
    await c.query("SET LOCAL statement_timeout='8s'");
    await c.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)", [s.orgId, s.environment]);
    return result((await c.query<{ r: HandoverScheduleResult }>(
      'SELECT app.r34_save_handover_schedule($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) r',
      [...pins(s), form.leaseId, form.requestId, form.expectedRevision, form.contextFingerprint, form.intentRevision, form.noticeRevision,
        form.date, form.time ?? null, note, brandV2Enabled()],
    )).rows[0].r);
  }).catch(authorityError);
}
/** Approved §9 UPDATE copy; S2 retains the draft and offers 查看最新內容. */
export { HANDOVER_SCHEDULE_COPY } from "../i18n/lanes/brand-v3-handover-schedule";

/** Approved Round 34 / r16 mapping for schedule, tenant and context conflicts. */
export function handoverScheduleStaleMessage(r: Pick<HandoverScheduleResult, 'reason' | 'editorName'>): string {
  return r.reason === 'schedule' && r.editorName?.trim()
    ? HANDOVER_SCHEDULE_COPY.stale.replace('{名字}', () => r.editorName!)
    : HANDOVER_SCHEDULE_COPY.staleGeneric;
}

/** S2 entry admission only: no request input or business projection is accessed here. */
export async function requireHandoverScheduleAdmission(session: Session, write: boolean) {
  return admitted(session, write, {});
}
