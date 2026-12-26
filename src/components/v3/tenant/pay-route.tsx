import { screenshotListed, screenshotsEnabledForOrg } from "../../../server/b086-screenshots";
import React, { Suspense, type ReactNode } from "react";
import { tenantPayView } from "../../../server/b090-tenant-pay";
import type { Session } from "../../../server/types";
import { TenantPayLoading, TenantPayState, type ChangeActions, type TenantPayMode } from "./pay";
import type { ReportAction } from "./pay-client";
import { pageBrandV4 } from "../../../server/brand-v4";
import { TenantPayV4 } from "../../v4/tenant-pay";
import { TenantLandingNotice, newestRejectedPayment, tenantLanding, type TenantLandingParams } from "../notifications/tenant-landing";

type Props = { session: Session; leaseId: string; place: string; company: string; brand: string; report: boolean; errorKey: string | undefined; action: ReportAction; legacy: () => Promise<ReactNode>;
  /** B-064: a notification landing's query (via=n only). */
  landing?: TenantLandingParams;
  /** B-117: ?edit= / ?withdraw= target and the two change actions (used only when the view's gate is ON). */
  edit?: string; withdraw?: string; change?: ChangeActions;
  /** TEN-59-AC1: the lease has ended; the page is /t/history/[leaseId]. */
  ended?: boolean;
  /** TEN-64-AC4: the line about ended leases, under the running lease's bill. */
  endedLine?: ReactNode };

/** RT-PAY / RT-REPORT data in its own boundary so the skeleton shows while the readers run (TEN-52-AC5). */
async function TenantPayBody({ session, leaseId: pageLease, place: pagePlace, company, brand, report, errorKey, action, legacy, landing, edit, withdraw, change, ended, endedLine }: Props) {
  // B-064 (via=n only): the page already resolved the notification's lease before its picker fallback
  // (tenantNotificationScope), so this lease — and the legacy fallback's captured lease — is that lease. The route
  // re-checks that it is still held (N-DEEP otherwise) and never shows another lease.
  const landed = landing ? await tenantLanding(session, { ...landing, lease: pageLease }, pageLease) : null;
  if (landed?.state === "denied") return <>{landed.page}</>;
  const leaseId = pageLease, place = pagePlace;
  const view = await (ended ? tenantPayView(session, leaseId, {}, true)
    // TEN-68-AC1: the bill that a rent reminder's link names.
    : typeof landing?.invoice === "string" ? tenantPayView(session, leaseId, {}, false, landing.invoice) : tenantPayView(session, leaseId));
  // PLT-43-AC8: 繳款 is the parent of every payment and rent notification (line + month anchor); a rejected report that
  // is still the newest one with a redo is its own page (no line).
  const payment = landing && typeof landing.payment === "string" ? landing.payment.toLowerCase() : null;
  const own = Boolean(landed?.state === "ok" && landed.context?.kind === "payment_rejected" && payment && view.state === "ready" && view.redo
    && await newestRejectedPayment(session, leaseId) === payment);
  const month = landed?.state === "ok" && landed.context && !own && typeof landing?.month === "string" && /^\d{4}-\d{2}$/.test(landing.month) ? landing.month : undefined;
  // The list goes by the bill's month; the notice may only know the day of the transfer.
  const anchor = month && payment && view.state === "ready" ? view.history.find(line => line.reports.some(r => r.id === payment))?.month ?? month : month;
  // via=n shows the notification's lease without choosing it. The form, 修改 and 撤回 are pages of the chosen lease, so their links choose this one first.
  const openFirst = landed?.state === "ok" && landed.several && !ended && leaseId !== session.leaseId ? leaseId : undefined;
  // A fresh id per server render remounts the report form after each send, so a failed send restores its draft.
  const mode: TenantPayMode = { report, errorKey, renderId: globalThis.crypto.randomUUID(), edit, withdraw };
  // J3 MGT-156-AC4/AC6: only look up the report already admitted by the edit view, never an arbitrary query id.
  const editTarget = view.state === "ready" && view.editEnabled === true && change && edit && errorKey !== "errors.reportConfirmed"
    ? view.ownPending?.find(r => r.id === edit) : undefined;
  const screenshots = view.state === "ready" && (report || Boolean(errorKey) || Boolean(editTarget))
    ? await screenshotsEnabledForOrg(session.orgId) : false;
  const existingScreenshot = screenshots && editTarget ? await screenshotListed(session, editTarget.id).catch(() => false) : false;
  const notice = landed?.state === "ok" ? <TenantLandingNotice session={session} landing={landed} line={Boolean(landed.context) && !own} /> : null;
  const owner = { userId: session.userId, orgId: session.orgId, leaseId };
  if (view.state === "ready" && await pageBrandV4(session.orgId)) return <>{notice}<TenantPayV4 view={view} locale={session.locale} company={company} brand={brand} owner={owner} mode={mode} action={action} change={change}
    screenshots={screenshots} existingScreenshot={existingScreenshot} anchorMonth={anchor} endedLine={endedLine} place={place} openFirst={openFirst} /></>;
  return <>{notice}<TenantPayState view={view} locale={session.locale} place={place} company={company} brand={brand} owner={owner} mode={mode} action={action} change={change}
    screenshots={screenshots} existingScreenshot={existingScreenshot}
    legacy={view.state === "off" ? await legacy() : null} anchorMonth={anchor} endedLine={endedLine} openFirst={openFirst} /></>;
}

export function TenantPayV3Route(props: Props) {
  return <Suspense fallback={<TenantPayLoading />}><TenantPayBody {...props} /></Suspense>;
}
