import { guardEffectiveSession } from './b017-custom-role-governance';
import { readRenewal, recordPartyIntent, compareRenewalTerms, saveRenewalTerms, type PartyIntentInput, type RenewalResult } from './b071-renewal';
import { tx } from './db';
import { localReminderDate } from './reminder-foundation';
import { FlowError } from './errors';
import { can } from './perms';
import { leaseDetail, vacantRooms } from './queries';
import type { Session } from './types';
import { partyRevisions, projectRenewal, renewalFieldCodes, renewalStatusReply, taipeiDate, versions, type RenewalReply, type RenewalState, type RenewalTermsCheck, type RenewalTermsForm } from '../lib/b071-renewal-ui';

/** Writers (P-ADM / P-MGR with effective leases.edit) get controls; P-ACC reads only (MGT-130-AC9). */
export function renewalCanWrite(session: Session): boolean {
  return session.kind === 'staff' && (session.role === 'admin' || session.role === 'manager') && can(session, 'leases.edit');
}

/** 記錄 {name}: teammates' display names for staff-recorded versions only; failure hides the row, never guesses. */
async function recorderNames(session: Session, ids: string[]): Promise<Record<string, string>> {
  if (!ids.length) return {};
  try {
    session = await guardEffectiveSession(session, 'props.view');
    const rows = await tx(session.userId, client => client.query<{ id: string; name: string | null }>(
      `SELECT p.id::text AS id, p.display_name AS name FROM public.org_members m JOIN public.profiles p ON p.id=m.user_id
        WHERE m.org_id=$1 AND m.user_id=ANY($2::uuid[])`, [session.orgId, ids]), { orgId: session.orgId, environment: session.environment }, { readOnly: true });
    return Object.fromEntries(rows.rows.filter(row => row.name && row.name.trim()).map(row => [row.id, String(row.name)]));
  } catch { return {}; }
}

/** Hub #232: the intent-date prefill is today in the organisation's own (regional) timezone; never a hardcoded zone. */
async function orgToday(session: Session, now: Date): Promise<string | null> {
  try {
    session = await guardEffectiveSession(session, 'props.view');
    const zone = (await tx(session.userId, client => client.query<{ timezone: string | null }>('SELECT timezone FROM public.organizations WHERE id=$1', [session.orgId]),
      { orgId: session.orgId, environment: session.environment }, { readOnly: true })).rows[0]?.timezone;
    return zone ? localReminderDate(now, zone) : null;
  } catch { return null; }
}

/**
 * Phase 1, before any streamed markup: `readRenewal` repeats scope/consent/flags/authority before its lazy input.
 * notFound for a foreign/missing lease (non-enumerating, real 404); forbidden → B1-NOPERM; anything else is the
 * in-place read error. Never falls back to a less restrictive lane.
 */
export async function readRenewalDto(session: Session, leaseId: string): Promise<RenewalResult | 'not_found' | RenewalState> {
  try { return await readRenewal(session, () => ({ leaseId })); }
  catch (error) {
    if (error instanceof FlowError && (error.key === 'errors.notFound' || error.key === 'errors.required')) return 'not_found';
    return { state: error instanceof FlowError && error.key === 'errors.forbidden' ? 'denied' : 'error' };
  }
}
/** Phase 2 (inside the skeleton boundary): names, address, existing thread and the writer's target spans. */
export async function renewalStateFrom(session: Session, leaseId: string, dto: RenewalResult, now = new Date()): Promise<RenewalState | 'not_found'> {
  try {
    const detail = await leaseDetail(session, leaseId);
    if (!detail) return 'not_found';
    const canWrite = renewalCanWrite(session) && dto.mutable === true;
    const staff = versions(dto.history).filter(v => v.source === 'staff').map(v => v.recorderUserId);
    const names = await recorderNames(session, [...new Set(staff)].filter(id => /^[0-9a-f-]{36}$/i.test(id)));
    const target = canWrite ? (await vacantRooms(session)).find(room => room.id === dto.targetId) : undefined;
    const prefill = canWrite ? await orgToday(session, now) : null;
    const view = projectRenewal(dto, {
      address: detail.lease.place, tenantName: detail.lease.tenant, threadId: detail.lease.thread_id, canWrite,
      today: taipeiDate(now), recorderNames: names, depositMonths: detail.lease.deposit_months, targetLeases: target?.leases ?? [], orgToday: prefill,
    });
    return view ? { state: 'ready', view } : { state: 'error' };
  } catch (error) {
    if (error instanceof FlowError && error.key === 'errors.forbidden') return { state: 'denied' };
    return { state: 'error' };
  }
}
export function isState(value: RenewalResult | RenewalState): value is RenewalState {
  return typeof (value as { state?: unknown }).state === 'string' && !('status' in value);
}
export async function loadRenewalState(session: Session, leaseId: string): Promise<RenewalState | 'not_found'> {
  const dto = await readRenewalDto(session, leaseId);
  if (dto === 'not_found' || isState(dto)) return dto;
  return renewalStateFrom(session, leaseId, dto);
}

/** MGT-130-AC2/AC7: the admitted writer's 記下意向 / 修改 / notice correction. Input stays lazy inside S1. */
export async function recordRenewalIntentFor(admitted: Session, input: () => PartyIntentInput): Promise<RenewalReply> {
  const result = await recordPartyIntent(admitted, input);
  return renewalStatusReply(result.status, result.revision);
}

/**
 * MGT-130-AC4/AC5 修改新條件, step 1 (read-only): AC5 field errors from the shared validator, refuse a stale page
 * (terms/notice/party revisions), deposit policy, then S1 readiness for these exact terms. R2 may save a proposal before successor readiness. On a savable result the caller gets
 * the S1 fingerprint for these inputs; that token, not a fresh compare, is what step 2 saves with (review r1 #2).
 */
export async function compareRenewalTermsFor(admitted: Session, input: () => RenewalTermsCheck): Promise<RenewalReply> {
  const form = input();
  const compared = await compareRenewalTerms(admitted, () => ({ leaseId: form.leaseId, inputs: form.inputs })) as Awaited<ReturnType<typeof compareRenewalTerms>> & Record<string, unknown>;
  const fields = renewalFieldCodes(form.inputs, compared.currentTerms.currency, compared.currentTerms.minorUnit);
  if (Object.keys(fields).length) return { status: 'invalid', fields };
  if (compared.mutable !== true || compared.termsRevision !== form.base?.termsRevision || compared.noticeRevision !== form.base?.noticeRevision
    || partyRevisions(compared.intentRevision, compared.owners) !== form.base?.parties) return { status: 'conflict' };
  if (compared.depositState === 'block') return { status: 'invalid', deposit: 'block' };
  if (compared.depositState === 'reason' && !String(form.depositReason ?? '').trim()) return { status: 'invalid', deposit: 'reason' };
  if (compared.ready !== true) {
    const owners = Array.isArray(compared.owners) ? compared.owners as { partyKey?: unknown; revision?: unknown; rule?: unknown; choice?: unknown }[] : [];
    // hub #234: a revision-0 owner on delegate_unless_lower still not renew under THESE terms = new rent lower than now.
    const ruleOwners = owners.filter(o => o.revision === 0 && o.rule === 'delegate_unless_lower' && o.choice !== 'renew').map(o => String(o.partyKey));
    return { status: 'not_ready', ...(compared.proposalSavable === true ? { fingerprint: String(compared.fingerprint) } : {}), ...(owners.some(o => o.choice !== 'renew') ? { reason: 'owner' as const } : {}), ...(ruleOwners.length ? { ruleOwners } : {}) };
  }
  return { status: 'ready', fingerprint: String(compared.fingerprint) };
}

/**
 * Step 2: the explicit S1 terms save with the fingerprint step 1 returned. S1 is receipt-aware: the identical retry of a
 * lost reply (same request id, fingerprint and payload) replays the committed result; a genuinely stale or different
 * save is S1's conflict. No fact, no draft.
 */
export async function saveRenewalTermsFor(admitted: Session, input: () => RenewalTermsForm): Promise<RenewalReply> {
  const saved = await saveRenewalTerms(admitted, () => { const form = input(); return { leaseId: form.leaseId, requestId: form.requestId,
    fingerprint: form.fingerprint, inputs: form.inputs, depositReason: String(form.depositReason ?? '') }; });
  if (saved.status === 'invalid' && saved.key === 'errors.depositCap') return { status: 'invalid', deposit: 'reason' };
  if (saved.status === 'invalid') return { status: 'not_ready' };
  return renewalStatusReply(saved.status, saved.revision);
}
