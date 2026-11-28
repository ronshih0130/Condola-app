import './schedule.css';
import React from 'react';
import { handoverScheduleUiEnabled, projectHandoverScheduleReply } from '../../../server/r34-handover-schedule-ui';
import { guardEffectiveSession } from '../../../server/b017-custom-role-governance';
import { leaseDetail } from '../../../server/queries';
import { readHandoverSchedule } from '../../../server/r34-handover-schedule';
import { FlowError } from '../../../server/errors';
import type { Session } from '../../../server/types';
import { scheduleState, type ScheduleState } from '../../../lib/handover-schedule-ui';
import { HandoverScheduleEditor } from './editor';

/** MGT-131-AC9: same presentation gate as SettlementEntry plus r34_admission. */
export async function HandoverScheduleEntry({ session, leaseId }: { session: Session; leaseId: string }) {
  if (session.kind !== 'staff' || !['admin', 'manager', 'accountant'].includes(session.role ?? '')) return null;
  if (!await handoverScheduleUiEnabled(session.orgId)) return null;
  let initial: ScheduleState;
  try {
    // P-ACC is future-only: the host's legacy evidence reader rejects accountants first.
    if (session.role !== 'accountant') session = await guardEffectiveSession(session, 'leases.edit');
    initial = scheduleState(projectHandoverScheduleReply(await readHandoverSchedule(session, () => ({ leaseId }))));
  }
  catch (error) {
    if (error instanceof FlowError && error.key === 'errors.notFound') return null;
    initial = { state: error instanceof FlowError && error.key === 'errors.forbidden' ? 'denied' : 'error' };
  }
  let subtitle: string | undefined;
  if (initial.state === 'ready' && initial.view.canWrite) {
    // Reuse the existing scoped reader; missing props.view must not block a leases.edit save.
    try { const detail = await leaseDetail(session, leaseId); if (detail) subtitle = `${detail.lease.place}・${detail.lease.tenant}`; } catch { /* No fabricated context. */ }
  }
  return <HandoverScheduleEditor key={leaseId.toLowerCase()} leaseId={leaseId} initial={initial} subtitle={subtitle} locale={session.locale} calendar={session.calendar} />;
}
