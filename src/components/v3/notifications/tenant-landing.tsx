import React from "react";
import type { Session } from "../../../server/types";
import { ownerPrivacy } from "../../../server/auth";
import { guardEffectiveSession } from "../../../server/b017-custom-role-governance";
import { tenantLeases } from "../../../server/queries";
import { tenantPaymentHistory } from "../../../server/tenant-payment-history";
import { isUuid } from "../../../server/repair-rules";
import { readNotificationContext, type NotificationContext } from "../../../lib/notification-context";
import { LeaseSwitchedToast, NotificationContextLine, NotificationDeniedV3, NotificationStyles } from "./notifications";

/**
 * B-064 tenant notification landings (r5 §5.2), called only by the v3 繳款 / 報修 routes and only with via=n.
 * Scope = the lease the notification is about (`lease`), applied explicitly: the tenant still holds it → that lease,
 * whatever the selection cookie picked (selectedLease's fallback never shows another lease); no longer held → N-DEEP.
 */
export type TenantLandingParams = Record<string, string | string[] | undefined>;
type LeaseRow = Awaited<ReturnType<typeof tenantLeases>>[number];
export type TenantLanding = { state: "ok"; leaseId: string; lease: LeaseRow | null; context: NotificationContext | null; params: TenantLandingParams }
  | { state: "denied"; page: React.ReactNode };

const one = (params: TenantLandingParams, key: string) => { const v = params[key]; return typeof v === "string" ? v : undefined; };

export async function tenantLanding(session: Session, params: TenantLandingParams, leaseId: string): Promise<TenantLanding> {
  const requested = one(params, "lease");
  const wanted = requested && isUuid(requested) ? requested.toLowerCase() : leaseId;
  const guarded = await guardEffectiveSession(session, null);
  const lease = (await tenantLeases(guarded)).find(row => row.lease_id === wanted) ?? null;
  if (!lease) {
    return { state: "denied", page: <><NotificationStyles />
      <NotificationDeniedV3 locale={session.locale} party="t" company={(await ownerPrivacy(guarded.orgId)).name} homeHref="/t" /></> };
  }
  return { state: "ok", leaseId: lease.lease_id, lease, context: readNotificationContext(params), params };
}

/** TEN-50-AC6 toast and the PLT-43-AC8 line (only when `line`). */
export function TenantLandingNotice({ session, landing, line }: { session: Session; landing: Extract<TenantLanding, { state: "ok" }>; line: boolean }) {
  const { lease, context, params } = landing;
  const switched = one(params, "switched") === "1" && lease;
  if (!context && !switched) return null;
  const address = lease ? lease.address_display?.trim() || [lease.property_name, lease.unit_label, lease.room_label].filter(Boolean).join(" ") : "";
  return <><NotificationStyles />
    {switched ? <LeaseSwitchedToast locale={session.locale} address={address} /> : null}
    {line ? <NotificationContextLine context={context} locale={session.locale} now={new Date()} /> : null}
  </>;
}

/** The newest rejected report on this lease, for the 繳款 own-page check (redo shown for exactly that payment). */
export async function newestRejectedPayment(session: Session, leaseId: string): Promise<string | null> {
  const history = await tenantPaymentHistory(session, leaseId, { view: "current", turn: true });
  return history.state === "ready" ? history.reports.find(report => report.status === "rejected")?.id ?? null : null;
}
