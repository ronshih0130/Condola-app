import { redirect } from "next/navigation";
import { leaseOpenTarget } from "@/lib/lease-open";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { landingResponse } from "@/server/b064-notification-landing";
import { requireCurrentConsent } from "@/server/consent-gate";
import { logServerError } from "@/server/errors";
import { readSession } from "@/server/session";
import { tenantOwnLease } from "@/server/tenant-own-lease";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };

/**
 * TEN-64-AC7: a page can't set the picker's cookie, so a page that is about a lease in another of the tenant's companies
 * sends the reader through here. As in the picker, only the reader's own choice is written: the lease while it runs; for a
 * lease that has ended its company, without a chosen lease, so that 首頁 offers the running leases again.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const here = url.pathname + url.search;
  const current = await readSession();
  if (!current) redirect(`/login?${new URLSearchParams({ next: here })}`);
  const denied = await requireCurrentConsent(current, "api");
  if (denied) return landingResponse({ location: `/consent/portal?${new URLSearchParams({ next: here })}` }, headers);
  // The page that a notification you may no longer open uses: no home, no name, and the same for unknown ids.
  const noAccess = () => landingResponse({ location: "/t/notifications?denied=1" }, headers);
  const target = leaseOpenTarget(url.searchParams);
  if (!target) return noAccess();
  try {
    const session = await guardEffectiveSession(current, null);
    const lease = await tenantOwnLease(session, target.leaseId);
    if (!lease) return noAccess();
    // TEN-50-AC6: another lease than the selected one is said on the page a notification opens.
    if (!lease.ended && target.query.get("via") === "n" && session.leaseId && session.leaseId !== lease.leaseId) target.query.set("switched", "1");
    const query = target.query.toString();
    return landingResponse({ location: `${target.page}${query ? `?${query}` : ""}`, ...(lease.ended ? { orgCookie: lease.orgId, noLease: true } : { leaseCookie: lease.leaseId }) }, headers);
  } catch (error) {
    logServerError("tenant-lease.open", error);
    return landingResponse({ location: "/t/notifications?busy=1" }, headers);
  }
}
