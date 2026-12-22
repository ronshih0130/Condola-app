import { cookieName } from "@/lib/cookie-names";
import { cookies } from "next/headers";
import { VendorWorkbenchScreen, vendorWorkbenchRoute } from "@/components/v3/vendor/workbench-page";
import { NotificationContextLine, NotificationDeniedV3, NotificationStyles } from "@/components/v3/notifications/notifications";
import { fromNotification, readNotificationContext } from "@/lib/notification-context";
import { SESSION_COOKIE } from "@/server/auth";
import { vendorJobLinked } from "@/server/vendor-notification-access";
import { requestPrefs } from "@/server/session";

export const dynamic = "force-dynamic";

/** B-063 V-JOBS (工單). Exists only while the workbench is open; OFF is a 404. */
export default async function VendorJobsPage(props: { searchParams?: Promise<Record<string, string | string[] | undefined>> }) {
  const { locale } = await requestPrefs();
  const route = await vendorWorkbenchRoute(locale);
  if ("page" in route) return route.page;
  // B-064 PLT-43-AC8 (via=n only): the parent of a linked job neither list shows; the job no longer held → N-DEEP.
  const query = (await props.searchParams) ?? {};
  if (fromNotification(query)) {
    const job = typeof query.job === "string" ? query.job : "";
    const credential = (await cookies()).get(cookieName(SESSION_COOKIE))?.value ?? "";
    const linked = Boolean(job && credential) && await vendorJobLinked(credential, route.scope.orgId, job).catch(() => false);
    const notice = <><NotificationStyles />{linked
      ? <NotificationContextLine context={readNotificationContext(query)} locale={locale} now={new Date()} />
      : <NotificationDeniedV3 locale={locale} party="v" company={route.scope.company} homeHref="/vendor-account" />}</>;
    return <VendorWorkbenchScreen scope={route.scope} screen="jobs" locale={locale} notice={notice} hideContent={!linked} />;
  }
  return <VendorWorkbenchScreen scope={route.scope} screen="jobs" locale={locale} />;
}
