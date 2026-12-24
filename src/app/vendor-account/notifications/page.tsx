import React, { Suspense } from "react";
import { notFound } from "next/navigation";
import { VendorShellV3 } from "@/components/v3/vendor/workbench-shell";
import { NotificationDeniedV3, NotificationEmptyV3, NotificationErrorV3, NotificationListV3, NotificationLoadingV3, NotificationStyles } from "@/components/v3/notifications/notifications";
import { currentVendorNotificationAccess, type VendorNotificationScope } from "@/server/vendor-notification-access";
import { workbenchOpen } from "@/server/vendor-workbench";
import { CenterDeniedError, centerVendorAccountPage } from "@/server/notification-center";
import { isUuid } from "@/server/repair-rules";
import { requestPrefs } from "@/server/session";
import type { Locale } from "@/i18n";

import { NotificationPreferencesPanel } from "@/components/v3/notifications/preferences";

export const dynamic = "force-dynamic";

/**
 * B-064 N-VEN (VEN-16-AC1…AC5): the signed-in vendor's notification list. It exists only when the narrow admission
 * (vendorNotificationAccess: account session, consent, organization, brand_v3, the vendor-account center gate) is
 * on; anything else is a 404 with no business read. ?denied=1 is N-DEEP (a row this account may no longer open).
 */
export default async function VendorNotificationsPage({ searchParams }: { searchParams: Promise<{ cursor?: string; denied?: string; busy?: string }> }) {
  const access = await currentVendorNotificationAccess();
  if (access.state !== "on") notFound();
  const { locale } = await requestPrefs();
  const query = await searchParams;
  if (query.cursor && !isUuid(query.cursor)) notFound();
  const { scope } = access;
  const { open: workbench } = await workbenchOpen(scope.orgId);
  let body: React.ReactNode;
  if (query.denied === "1") body = <NotificationDeniedV3 locale={locale} party="v" company={scope.company} homeHref="/vendor-account" />;
  else if (query.busy === "1") body = <NotificationErrorV3 locale={locale} party="v" retryHref="/vendor-account/notifications" />;
  else body = <Suspense fallback={<NotificationLoadingV3 locale={locale} party="v" />}>
    <VendorNotificationsContent credential={access.credential} scope={scope} locale={locale} cursor={query.cursor} />
  </Suspense>;
  return <VendorShellV3 locale={locale} name={scope.name} company={scope.company} notifications workbench={workbench}>
    <NotificationStyles />{!query.denied && !query.busy && <NotificationPreferencesPanel key={scope.orgId} locale={locale} orgId={scope.orgId} persona="vendor" lineHref={`/v/liff?org=${encodeURIComponent(scope.orgId)}`} />}{body}
  </VendorShellV3>;
}

async function VendorNotificationsContent({ credential, scope, locale, cursor }: { credential: string; scope: VendorNotificationScope; locale: Locale; cursor?: string }) {
  let page;
  try { page = await centerVendorAccountPage(credential, scope.orgId, cursor); } catch (error) {
    if (error instanceof CenterDeniedError) notFound();
    return <NotificationErrorV3 locale={locale} party="v" retryHref="/vendor-account/notifications" />;
  }
  return <NotificationListV3 page={page} locale={locale} party="v" action="/vendor-account/notifications/open" now={new Date()}
    empty={<NotificationEmptyV3 locale={locale} party="v" />} />;
}
