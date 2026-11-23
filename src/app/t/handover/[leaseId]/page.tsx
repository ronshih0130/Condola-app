import { notFound } from "next/navigation";
import { HandoverPage } from "@/components/handover-page";
import { admitTenantHandover, TenantHandoverV3Route } from "@/components/v3/tenant/handover-route";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { requireCurrentConsent } from "@/server/consent-gate";
import { getSession } from "@/server/session";

export const dynamic = "force-dynamic";
export default async function Page({ params, searchParams }: { params: Promise<{ leaseId: string }>; searchParams?: Promise<{ phase?: string | string[] }> }) {
  await requireCurrentConsent(undefined, "page");
  const session = await getSession(); if (session.kind !== "tenant") notFound();
  // B-114 (TEN-58; OQ-107, REVIEW-CHECKLIST 13): the flag is read right after consent and session, before any data read.
  const v3 = await brandV3EnabledForOrg(session.orgId);
  const { leaseId } = await params;
  if (v3) {
    // TEN-58-AC7 (amended): another lease → 404 before anything streams. TEN-58-AC10: `phase` picks the page.
    await admitTenantHandover(session, leaseId);
    return <TenantHandoverV3Route session={session} leaseId={leaseId} phase={(await searchParams)?.phase} />;
  }
  try { return await HandoverPage({ session, leaseId }); } catch { notFound(); }
}
