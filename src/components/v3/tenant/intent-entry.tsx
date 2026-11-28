import React from 'react';
import { readTenantIntent, tenantIntentEnabledForOrg } from '../../../server/b089-tenant-intent';
import { guardEffectiveSession } from "../../../server/b017-custom-role-governance";
import type { Session } from '../../../server/types';
import { FlowError, logServerError } from '../../../server/errors';
import { TenantIntent, TenantIntentNoLease } from './intent';
import { asIntentView, intentFrame } from './intent-model';

/** Only called from the already-admitted B-090 brand_v3 shells. OFF does not read the lease. */
export async function tenantIntentEntry(session: Session, leaseId: string, company: string, home = false): Promise<{node: React.ReactNode; noLease: false} | {node: React.ReactNode; noLease: true; today: string} | null> {
  if (!await tenantIntentEnabledForOrg(session.orgId)) return null;
  try {
    const effective = await guardEffectiveSession(session, "leases.edit");
    // Same allowlisted projection as GET; raw gateway data never becomes RSC props.
    const view = asIntentView(await readTenantIntent(effective, () => leaseId));
    if (!view) return home ? null : {node: <IntentStyles><TenantIntent initial={{state:'error'}} leaseId={leaseId} company={company} locale={session.locale}/></IntentStyles>, noLease:false};
    if (intentFrame(view, home) === 'none') return null;
    if (!home && !view.active) return {node:<TenantIntentNoLease/>,noLease:true,today:view.today};
    return {node:<IntentStyles><TenantIntent key={leaseId} initial={{state:'ready',view}} leaseId={leaseId} company={company} locale={session.locale} home={home}/></IntentStyles>,noLease:false};
  } catch (error) {
    if (error instanceof FlowError && (error.key === 'errors.notFound' || error.key === 'errors.forbidden')) return null;
    logServerError('b089_tenant_intent', error);
    return home ? null : {node: <IntentStyles><TenantIntent initial={{state:'error'}} leaseId={leaseId} company={company} locale={session.locale}/></IntentStyles>, noLease:false};
  }
}

function IntentStyles({children}: {children: React.ReactNode}) {
  return <>
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/tenant-intent.css"/>
    {children}
  </>;
}
