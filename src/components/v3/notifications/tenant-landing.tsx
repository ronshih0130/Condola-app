import React from "react";
import { redirect } from "next/navigation";
import { leaseOpenHref } from "../../../lib/lease-open";
import { endedLeaseHome } from "../../../lib/tenant-pay-home";
import { tenantOwnLease } from "../../../server/tenant-own-lease";
import { tenantEndedLeaseDetail } from "../../../server/tenant-lease-history";
import type { Session } from "../../../server/types";
import { ownerPrivacy } from "../../../server/auth";
import { guardEffectiveSession } from "../../../server/b017-custom-role-governance";
import { tenantLeases, tenantRepairs } from "../../../server/queries";
import { tenantPaymentHistory } from "../../../server/tenant-payment-history";
import { isUuid } from "../../../server/repair-rules";
import { notificationQuery, readNotificationContext, type NotificationContext } from "../../../lib/notification-context";
import { LeaseSwitchedToast, NotificationContextLine, NotificationDeniedV3, NotificationStyles } from "./notifications";

/**
 * B-064 tenant notification landings (r5 §5.2), called only by the v3 繳款 / 報修 routes and only with via=n.
 * Scope = the lease the notification is about (`lease`), applied explicitly: the tenant still holds it → that lease,
 * whatever the selection cookie picked (selectedLease's fallback never shows another lease); no longer held → N-DEEP.
 */
export type TenantLandingParams = Record<string, string | string[] | undefined>;
type LeaseRow = Awaited<ReturnType<typeof tenantLeases>>[number];
export type TenantLanding = { state: "ok"; leaseId: string; lease: LeaseRow | null; /** The tenant has more than one running lease. */ several: boolean; context: NotificationContext | null; params: TenantLandingParams }
  | { state: "denied"; page: React.ReactNode };

const one = (params: TenantLandingParams, key: string) => { const v = params[key]; return typeof v === "string" ? v : undefined; };

export async function tenantLanding(session: Session, params: TenantLandingParams, leaseId: string): Promise<TenantLanding> {
  const requested = one(params, "lease");
  const wanted = requested && isUuid(requested) ? requested.toLowerCase() : leaseId;
  const guarded = await guardEffectiveSession(session, null);
  const leases = await tenantLeases(guarded), lease = leases.find(row => row.lease_id === wanted) ?? null;
  if (!lease) {
    return { state: "denied", page: <><NotificationStyles />
      <NotificationDeniedV3 locale={session.locale} party="t" company={(await ownerPrivacy(guarded.orgId)).name} homeHref="/t" /></> };
  }
  return { state: "ok", leaseId: lease.lease_id, lease, several: leases.length > 1, context: readNotificationContext(params), params };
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
  // MGT-226: with a newer report that was already recorded, nobody has to report again.
  const newest = history.state === "ready" ? history.reports.find(report => report.status === "rejected" || report.status === "recorded") : undefined;
  return newest?.status === "rejected" ? newest.id : null;
}

/**
 * TEN-59-AC1: a payment link names its lease (the bell's, or a LINE message's without via=n). When that lease has ended,
 * its own page is the place, never 繳款 of another lease. A lease that is current, or not this tenant's, changes nothing.
 */
export async function endedLeasePaymentPath(session: Session, params: TenantLandingParams): Promise<string | null> {
  const requested = one(params, "lease");
  if (!requested || !isUuid(requested)) return null;
  const lease = requested.toLowerCase();
  if ((await tenantLeases(await guardEffectiveSession(session, null))).some(row => row.lease_id === lease)) return null;
  if ((await tenantEndedLeaseDetail(session, lease)).state !== "ready") return null;
  const context = notificationQuery(params);
  return `${endedLeaseHome(lease)}${context ? `?${context}` : ""}`;
}

/** Whoever rents several places has one of them open, or none yet. Is it another one than this? */
async function anotherIsOpen(session: Session, leaseId: string) {
  return leaseId !== session.leaseId && (await tenantLeases(await guardEffectiveSession(session, null))).length > 1;
}
/**
 * PLT-55 / G4: a LINE message about a visit names the repair only. When the repair is on another of the reader's running leases in
 * this company, that lease opens first, as in the picker. A repair that isn't the reader's changes nothing: the page as always.
 */
export async function openRepairLease(session: Session, id: unknown): Promise<void> {
  if (typeof id !== "string" || !isUuid(id)) return;
  const guarded = await guardEffectiveSession(session, null), leases = await tenantLeases(guarded);
  if (leases.length < 2) return;
  const here = leases.filter(lease => lease.org_id === guarded.orgId).map(lease => lease.lease_id);
  for (const lease of here.sort((a, b) => Number(b === session.leaseId) - Number(a === session.leaseId))) {
    if (!(await tenantRepairs(guarded, lease)).some(repair => repair.id === id.toLowerCase())) continue;
    if (lease !== session.leaseId) redirect(leaseOpenHref(lease, `/t/repair?id=${id.toLowerCase()}`));
    return;
  }
}

/**
 * Page entry for a tenant notification landing (Codex code r1): the notification's lease is resolved BEFORE the picker
 * fallback, so a lost lease is N-DEEP (never 「i_empty」 or a redirect to the lease chooser) and a held lease is shown
 * even with several leases and no picker cookie. `none`: not a notification landing; the page uses selectedLease.
 * `page: "pay"`: a payment link of an ended lease goes on to that lease's own page (TEN-59-AC1); one of the tenant's own leases
 * in another company opens that company first (TEN-64-AC7), since the page reads the open company only. So does another running lease
 * than the chosen one, when a LINE message names it (PLT-55 / G4); with via=n the page shows that lease itself.
 */
export async function tenantNotificationScope(session: Session, searchParams: Promise<TenantLandingParams>, page?: "pay"): Promise<
  { state: "none" } | { state: "ok"; lease: LeaseRow } | { state: "denied"; page: React.ReactNode }> {
  const params = await searchParams;
  const requested = one(params, "lease");
  if (page === "pay" && requested && isUuid(requested) && one(params, "opened") !== "1") {
    const own = await tenantOwnLease(session, requested);
    if (own && (own.orgId !== session.orgId || (!own.ended && one(params, "via") !== "n" && await anotherIsOpen(session, own.leaseId)))) redirect(leaseOpenHref(own.leaseId, `/t/pay?${new URLSearchParams(Object.entries(params).flatMap(([key, value]) => typeof value === "string" ? [[key, value]] : []))}`));
  }
  const ended = page === "pay" ? await endedLeasePaymentPath(session, params) : null;
  if (ended) redirect(ended);
  if (one(params, "via") !== "n" || !requested || !isUuid(requested)) return { state: "none" };
  const landed = await tenantLanding(session, params, requested.toLowerCase());
  if (landed.state === "denied") return landed;
  return landed.lease ? { state: "ok", lease: landed.lease } : { state: "none" };
}
