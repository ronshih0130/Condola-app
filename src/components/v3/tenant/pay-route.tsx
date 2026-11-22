import React, { Suspense, type ReactNode } from "react";
import { tenantPayView } from "../../../server/b090-tenant-pay";
import type { Session } from "../../../server/types";
import { TenantPayLoading, TenantPayState, type TenantPayMode } from "./pay";
import type { ReportAction } from "./pay-client";
import { TenantLandingNotice, newestRejectedPayment, tenantLanding, type TenantLandingParams } from "../notifications/tenant-landing";

type Props = { session: Session; leaseId: string; place: string; company: string; brand: string; report: boolean; errorKey: string | undefined; action: ReportAction; legacy: () => Promise<ReactNode>;
  /** B-064: a notification landing's query (via=n only). */
  landing?: TenantLandingParams };

/** RT-PAY / RT-REPORT data in its own boundary so the skeleton shows while the readers run (TEN-52-AC5). */
async function TenantPayBody({ session, leaseId: pageLease, place: pagePlace, company, brand, report, errorKey, action, legacy, landing }: Props) {
  // B-064 (via=n only): the lease the notification is about, or N-DEEP when it is no longer held.
  const landed = landing ? await tenantLanding(session, landing, pageLease) : null;
  if (landed?.state === "denied") return <>{landed.page}</>;
  const leaseId = landed ? landed.leaseId : pageLease;
  const place = landed?.lease && landed.leaseId !== pageLease
    ? [landed.lease.property_name, landed.lease.unit_label, landed.lease.room_label].filter(Boolean).join(" ") : pagePlace;
  const view = await tenantPayView(session, leaseId);
  // PLT-43-AC8: 繳款 is the parent of every payment and rent notification (line + month anchor); a rejected report that
  // is still the newest one with a redo is its own page (no line).
  const payment = landing && typeof landing.payment === "string" ? landing.payment.toLowerCase() : null;
  const own = Boolean(landed?.state === "ok" && landed.context?.kind === "payment_rejected" && payment && view.state === "ready" && view.redo
    && await newestRejectedPayment(session, leaseId) === payment);
  const month = landed?.state === "ok" && landed.context && !own && typeof landing?.month === "string" && /^\d{4}-\d{2}$/.test(landing.month) ? landing.month : undefined;
  // A fresh id per server render remounts the report form after each send, so a failed send restores its draft.
  const mode: TenantPayMode = { report, errorKey, renderId: globalThis.crypto.randomUUID() };
  return <>{landed?.state === "ok" ? <TenantLandingNotice session={session} landing={landed} line={Boolean(landed.context) && !own} /> : null}<TenantPayState view={view} locale={session.locale} place={place} company={company} brand={brand} owner={{ userId: session.userId, orgId: session.orgId, leaseId }} mode={mode} action={action}
    legacy={view.state === "off" ? await legacy() : null} anchorMonth={month} /></>;
}

export function TenantPayV3Route(props: Props) {
  return <Suspense fallback={<TenantPayLoading />}><TenantPayBody {...props} /></Suspense>;
}
