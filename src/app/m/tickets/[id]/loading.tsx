import React from "react";
import { PageSkeleton, Skeleton } from "@/components/v3/kit/skeleton";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { readSession } from "@/server/session";

/** MGT-116-AC7 / G-LOAD. Use the same request-cached session and flag as the manager shell. */
export default async function TicketLoading() {
  const session = await readSession();
  if (session?.kind !== "staff" || !(await brandV3EnabledForOrg(session.orgId))) return null;
  return <PageSkeleton>
    <Skeleton delay={false} kind="line" width={60} />
    <Skeleton delay={false} kind="block" height={80} />
    <Skeleton delay={false} kind="rows" rows={3} columns={2} />
  </PageSkeleton>;
}
