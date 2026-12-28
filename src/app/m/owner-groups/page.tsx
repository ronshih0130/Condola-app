import { notFound } from "next/navigation";
import { OwnerGroupsV4 } from "@/components/v4/owner-groups";
import { startOwnerGroup, stopOwnerGroup } from "@/server/owner-group-setup-actions";
import { mayOwnerGroups, ownerGroupPage } from "@/server/owner-group-setup";
import { withPageFlagGate } from "@/server/page-flag-gate";

export const dynamic = "force-dynamic";

type Query = { start?: string | string[] };

/**
 * 設定 › 屋主群組 (PLT-60). Admin and manager of a live company on 4.0 with owner_group on; for everybody else the address doesn't exist,
 * with or without a link. With the switch off it still opens for a company that has groups, so that they can be stopped.
 */
export default withPageFlagGate({
  flagKey: "owner_group",
  flag: async session => mayOwnerGroups(session),
}, async (props: { searchParams: Promise<Query> }, session) => {
  const { start } = await props.searchParams, token = start === undefined ? null : typeof start === "string" ? start : "";
  const page = await ownerGroupPage(session, token);
  if (!page) notFound();
  return <OwnerGroupsV4 key={`${session.orgId} ${token}`} locale={session.locale} org={session.orgId} page={page} token={token} startGroup={startOwnerGroup} stopGroup={stopOwnerGroup} />;
});
