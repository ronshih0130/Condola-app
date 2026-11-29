import React, { Suspense } from 'react';
import { notFound } from 'next/navigation';
import { requireRenewalAdmission, type RenewalResult } from '../../../../server/b071-renewal';
import { isState, readRenewalDto, renewalStateFrom } from '../../../../server/b071-renewal-ui';
import { FlowError } from '../../../../server/errors';
import { landingV3 } from '../../../../server/nav-v3';
import { isUuid } from '../../../../server/repair-rules';
import type { Session } from '../../../../server/types';
import { RenewalScreen, RenewalSkeleton } from './screen';

/** The ON-only stylesheet, scoped to html[data-brand="v2"][data-brand-v3]. */
export function RenewalStyles() {
  // eslint-disable-next-line @next/next/no-css-tags -- ON-only renewal stylesheet, scoped like the other v3 page sheets
  return <link rel="stylesheet" href="/brand/v3/renewal.css" />;
}

/**
 * B-071 S2 page body for `/m/leases/[id]/renewal` when the lane is v3 (design r2 §6). Lazy input: admission (scope →
 * consent/session → strict flags → native/effective authority) runs before `params` is read. OFF/lookup failure is a
 * 404 from admission; P-MNT and other denied roles get B1-NOPERM in place; a foreign or missing lease is notFound.
 */
export async function RenewalPageV3({ session, params }: { session: Session; params: Promise<{ id: string }> }) {
  let admitted: Session;
  try { admitted = await requireRenewalAdmission(session, false); }
  catch (error) {
    if (error instanceof FlowError && error.key === 'errors.notFound') notFound();
    const state = error instanceof FlowError && error.key === 'errors.forbidden' ? 'denied' as const : 'error' as const;
    return <><RenewalStyles /><RenewalScreen leaseId="" initial={{ state }} locale={session.locale} calendar={session.calendar} homeHref={landingV3(session)} /></>;
  }
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const dto = await readRenewalDto(admitted, id);
  if (dto === 'not_found') notFound();
  const home = landingV3(admitted);
  if (isState(dto)) {
    if (dto.state === 'ready') notFound();
    return <><RenewalStyles /><RenewalScreen leaseId={id} initial={{ state: dto.state }} locale={admitted.locale} calendar={admitted.calendar} homeHref={home} /></>;
  }
  return <><RenewalStyles />
    <Suspense fallback={<RenewalSkeleton />}>
      <RenewalSection session={admitted} leaseId={id} dto={dto} homeHref={home} />
    </Suspense></>;
}

async function RenewalSection({ session, leaseId, dto, homeHref }: { session: Session; leaseId: string; dto: RenewalResult; homeHref: string }) {
  const state = await renewalStateFrom(session, leaseId, dto);
  if (state === 'not_found') notFound();
  return <RenewalScreen key={leaseId.toLowerCase()} leaseId={leaseId} initial={state} locale={session.locale} calendar={session.calendar} homeHref={homeHref} />;
}
