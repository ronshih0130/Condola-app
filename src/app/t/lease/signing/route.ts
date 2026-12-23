import { redirect } from "next/navigation";
import { signingMailIds, signingMailPage } from "@/lib/signing-mail";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { landingResponse } from "@/server/b064-notification-landing";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { requireCurrentConsent } from "@/server/consent-gate";
import { logServerError } from "@/server/errors";
import { readSession } from "@/server/session";
import { signingMailLease } from "@/server/signing-mail";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };

/**
 * TEN-63-AC3: a signing mail opens the lease it is about. A page can't set the picker's cookie, so the mail links here.
 * The address carries the signing's ids, never a lease id, and nothing but the reader's own lease choice is written.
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
  const ids = signingMailIds(url.searchParams);
  if (!ids) return noAccess();
  try {
    const signing = await signingMailLease(await guardEffectiveSession(current, null), ids);
    if (!signing) return noAccess();
    // The reader may have another company open, so the signing's own company decides. OFF: today's page, nothing written.
    const v3 = await brandV3EnabledForOrg(signing.orgId);
    return landingResponse({ location: signingMailPage(ids), ...(v3 ? { leaseCookie: signing.leaseId } : {}) }, headers);
  } catch (error) {
    logServerError("signing-mail.open", error);
    return landingResponse({ location: "/t/notifications?busy=1" }, headers);
  }
}
