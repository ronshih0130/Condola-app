import { brandV2Enabled } from './brand-v2';
import { guardEffectiveSession } from './b017-custom-role-governance';
import { svc } from './db';
import { FlowError } from './errors';
import type { Session } from './types';
import { renewalTerms, renewalDiff, renewalInputErrors, type RenewalInputs, type RenewalChoice } from '../lib/b071-renewal';
import type { RenewalTerms } from '../lib/renewal-comparison';
import { renewalHandoffId, type RenewalHandoff } from './b071-renewal-context';

export type RenewalResult = {
  status: string; leaseId: string; targetId: string; tenantContactId: string; tenantUserId: string;
  fingerprint: string; intentFingerprint: string; intentRevision: number; noticeRevision: number;
  mutable: boolean; ready: boolean; currentTerms: RenewalTerms; terms: RenewalTerms | null;
  inputs: RenewalInputs; [key: string]: unknown;
};
export type RenewalReadInput = { leaseId: string; inputs?: RenewalInputs; historyCursor?: number };
export type PartyIntentInput = { leaseId: string; requestId: string; partyKey: string; expectedRevision: number; noticeRevision: number; fingerprint: string; choice: RenewalChoice; staffChannel: 'in_person'|'phone'|'message'|'other'; statedOn: string; plannedOn?: string };
export type TermsInput = { leaseId: string; requestId: string; fingerprint: string; inputs: RenewalInputs; depositReason?: string };
export type RenewalDeps = { admission?: (s: Session, write: boolean) => Promise<boolean>; transaction?: typeof svc };
const pins = (s: Session) => [s.orgId,s.liveOrgId,s.environment,s.sessionId];
async function admission(s: Session, write: boolean) {
  return svc(s.userId, async c => {
    await c.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)",[s.orgId,s.environment]);
    return (await c.query<{on:boolean}>('SELECT app.b071_admission($1,$2,$3,$4,$5,$6) AS on',[...pins(s),brandV2Enabled(),write])).rows[0]?.on === true;
  });
}
export async function requireRenewalAdmission(s: Session, write: boolean, deps: RenewalDeps = {}) {
  if (!s.orgId || !s.liveOrgId || !s.sessionId || !s.userId || !['live','sandbox'].includes(s.environment) || (s.environment === 'live' && s.orgId !== s.liveOrgId)) throw new FlowError('errors.forbidden');
  let on: boolean;
  try { on = await (deps.admission ?? admission)(s,write); }
  catch (e) {
    if (e instanceof FlowError && e.key !== 'errors.generic') throw e;
    if ((e as {code?:string}).code === '42501' || (e as {cause?:{code?:string}}).cause?.code === '42501') throw new FlowError('errors.forbidden');
    throw new FlowError('errors.notFound');
  }
  if (!on) throw new FlowError('errors.notFound');
  if (s.kind !== 'staff' || !s.role || !(write ? ['admin','manager'] : ['admin','manager','accountant']).includes(s.role)) throw new FlowError('errors.forbidden');
  return write ? guardEffectiveSession(s,'leases.edit') : s;
}
const uuid = (s: unknown) => typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
async function gateway(s: Session, name: string, args: unknown[], deps: RenewalDeps): Promise<RenewalResult> {
  return (deps.transaction ?? svc)(s.userId,async c => {
    await c.query("SET LOCAL lock_timeout='3s'");
    await c.query("SET LOCAL statement_timeout='8s'");
    await c.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)",[s.orgId,s.environment]);
    const values = [...pins(s),...args,brandV2Enabled()];
    const result = (await c.query<{r:RenewalResult}>(`SELECT app.${name}(${values.map((_,i)=>'$'+(i+1)).join(',')}) r`,values)).rows[0].r;
    if (['disabled','not_found'].includes(result.status)) throw new FlowError('errors.notFound');
    return result;
  });
}
/** MGT-130 AC1/2/9. All inputs are lazy and follow scope/consent/flags/authority. */
export async function readRenewal(session: Session, input: () => RenewalReadInput, deps: RenewalDeps = {}) {
  const s = await requireRenewalAdmission(session,false,deps);
  const form = input();
  if (!uuid(form.leaseId) || (form.historyCursor !== undefined && (!Number.isInteger(form.historyCursor) || form.historyCursor<1))) throw new FlowError('errors.required');
  return gateway(s,'b071_read_renewal',[form.leaseId,form.inputs ?? null,form.historyCursor ?? null],deps);
}
/** Several leases of one page: the same admission, scope and database function as readRenewal, in one statement.
 * A lease this person may not read is left out, as its single read would refuse it. */
export async function readRenewals(session: Session, leaseIds: string[], deps: RenewalDeps = {}): Promise<RenewalResult[]> {
  const s = await requireRenewalAdmission(session,false,deps);
  if (!leaseIds.every(uuid)) throw new FlowError('errors.required');
  if (!leaseIds.length) return [];
  return (deps.transaction ?? svc)(s.userId,async c => {
    await c.query("SET LOCAL lock_timeout='3s'");
    await c.query("SET LOCAL statement_timeout='8s'");
    await c.query("SELECT set_config('app.active_org_id',$1,true),set_config('app.env',$2,true)",[s.orgId,s.environment]);
    const { rows } = await c.query<{r:RenewalResult}>(`SELECT app.b071_read_renewal($1,$2,$3,$4,l.id,NULL,NULL,$6) r
      FROM unnest($5::uuid[]) WITH ORDINALITY l(id,n) ORDER BY l.n`,[...pins(s),leaseIds,brandV2Enabled()]);
    return rows.map(row => row.r).filter(r => r.status === 'ready');
  });
}
export async function recordPartyIntent(session: Session, input: () => PartyIntentInput, deps: RenewalDeps = {}) {
  const s = await requireRenewalAdmission(session,true,deps);
  const form = input();
  if (!uuid(form.leaseId) || !uuid(form.requestId) || ![form.expectedRevision,form.noticeRevision].every(n=>Number.isInteger(n)&&n>=0)) throw new FlowError('errors.required');
  return gateway(s,'b071_record_party_intent',[form.leaseId,form.requestId,form.partyKey,form.expectedRevision,form.noticeRevision,form.fingerprint,form.choice,form.staffChannel,form.statedOn,form.plannedOn ?? null],deps);
}
export async function compareRenewalTerms(session: Session, input: () => RenewalReadInput & {inputs: RenewalInputs}, deps: RenewalDeps = {}) {
  const r = await readRenewal(session,input,deps);
  const terms = renewalTerms(r.inputs,r.currentTerms.currency,r.currentTerms.minorUnit);
  return {...r,terms,errors:renewalInputErrors(r.inputs,r.currentTerms.currency,r.currentTerms.minorUnit),diff:terms ? renewalDiff(r.currentTerms,terms) : null};
}
export async function saveRenewalTerms(session: Session, input: () => TermsInput, deps: RenewalDeps = {}) {
  const s = await requireRenewalAdmission(session,true,deps);
  const form = input();
  if (!uuid(form.leaseId) || !uuid(form.requestId)) throw new FlowError('errors.required');
  return gateway(s,'b071_save_renewal_terms',[form.leaseId,form.requestId,form.fingerprint,form.inputs,form.depositReason ?? ''],deps);
}
/** MGT-130 AC6: private lookup; consumed rows are available solely for exact save replay. */
export async function readRenewalPrefill(session: Session, input: () => {handoffId: string}, deps: RenewalDeps = {}) {
  const s = await requireRenewalAdmission(session,true,deps);
  const form = input();
  const r = await gateway(s,'b071_read_handoff',[renewalHandoffId(form.handoffId)],deps);
  if (r.status !== 'ready') throw new FlowError('b071.conflict');
  return r as unknown as RenewalHandoff;
}
export async function openRenewalCreate(session: Session, input: () => {leaseId: string; termsRevision: number; fingerprint: string}, deps: RenewalDeps = {}) {
  const s = await requireRenewalAdmission(session,true,deps);
  const form = input();
  if (!uuid(form.leaseId) || !Number.isInteger(form.termsRevision) || form.termsRevision < 1) throw new FlowError('errors.required');
  const r = await gateway(s,'b071_issue_handoff',[form.leaseId,form.termsRevision,form.fingerprint],deps);
  if (r.status !== 'issued') throw new FlowError('b071.conflict');
  return {handoffId:renewalHandoffId(r.handoffId)};
}
