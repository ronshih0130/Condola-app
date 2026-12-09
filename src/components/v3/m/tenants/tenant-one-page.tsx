import React, { Suspense } from "react";
import { notFound } from "next/navigation";
import { brandTenantOne, tenantOverview, type OverviewReach, type TenantOverview } from "../../../../server/b3-tenant-one";
import { FlowError, logServerError } from "../../../../server/errors";
import type { Session } from "../../../../server/types";
import { readSetupStep } from "../../../../server/onboarding-progress";
import { emptyPageAction, emptyActionAllowed } from "../../../../lib/empty-cta";
import { TenantOneView } from "./tenant-one";
import { TenantOverviewLoading, TenantOverviewView } from "./tenant-overview";

// MGT-140: the outer page already checks effective brand_v3. The shared reader checks both
// flags and admits the session/tenant before announcing the authorized skeleton sections.
async function TenantOverviewBody({ result, id }: { result: Promise<TenantOverview>; id: string }) {
  const data = await result;
  if (data.state === "not_found") notFound();
  return <TenantOverviewView data={data} id={id} />;
}

export async function TenantOneV3Page({ session,id }: { session: Session; id: string }) {
  if (session.locale === "zh-TW") {
    let notify!: (reach: Readonly<OverviewReach>) => void;
    const admitted = new Promise<Readonly<OverviewReach>>(resolve => { notify = resolve; });
    const result = tenantOverview(session, id, { onReach: notify, page174: true });
    const first = await Promise.race([
      admitted.then(reach => ({ reach })),
      result.then(data => ({ data })),
    ]);
    if ("reach" in first) {
      // No contact details, statuses or amounts in the fallback.
      // eslint-disable-next-line @next/next/no-css-tags
      return <><link rel="stylesheet" href="/brand/v3/data-tokens.css" /><Suspense fallback={<TenantOverviewLoading reach={first.reach} />}><TenantOverviewBody result={result} id={id} /></Suspense></>;
    }
    if (first.data.state !== "off") {
      if (first.data.state === "not_found") notFound();
      // eslint-disable-next-line @next/next/no-css-tags
      return <><link rel="stylesheet" href="/brand/v3/data-tokens.css" /><TenantOverviewView data={first.data} id={id} /></>;
    }
  }
  // Item OFF (including failed lookup) and EN keep the shipped tenant detail.
  let data;
  let canAddLease = false;
  try {
    data = await brandTenantOne(session,id);
    if (data.state==="ready" && !data.leases.length) {
      const setup = await readSetupStep(session);
      canAddLease = emptyActionAllowed(emptyPageAction("TENID"),setup,key => setup.permissions.includes(key));
    }
  } catch (error) {
    const forbidden = error instanceof FlowError && error.key==="errors.forbidden";
    if (!forbidden) logServerError("b3_tenant_one_page",error);
    return <TenantOneView data={{state:forbidden ? "forbidden" : "unavailable"}} locale={session.locale} id={id} />;
  }
  if (data.state==="not_found") notFound();
  return <TenantOneView data={data} locale={session.locale} id={id} canAddLease={canAddLease} />;
}
