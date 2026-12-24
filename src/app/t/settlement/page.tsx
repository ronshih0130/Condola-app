import { notFound } from "next/navigation";
import { TopupPage } from "@/components/v3/topup/page";
import { sentSettlementHref } from "@/components/v3/topup/entry";
import { selectedLease } from "@/lib/tenant-lease";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { requireCurrentConsent } from "@/server/consent-gate";
import { isUuid } from "@/server/repair-rules";
import { getSession } from "@/server/session";

export const dynamic = "force-dynamic";

/**
 * TEN-48: the settlement of the selected lease, or of the lease the address names: one that has ended is never selected, and
 * has no conversation either. Read only. brand_v3 OFF is a 404.
 */
export default async function TenantSettlementPage({ searchParams }: { searchParams?: Promise<{ lease?: string | string[] }> }) {
  await requireCurrentConsent(undefined, "page");
  const current = await getSession();
  const named = (await searchParams)?.lease;
  const { session, lease } = typeof named === "string" && isUuid(named) ? { session: current, lease: null } : await selectedLease(current);
  const leaseId = lease?.lease_id ?? (typeof named === "string" && isUuid(named) ? named : null);
  if (session.kind !== "tenant" || !leaseId || !(await brandV3EnabledForOrg(session.orgId))) notFound();
  // eslint-disable-next-line @next/next/no-css-tags
  return <><link rel="stylesheet" href="/brand/v3/topup.css" /><TopupPage session={session} leaseId={leaseId} retryHref={lease ? "/t/settlement" : sentSettlementHref(leaseId)} messagesHref={lease ? "/t/messages" : undefined} /></>;
}
