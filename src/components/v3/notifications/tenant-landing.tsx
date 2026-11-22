import React from "react";
import type { Session } from "../../../server/types";
import { ownerPrivacy } from "../../../server/auth";
import { guardEffectiveSession } from "../../../server/b017-custom-role-governance";
import { tenantPaymentHistory } from "../../../server/tenant-payment-history";
import { tenantPayView } from "../../../server/b090-tenant-pay";
import { isUuid } from "../../../server/repair-rules";
import { fromNotification, readNotificationContext, type NotificationContext } from "../../../lib/notification-context";
import { LeaseSwitchedToast, NotificationContextLine, NotificationDeniedV3, NotificationStyles } from "./notifications";

type Params = Record<string, string | string[] | undefined>;
type Lease = { lease_id: string; address_display: string | null; property_name: string; unit_label: string; room_label: string | null } | null;

/** The lease a tenant notification landing is about (`lease`), only when it came from a notification. */
export function requestedLease(params: Params): string | undefined {
  const lease = typeof params.lease === "string" ? params.lease : undefined;
  return fromNotification(params) && lease && isUuid(lease) ? lease.toLowerCase() : undefined;
}

/** r5 §5.2 step 1: the tenant no longer holds the lease the notification is about → N-DEEP (real permission loss). */
export async function tenantLandingDenied(session: Session, params: Params, lease: Lease): Promise<React.ReactNode | null> {
  const requested = requestedLease(params);
  if (!requested || lease?.lease_id === requested) return null;
  const guarded = await guardEffectiveSession(session, null);
  return <><NotificationStyles /><NotificationDeniedV3 locale={session.locale} party="t" company={(await ownerPrivacy(guarded.orgId)).name} homeHref="/t" /></>;
}

/** TEN-50-AC6 toast and the PLT-43-AC8 line (only when `line`). */
export function TenantLandingNotice({ session, params, lease, line }: { session: Session; params: Params; lease: Lease; line: boolean }) {
  const context = readNotificationContext(params);
  const switched = fromNotification(params) && params.switched === "1" && lease;
  if (!context && !switched) return null;
  const address = lease ? lease.address_display?.trim() || [lease.property_name, lease.unit_label, lease.room_label].filter(Boolean).join(" ") : "";
  return <><NotificationStyles />
    {switched ? <LeaseSwitchedToast locale={session.locale} address={address} /> : null}
    {line ? <NotificationContextLine context={context} locale={session.locale} now={new Date()} /> : null}
  </>;
}

/**
 * 繳款 landing (r5 §5.2): only a `payment_rejected` row whose payment is still the newest rejected report with a
 * redo is its own page (no line); every other payment or rent row is the PLT-43-AC8 parent (繳款 + line).
 */
export async function tenantPayOwnItem(session: Session, params: Params, leaseId: string, context: NotificationContext | null): Promise<boolean> {
  const payment = typeof params.payment === "string" && isUuid(params.payment) ? params.payment.toLowerCase() : null;
  if (!context || context.kind !== "payment_rejected" || !payment) return false;
  const history = await tenantPaymentHistory(session, leaseId, { view: "current", turn: true });
  if (history.state !== "ready") return false;
  const newest = history.reports.find(report => report.status === "rejected");
  if (!newest || newest.id !== payment) return false;
  const view = await tenantPayView(session, leaseId);
  return view.state === "ready" && view.redo !== null;
}
