import { redirect } from "next/navigation";
import { ownerSigningMailPage, signingMailIds } from "@/lib/signing-mail";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { landingResponse } from "@/server/b064-notification-landing";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { requireCurrentConsent } from "@/server/consent-gate";
import { logServerError } from "@/server/errors";
import { readSession } from "@/server/session";
import { signingMailOwnerLease } from "@/server/signing-mail";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store", Vary: "Cookie" };

/**
 * OWN-37-AC1 (TEN-63-AC3 for an owner): a signing mail opens the signing it is about, also when another of the owner's
 * companies is open. A page can't set the remembered company, so the mail links here. The address carries the signing's
 * ids only, and nothing but the reader's own company choice is written.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const here = url.pathname + url.search;
  const current = await readSession();
  if (!current) redirect(`/login?${new URLSearchParams({ next: here })}`);
  const denied = await requireCurrentConsent(current, "api");
  if (denied) return landingResponse({ location: `/consent/portal?${new URLSearchParams({ next: here })}` }, headers);
  // The page that a notification you may no longer open uses: no home, no name, and the same for unknown ids.
  const noAccess = () => landingResponse({ location: "/o/notifications?denied=1" }, headers);
  const ids = signingMailIds(url.searchParams);
  if (!ids) return noAccess();
  try {
    const signing = await signingMailOwnerLease(await guardEffectiveSession(current, null), ids);
    if (!signing) return noAccess();
    // The reader may have another company open, so the signing's own company decides. OFF: today's page, nothing written.
    const v3 = await brandV3EnabledForOrg(signing.orgId);
    return landingResponse({ location: ownerSigningMailPage(signing.leaseId, ids), ...(v3 ? { orgCookie: signing.orgId } : {}) }, headers);
  } catch (error) {
    logServerError("signing-mail.open", error);
    return landingResponse({ location: "/o/notifications?busy=1" }, headers);
  }
}
