import { notFound } from "next/navigation";
import { TopupPage } from "@/components/v3/topup/page";
import { sentSettlementHref } from "@/components/v3/topup/entry";
import { leaseOpenHref, openLeaseCompany } from "@/lib/lease-open";
import { selectedLease } from "@/lib/tenant-lease";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { requireCurrentConsent } from "@/server/consent-gate";
import { tenantLeases } from "@/server/queries";
import { isUuid } from "@/server/repair-rules";
import { getSession } from "@/server/session";

export const dynamic = "force-dynamic";

/**
 * TEN-48: the settlement of the lease the address names, else of the selected lease. A lease that has ended is never selected
 * and has no conversation; a running one has, and the way to it opens that lease. Read only. brand_v3 OFF is a 404.
 */
export default async function TenantSettlementPage({ searchParams }: { searchParams?: Promise<{ lease?: string | string[]; opened?: string | string[] }> }) {
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  if (session.kind !== "tenant" || !(await brandV3EnabledForOrg(session.orgId))) notFound();
  const params = await searchParams, named = params?.lease;
  if (named !== undefined && (typeof named !== "string" || !isUuid(named))) notFound();
  const lease = named ? (await tenantLeases(session)).find(item => item.lease_id === named) ?? null : (await selectedLease(session)).lease;
  const leaseId = named ?? lease?.lease_id;
  if (!leaseId) notFound();
  if (lease && !params?.opened) openLeaseCompany(session, lease, named ? sentSettlementHref(leaseId) : "/t/settlement");
  // eslint-disable-next-line @next/next/no-css-tags
  return <><link rel="stylesheet" href="/brand/v3/topup.css" /><TopupPage session={session} leaseId={leaseId} retryHref={sentSettlementHref(leaseId)}
    messagesHref={lease ? session.leaseId === leaseId ? "/t/messages" : leaseOpenHref(leaseId, "/t/messages") : undefined} /></>;
}
