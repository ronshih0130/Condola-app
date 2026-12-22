import React from 'react';
import Link from '@/components/link';
import { RenewalComparisonEntry } from '../../../renewal-comparison-entry';
import { renewalLane } from '../../../../server/b071-renewal-lane';
import { readRenewal } from '../../../../server/b071-renewal';
import { renewalV3Copy } from '../../../../i18n/lanes/brand-v3-renewal';
import type { Session } from '../../../../server/types';

/**
 * The lease page's single 續約 entry (design r2 §6 lane matrix). off: none, and no renewal read at all. legacy: today's
 * component, unchanged. v3: the B-071 entry only, shown when AC1 holds (S1 b071_mutable: active, Taipei 0–60 days,
 * not renewed, no successor). With an open successor: 「查看新租約」 instead. P-MNT and every failure: no entry (GS-03).
 */
export async function RenewalEntry({ session, leaseId }: { session: Session; leaseId: string }) {
  const lane = await renewalLane(session.orgId);
  if (lane === 'off') return null;
  if (lane === 'legacy') return <RenewalComparisonEntry session={session} leaseId={leaseId} />;
  if (session.kind !== 'staff' || !['admin', 'manager', 'accountant'].includes(session.role ?? '')) return null;
  let view: Awaited<ReturnType<typeof readRenewal>>;
  try { view = await readRenewal(session, () => ({ leaseId })); } catch { return null; }
  const copy = renewalV3Copy(session.locale);
  // hub #233: the old lease links to its open successor (hidden once that lease is voided or cancelled: S1 closes the fact).
  const successor = typeof view.successorLeaseId === 'string' && /^[0-9a-f-]{36}$/i.test(view.successorLeaseId) ? view.successorLeaseId : null;
  if (successor) return <p><Link className="v3-rnw-text" data-testid="renewal-successor" href={`/m/leases/${successor}`}>{copy.viewNewLease}</Link></p>;
  if (view.mutable !== true) return null;
  return <p><Link className="btn sec" data-testid="renewal-entry-v3" href={`/m/leases/${leaseId}/renewal`}>{copy.entry}</Link></p>;
}
