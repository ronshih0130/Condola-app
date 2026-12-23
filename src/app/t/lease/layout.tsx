import type { ReactNode } from "react";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { requireCurrentConsent } from "@/server/consent-gate";
import { selectedLease } from "@/lib/tenant-lease";
import { getSession } from "@/server/session";
import { EsignDenied, EsignUnavailable, esignAvailableFor, esignEnabled } from "@/server/esign/access";
import { esignFlow } from "@/server/esign/flow";
import { EsignSection } from "@/components/esign-section";

export const dynamic = "force-dynamic";

export default async function TenantEsignLayout({ children }: { children: ReactNode }) {
  await requireCurrentConsent(undefined, "page");
  if (!esignEnabled()) return children;
  // The flag is read right after consent and session (REVIEW-CHECKLIST 13).
  const current = await getSession();
  const v3 = await brandV3EnabledForOrg(current.orgId);
  const { session, lease } = await selectedLease(current);
  if (!lease) return children;
  if (!(await esignAvailableFor(session))) return children;
  try {
    const view = await esignFlow.list(session, lease.lease_id);
    // On 3.0 the page itself shows its signings; without a legacy one this section is only a heading.
    if (v3 && !view.versions.length) return children;
    return <>{children}<EsignSection view={view} locale={session.locale} /></>;
  } catch (error) {
    if (error instanceof EsignDenied || error instanceof EsignUnavailable) return children;
    throw error;
  }
}
