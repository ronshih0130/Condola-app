import React, { Suspense, type ReactNode } from "react";
import { tenantPayView } from "../../../server/b090-tenant-pay";
import type { Session } from "../../../server/types";
import { TenantPayLoading, TenantPayState, type ChangeActions, type TenantPayMode } from "./pay";
import type { ReportAction } from "./pay-client";

type Props = { session: Session; leaseId: string; place: string; company: string; brand: string; report: boolean; errorKey: string | undefined; action: ReportAction; legacy: () => Promise<ReactNode>;
  /** B-117: ?edit= / ?withdraw= target and the two change actions (used only when the view's gate is ON). */
  edit?: string; withdraw?: string; change?: ChangeActions };

/** RT-PAY / RT-REPORT data in its own boundary so the skeleton shows while the readers run (TEN-52-AC5). */
async function TenantPayBody({ session, leaseId, place, company, brand, report, errorKey, action, legacy, edit, withdraw, change }: Props) {
  const view = await tenantPayView(session, leaseId);
  // A fresh id per server render remounts the report form after each send, so a failed send restores its draft.
  const mode: TenantPayMode = { report, errorKey, renderId: globalThis.crypto.randomUUID(), edit, withdraw };
  return <TenantPayState view={view} locale={session.locale} place={place} company={company} brand={brand} owner={{ userId: session.userId, orgId: session.orgId, leaseId }} mode={mode} action={action} change={change}
    legacy={view.state === "off" ? await legacy() : null} />;
}

export function TenantPayV3Route(props: Props) {
  return <Suspense fallback={<TenantPayLoading />}><TenantPayBody {...props} /></Suspense>;
}
