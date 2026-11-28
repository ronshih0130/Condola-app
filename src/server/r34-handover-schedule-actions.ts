'use server';

import { notFound } from 'next/navigation';
import { requireCurrentConsent } from './consent-gate';
import { getSession } from './session';
import { brandV3EnabledForOrg } from './brand-v3';
import { guardEffectiveSession } from './b017-custom-role-governance';
import { FlowError } from './errors';
import { readHandoverSchedule, saveHandoverSchedule, handoverScheduleStaleMessage, requireHandoverScheduleAdmission, type HandoverScheduleInput } from './r34-handover-schedule';
import type { ScheduleReply } from '../lib/handover-schedule-ui';

/** MGT-131-AC9: both admissions precede lazy argument access; SQL also checks current consent. */
export async function readHandoverScheduleAction(input: { leaseId: string }): Promise<ScheduleReply> {
  await requireCurrentConsent();
  const session = await getSession();
  if (!await brandV3EnabledForOrg(session.orgId)) notFound();
  try {
    await requireHandoverScheduleAdmission(session, false);
    await guardEffectiveSession(session, null);
    return await readHandoverSchedule(session, () => ({ leaseId: input.leaseId }));
  } catch (error) {
    if (error instanceof FlowError && error.key === 'errors.notFound') notFound();
    return { status: error instanceof FlowError && error.key === 'errors.forbidden' ? 'denied' : 'error' };
  }
}

/** A failed transport/transaction acknowledgement is unknown, never a fabricated definite failure. */
export async function saveHandoverScheduleAction(input: HandoverScheduleInput): Promise<ScheduleReply> {
  await requireCurrentConsent();
  const session = await getSession();
  if (!await brandV3EnabledForOrg(session.orgId)) notFound();
  try {
    await requireHandoverScheduleAdmission(session, true);
    await guardEffectiveSession(session, 'leases.edit');
    const result = await saveHandoverSchedule(session, () => input);
    return { ...result, ...(result.status === 'stale' || result.status === 'conflict' ? { message: handoverScheduleStaleMessage(result) } : {}) };
  } catch (error) {
    if (error instanceof FlowError && error.key === 'errors.notFound') notFound();
    return { status: error instanceof FlowError && error.key === 'errors.forbidden' ? 'denied' : 'unknown' };
  }
}
