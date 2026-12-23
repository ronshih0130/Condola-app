import { brandV2Enabled } from './brand-v2';
import { guardEffectiveSession } from './b017-custom-role-governance';
import { svc } from './db';
import { FlowError } from './errors';
import { isMoveOutNoticeGloballyEnabled } from './move-out-notice';
import { maskedName } from '../lib/masked-name';
import type { Session } from './types';

export type IntentChoice = 'renew' | 'decline' | 'undecided';
export type IntentInput = { leaseId: string; requestId: string; expectedRevision: number; fingerprint: string; choice?: IntentChoice; plannedOn?: string };
export type IntentResult = { status: string; revision?: number; message?: string; [key: string]: unknown };
type Deps = { enabled?: (org: string) => Promise<boolean>; transaction?: typeof svc };
export async function tenantIntentEnabledForOrg(orgId: string): Promise<boolean> {
  if (!isMoveOutNoticeGloballyEnabled()) return false;
  try { return await svc(null, async c => (await c.query<{ on: boolean }>(
    'SELECT app.b089_enabled($1,$2,$3) AS on',[orgId,true,brandV2Enabled()])).rows[0]?.on === true); }
  catch { return false; }
}
async function admitted(s: Session, staff: boolean, deps: Deps) {
  let on = false;
  try { on = await (deps.enabled ?? tenantIntentEnabledForOrg)(s.orgId); } catch { /* fail closed */ }
  if (!on) throw new FlowError('errors.notFound');
  if (s.kind !== (staff ? 'staff' : 'tenant')) throw new FlowError('errors.forbidden');
  return guardEffectiveSession(s,'leases.edit');
}
async function run(s: Session, deps: Deps, fn: (c: Parameters<Parameters<typeof svc>[1]>[0]) => Promise<IntentResult>) {
  return (deps.transaction ?? svc)(s.userId,async c => {
    await c.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)",[s.orgId,s.environment]);
    const r = await fn(c);
    if (r.status === 'disabled' || r.status === 'not_found') throw new FlowError('errors.notFound');
    return r;
  });
}
const pins = (s: Session) => [s.orgId,s.liveOrgId,s.environment,s.sessionId];
/** TEN-57 AC1/2/4: no proposal is fabricated; S2 composes the existing authorized terms reader. */
export async function readTenantIntent(session: Session, input: () => string, deps: Deps = {}) {
  const s = await admitted(session,false,deps);
  const lease = input();
  return run(s,deps,async c => {
    const result = (await c.query<{ r: IntentResult }>(
      'SELECT app.b089_read($1,$2,$3,$4,$5,$6,$7) r',[...pins(s),lease,isMoveOutNoticeGloballyEnabled(),brandV2Enabled()])).rows[0].r;
    if (result.status !== 'ready') return result;
    // TEN-57: only enrich the already authorized lease, scoped to the session org.
    // S1 revokes all direct access to its app tables, even for service_role.
    // Use only the gateway result and public lease/property/contact presentation fields.
    const presentation = (await c.query<{ calendar: string; active: boolean; recordedOn: string | null; isAnswerer: boolean }>(
      `SELECT l.date_calendar::text calendar,
        (l.status='active' AND l.start_date <= $3::date AND (l.end_date IS NULL OR l.end_date >= $3::date)
          AND l.terminated_on IS NULL AND (l.moved_out_on IS NULL OR l.moved_out_on > $3::date)) IS TRUE AS active,
        ($4::timestamptz AT TIME ZONE p.timezone)::date::text AS "recordedOn",
        EXISTS (SELECT 1 FROM public.contacts ct WHERE ct.org_id=l.org_id AND ct.id=$5::uuid AND ct.user_id=$6::uuid) AS "isAnswerer"
        FROM public.leases l JOIN public.properties p ON p.org_id=l.org_id AND p.id=l.property_id
        WHERE l.org_id=$1 AND l.id=$2`, [s.orgId, lease, result.today, result.recordedAt, result.answerer, s.userId])).rows[0];
    if (!presentation) return {status:'not_found'};
    const isAnswerer = result.isAnswerer === true || presentation.isAnswerer;
    // PLT-60-AC14f-3: another tenant on the lease gets the answer and its date, with a masked name and no contact id.
    const { answerer, answererName, ...shared } = result;
    if (!isAnswerer && answerer) return {...shared, ...presentation, isAnswerer, answererName: maskedName(String(answererName ?? ''))};
    return {...result, ...presentation, isAnswerer};
  });
}
async function write(session: Session, input: () => IntentInput, op: string, staff: boolean, deps: Deps) {
  const s = await admitted(session,staff,deps);
  const form = input();
  return run(s,deps,async c => (await c.query<{r: IntentResult}>(
    'SELECT app.b089_write($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) r',
    [...pins(s),form.leaseId,form.requestId,form.expectedRevision,form.fingerprint,op,form.choice ?? null,form.plannedOn ?? null,staff,isMoveOutNoticeGloballyEnabled(),brandV2Enabled()])).rows[0].r);
}
export const answerRenewal = (s: Session, input: () => IntentInput, deps: Deps = {}) => write(s,input,'answer',false,deps);
export const fileMoveOut = (s: Session, input: () => IntentInput, deps: Deps = {}) => write(s,() => ({...input(),choice:'decline'}),'answer',false,deps);
export const changeAnswer = (s: Session, input: () => IntentInput, deps: Deps = {}) => write(s,input,'change',false,deps);
export const withdrawNotice = (s: Session, input: () => IntentInput, deps: Deps = {}) => write(s,() => ({...input(),choice:undefined,plannedOn:undefined}),'withdraw',false,deps);
/** TEN-57 AC6: correction preserves the original answerer, source and pre-AC8 edit right. */
export const correctTenantIntent = (s: Session, input: () => IntentInput, deps: Deps = {}) => write(s,input,'staff_change',true,deps);
