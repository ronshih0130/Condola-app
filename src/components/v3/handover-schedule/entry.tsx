import './schedule.css';
import React from 'react';
import { brandV3EnabledForOrg } from '../../../server/brand-v3';
import { readHandoverSchedule } from '../../../server/r34-handover-schedule';
import { FlowError } from '../../../server/errors';
import type { Session } from '../../../server/types';
import { scheduleState, type ScheduleState } from '../../../lib/handover-schedule-ui';
import { HandoverScheduleEditor } from './editor';

/** MGT-131-AC9: same presentation gate as SettlementEntry plus r34_admission. */
export async function HandoverScheduleEntry({ session, leaseId }: { session: Session; leaseId: string }) {
  if (session.kind !== 'staff' || !['admin', 'manager', 'accountant'].includes(session.role ?? '')) return null;
  if (!await brandV3EnabledForOrg(session.orgId)) return null;
  let initial: ScheduleState;
  try { initial = scheduleState(await readHandoverSchedule(session, () => ({ leaseId }))); }
  catch (error) {
    if (error instanceof FlowError && error.key === 'errors.notFound') return null;
    initial = { state: error instanceof FlowError && error.key === 'errors.forbidden' ? 'denied' : 'error' };
  }
  return <HandoverScheduleEditor key={leaseId.toLowerCase()} leaseId={leaseId} initial={initial} locale={session.locale} calendar={session.calendar} />;
}
