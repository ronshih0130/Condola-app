import { SESSION_COOKIE } from "@/server/auth";
import { ORG_COOKIE } from "@/server/org-scope";
import { cookieFrom } from "@/server/vendor-workbench";
import { vendorNotificationAccess } from "@/server/vendor-notification-access";
import { CenterBusyError, CenterDeniedError, centerVendorAccountOpen } from "@/server/notification-center";
import { landingResponse, readOpenForm, vendorLanding } from "@/server/b064-notification-landing";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer" };

/**
 * B-064 VEN-16-AC1: a signed-in vendor opens one notification. The narrow admission (vendorNotificationAccess:
 * account session, consent, organization, brand_v3, the vendor-account center gate) runs BEFORE the body is read;
 * anything but `on`, a cross-site request or a failed lookup is a bare 404: no body read, no gateway call, no
 * write, no audit. The job token is never read here; the landing is the B-063 row opener.
 */
export async function POST(request: Request) {
  if (request.headers.get("origin") !== new URL(request.url).origin) return new Response(null, { status: 404, headers });
  const access = await vendorNotificationAccess(cookieFrom(request, SESSION_COOKIE), cookieFrom(request, ORG_COOKIE));
  if (access.state !== "on") return new Response(null, { status: 404, headers });
  const recipientId = await readOpenForm(request);
  if (!recipientId) return new Response(null, { status: 400, headers });
  try {
    return landingResponse(vendorLanding(await centerVendorAccountOpen(access.credential, access.scope.orgId, recipientId)), headers);
  } catch (error) {
    if (error instanceof CenterBusyError) return new Response(null, { status: 303, headers: { ...headers, Location: "/vendor-account/notifications?busy=1" } });
    if (error instanceof CenterDeniedError) return landingResponse(vendorLanding(null), headers);
    throw error;
  }
}
