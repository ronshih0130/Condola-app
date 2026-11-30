import { Suspense } from "react";
import { OwnerOverviewPage } from "@/components/v3/o/overview/page";
import { OwnerOverviewLoading } from "@/components/v3/owner/overview";
import { ownerHomeV1EnabledForOrg } from "@/server/b062-owner-overview";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { withPageFlagGate } from "@/server/page-flag-gate";

export const dynamic = "force-dynamic";

/**
 * B-062 / O-OVW (屋主・總覽, OWN-27). Exists only under brand_v3 with owner_home_v1 on (PENDING-RON PR-008 a); either
 * OFF, or a failed lookup, is a 404 before any read.
 * P-OWN-E only: the owner layout sends every other session to /m, and the readers admit owner sessions only
 * (OWN-26-AC10). searchParams (the B-064 notification context, OWN-29-AC6) are read only after the gate.
 */
export default withPageFlagGate({
  flagKey: "owner_home_v1",
  flag: async session => (await brandV3EnabledForOrg(session.orgId)) && (await ownerHomeV1EnabledForOrg(session.orgId)),
}, async ({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }, session) => <>
  {/* eslint-disable-next-line @next/next/no-css-tags -- ON-only stylesheet, scoped to html[data-brand-v3] */}
  <link rel="stylesheet" href="/brand/v3/owner-overview.css" />
  <Suspense fallback={<OwnerOverviewLoading />}>
    <OwnerOverviewPage session={session} params={(await searchParams) ?? {}} />
  </Suspense>
</>);
