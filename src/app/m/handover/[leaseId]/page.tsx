import { notFound } from "next/navigation";
import { HandoverPage } from "@/components/handover-page";
import { requireCurrentConsent } from "@/server/consent-gate";
import { getSession } from "@/server/session";
import { mgt180OldRoute } from "@/server/mgt180-old-routes";

export const dynamic = "force-dynamic";
export default async function Page({ params }: { params: Promise<{ leaseId: string }> }) {
  await requireCurrentConsent(undefined, "page");
  const session = await getSession(); if (session.kind !== "staff") notFound();
  const { leaseId } = await params;
  // MGT-180-AC2: under the 3.0 lease page this page is its 點交 tab.
  await mgt180OldRoute(session, leaseId, "handover");
  try { return await HandoverPage({ session, leaseId }); } catch { notFound(); }
}
