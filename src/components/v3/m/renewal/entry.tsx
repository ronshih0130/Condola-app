import React from 'react';
import Link from 'next/link';
import { RenewalComparisonEntry } from '../../../renewal-comparison-entry';
import { renewalLane } from '../../../../server/b071-renewal-lane';
import { readRenewal } from '../../../../server/b071-renewal';
import { renewalV3Copy } from '../../../../i18n/lanes/brand-v3-renewal';
import type { Session } from '../../../../server/types';

/**
 * The lease page's single 續約 entry (design r2 §6 lane matrix). off: none, and no renewal read at all. legacy: today's
 * component, unchanged. v3: the B-071 entry only, shown when AC1 holds (S1 b071_mutable: active, Taipei 0–60 days,
 * not renewed, no successor). P-MNT and every failure: no entry (the role never sees it, GS-03).
 */
export async function RenewalEntry({ session, leaseId }: { session: Session; leaseId: string }) {
  const lane = await renewalLane(session.orgId);
  if (lane === 'off') return null;
  if (lane === 'legacy') return <RenewalComparisonEntry session={session} leaseId={leaseId} />;
  if (session.kind !== 'staff' || !['admin', 'manager', 'accountant'].includes(session.role ?? '')) return null;
  try {
    const view = await readRenewal(session, () => ({ leaseId }));
    if (view.mutable !== true) return null;
  } catch { return null; }
  return <p><Link className="btn sec" data-testid="renewal-entry-v3" href={`/m/leases/${leaseId}/renewal`}>{renewalV3Copy(session.locale).entry}</Link></p>;
}
