'use server';

import { notFound } from 'next/navigation';
import { requireCurrentConsent } from './consent-gate';
import { getSession } from './session';
import { guardEffectiveSession } from './b017-custom-role-governance';
import { FlowError } from './errors';
import { renewalLane } from './b071-renewal-lane';
import { requireRenewalAdmission, type PartyIntentInput } from './b071-renewal';
import { compareRenewalTermsFor, loadRenewalState, recordRenewalIntentFor, saveRenewalTermsFor } from './b071-renewal-ui';
import type { RenewalReply, RenewalState, RenewalTermsCheck, RenewalTermsForm } from '../lib/b071-renewal-ui';

function isNotFound(error: unknown) {
  return typeof error === 'object' && error !== null && 'digest' in error && String((error as { digest: unknown }).digest).startsWith('NEXT_HTTP_ERROR_FALLBACK;404');
}
/** forbidden (SQL 42501 / FlowError) is the write API's 403; notFound stays a 404; anything else is a save error. */
function failure(error: unknown): RenewalReply {
  if (error instanceof FlowError && error.key === 'errors.notFound') notFound();
  if (isNotFound(error)) throw error;
  return { status: error instanceof FlowError && error.key === 'errors.forbidden' ? 'denied' : 'error' };
}

/**
 * B-071 S2 server actions (design r2 §6 order): consent → session → one lane decision (OFF/lookup failure or the legacy
 * lane → 404) → app.b071_admission (scope, strict flags, native/effective authority) → only then the lazy input.
 * Zero outbound: none of these sends, schedules, notifies or creates a thread.
 */
export async function actionReadRenewal(input: { leaseId: string }): Promise<RenewalState> {
  await requireCurrentConsent();
  const session = await getSession();
  if (await renewalLane(session.orgId) !== 'v3') notFound();
  try {
    await requireRenewalAdmission(session, false);
    const state = await loadRenewalState(session, input.leaseId);
    if (state === 'not_found') notFound();
    return state;
  } catch (error) {
    if (error instanceof FlowError && error.key === 'errors.notFound') notFound();
    if (isNotFound(error)) throw error;
    return { state: error instanceof FlowError && error.key === 'errors.forbidden' ? 'denied' : 'error' };
  }
}

/** MGT-130-AC2/AC7, TEN-57-AC6: staff 記下意向 / 修改 / notice edit. */
export async function actionRecordRenewalIntent(input: PartyIntentInput): Promise<RenewalReply> {
  await requireCurrentConsent();
  const session = await getSession();
  if (await renewalLane(session.orgId) !== 'v3') notFound();
  try {
    await requireRenewalAdmission(session, true);
    const admitted = await guardEffectiveSession(session, 'leases.edit');
    return await recordRenewalIntentFor(admitted, () => input);
  } catch (error) { return failure(error); }
}

/** MGT-130-AC4/AC5: 修改新條件 step 1, read-only check (field errors, stale page, deposit, readiness). */
export async function actionCompareRenewalTerms(input: RenewalTermsCheck): Promise<RenewalReply> {
  await requireCurrentConsent();
  const session = await getSession();
  if (await renewalLane(session.orgId) !== 'v3') notFound();
  try {
    await requireRenewalAdmission(session, true);
    const admitted = await guardEffectiveSession(session, 'leases.edit');
    return await compareRenewalTermsFor(admitted, () => input);
  } catch (error) { return failure(error); }
}

/** MGT-130-AC4: 修改新條件 step 2, the explicit receipt-aware S1 terms save (lost-reply retry replays). */
export async function actionSaveRenewalTerms(input: RenewalTermsForm): Promise<RenewalReply> {
  await requireCurrentConsent();
  const session = await getSession();
  if (await renewalLane(session.orgId) !== 'v3') notFound();
  try {
    await requireRenewalAdmission(session, true);
    const admitted = await guardEffectiveSession(session, 'leases.edit');
    return await saveRenewalTermsFor(admitted, () => input);
  } catch (error) { return failure(error); }
}
