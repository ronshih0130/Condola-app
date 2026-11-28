'use server';

import { notFound } from 'next/navigation';
import { requireCurrentConsent } from './consent-gate';
import { getSession } from './session';
import { guardEffectiveSession } from './b017-custom-role-governance';
import { FlowError } from './errors';
import { readHandoverSchedule, saveHandoverSchedule, requireHandoverScheduleAdmission, type HandoverScheduleInput } from './r34-handover-schedule';
import { handoverScheduleUiEnabled, projectHandoverScheduleReply } from './r34-handover-schedule-ui';
import type { ScheduleReply } from '../lib/handover-schedule-ui';

/** MGT-131-AC9: both admissions precede lazy argument access; SQL also checks current consent. */
export async function readHandoverScheduleAction(input: { leaseId: string }): Promise<ScheduleReply> {
  await requireCurrentConsent();
  const session = await getSession();
  if (!await handoverScheduleUiEnabled(session.orgId)) notFound();
  try {
    await requireHandoverScheduleAdmission(session, false);
    await guardEffectiveSession(session, 'leases.edit');
    return projectHandoverScheduleReply(await readHandoverSchedule(session, () => ({ leaseId: input.leaseId })));
  } catch (error) {
    if (error instanceof FlowError && error.key === 'errors.notFound') notFound();
    return { status: error instanceof FlowError && error.key === 'errors.forbidden' ? 'denied' : 'error' };
  }
}

/** A failed transport/transaction acknowledgement is unknown, never a fabricated definite failure. */
export async function saveHandoverScheduleAction(input: HandoverScheduleInput): Promise<ScheduleReply> {
  await requireCurrentConsent();
  const session = await getSession();
  if (!await handoverScheduleUiEnabled(session.orgId)) notFound();
  try {
    await requireHandoverScheduleAdmission(session, true);
    await guardEffectiveSession(session, 'leases.edit');
    const result = await saveHandoverSchedule(session, () => input);
    return projectHandoverScheduleReply(result);
  } catch (error) {
    if (error instanceof FlowError && error.key === 'errors.notFound') notFound();
    return { status: error instanceof FlowError && error.key === 'errors.forbidden' ? 'denied' : 'unknown' };
  }
}
