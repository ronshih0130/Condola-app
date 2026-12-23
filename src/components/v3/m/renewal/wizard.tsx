import React from 'react';
import { notFound } from 'next/navigation';
import { makeT } from '../../../../i18n';
import { renewalV3Copy } from '../../../../i18n/lanes/brand-v3-renewal';
import { LeaseWizard } from '../../../lease-wizard';
import { PageHeader } from '../../../ui';
import { requireRenewalAdmission, readRenewalPrefill } from '../../../../server/b071-renewal';
import { guardEffectiveSession } from '../../../../server/b017-custom-role-governance';
import { actionCreateRenewalLease } from '../../../../server/b071-renewal-actions';
import type { RenewalHandoff } from '../../../../server/b071-renewal-context';
import { billingPreviewsEnabled } from '../../../../server/billing-preview-rules';
import { tx } from '../../../../server/db';
import { showDemoLineCopy } from '../../../../server/demo';
import { FlowError } from '../../../../server/errors';
import { landingV3 } from '../../../../server/nav-v3';
import { loadOrgCountry } from '../../../../server/org-country';
import { listTenants, loadFirm, vacantRooms } from '../../../../server/queries';
import { RENEWAL_REPLY_KEYS } from '../../../../lib/b071-renewal';
import type { Session } from '../../../../server/types';
import { RenewalDenied } from './screen';
import { RenewalStyles } from './page';

/**
 * MGT-130-AC6 / design r2 §5: the gated admission adapter into the EXISTING 新增租約 wizard. Not a new design: the
 * same LeaseWizard, prefilled from the server-verified DB handoff (opaque id, actor/session/org bound, 2 h expiry),
 * saving through actionCreateRenewalLease into the same createLease transaction. Lazy input: write admission runs
 * before params; a forged/expired/stale handoff never falls through to ordinary creation. Opening persists nothing.
 */
export async function RenewalWizardPage({ session, params }: { session: Session; params: Promise<{ id: string }> }) {
  const c = renewalV3Copy(session.locale);
  try { await requireRenewalAdmission(session, true); }
  catch (error) {
    if (error instanceof FlowError && error.key === 'errors.notFound') notFound();
    if (error instanceof FlowError && error.key === 'errors.forbidden') return <><RenewalStyles /><RenewalDenied locale={session.locale} homeHref={landingV3(session)} /></>;
    return <><RenewalStyles /><p className="v3-rnw-alert" role="alert">{c.readFailed}</p></>;
  }
  // Admission above already applied leases.edit; repeated here so the mapped guard precedes every read below.
  const admitted = await guardEffectiveSession(session, 'leases.edit');
  const { id } = await params;
  let handoff: RenewalHandoff;
  try { handoff = await readRenewalPrefill(admitted, () => ({ handoffId: id })); }
  catch (error) {
    if (error instanceof FlowError && ['errors.notFound', 'errors.leaseFailed', 'errors.required'].includes(error.key)) notFound();
    if (error instanceof FlowError && error.key === 'errors.forbidden') return <><RenewalStyles /><RenewalDenied locale={admitted.locale} homeHref={landingV3(admitted)} /></>;
    return <><RenewalStyles /><p className="v3-rnw-alert" role="alert">{error instanceof FlowError && error.key === 'b071.conflict' ? c.stale : c.readFailed}</p></>;
  }
  const t = makeT(admitted.locale);
  const [rooms, tenants, firm, country, billingEnabled] = await Promise.all([
    vacantRooms(admitted),
    listTenants(admitted),
    loadFirm(admitted),
    loadOrgCountry(admitted.orgId),
    tx(admitted.userId, client => billingPreviewsEnabled(client, admitted.orgId), { orgId: admitted.orgId, environment: admitted.environment }, { readOnly: true }),
  ]);
  const tenant = tenants.find(row => row.id === handoff.tenantContactId);
  // The same primary tenant and the same space only: an unavailable target or tenant is a read failure, never a guess.
  if (!tenant || !rooms.some(room => room.id === handoff.targetId)) return <><RenewalStyles /><p className="v3-rnw-alert" role="alert">{c.readFailed}</p></>;
  const values = handoff.inputs;
  return <>
    <PageHeader title={t('s_c93e6db')} crumb={t('s_fba85ae')} />
    <LeaseWizard v3 rooms={rooms} tenants={tenants} firmLocale={firm.defaultLocale} showLine={showDemoLineCopy(admitted.environment)}
      callingCode={country.callingCode} billingEnabled={billingEnabled}
      renewal={{ handoffId: handoff.handoffId, roomId: handoff.targetId, tenantContactId: handoff.tenantContactId, tenantName: tenant.name,
        start: values.startDate, months: values.months, rent: values.rent, dueDay: values.dueDay, depositMonths: values.depositMonths,
        depositReason: handoff.depositReason, action: actionCreateRenewalLease,
        messages: { [RENEWAL_REPLY_KEYS.conflict]: c.stale, [RENEWAL_REPLY_KEYS.error]: c.saveFailed, [RENEWAL_REPLY_KEYS.denied]: c.noPermission } }} />
  </>;
}
