import { notFound } from "next/navigation";
import { OwnerGroupsV4 } from "@/components/v4/owner-groups";
import { addGroupOwner, keepGroupOwner, settleGroupStop, startOwnerGroup, stopOwnerGroup } from "@/server/owner-group-setup-actions";
import { staffLine } from "@/server/line/staff-connect";
import { mayOwnerGroups, ownerGroupPage } from "@/server/owner-group-setup";
import { pageBrandV4 } from "@/server/brand-v4";
import { withPageFlagGate } from "@/server/page-flag-gate";

export const dynamic = "force-dynamic";

type Query = { start?: string | string[] };

/**
 * 設定 › 屋主群組 (PLT-60, PLT-82). Admin and manager of a live company on 4.0 with owner_group on; for other staff the address doesn't exist.
 * With a link they read the words of a link that doesn't work (PLT-82-AC14), whatever the reason. With the switch off it still opens for a company that has groups, so that they can be stopped.
 */
export default withPageFlagGate({
  flagKey: "owner_group",
  flag: async session => session.kind === "staff",
}, async (props: { searchParams: Promise<Query> }, session) => {
  const { start } = await props.searchParams, token = start === undefined ? null : typeof start === "string" ? start : "";
  const page = mayOwnerGroups(session) ? await ownerGroupPage(session, token) : null;
  if (!page && (token === null || !await pageBrandV4(session.orgId))) notFound();
  const line = page?.on && token === null ? await staffLine(session) : null;
  return <OwnerGroupsV4 key={`${session.orgId} ${token}`} locale={session.locale} org={session.orgId} page={page} token={token} linkLine={!!line?.open && !line.connected && !line.several} startGroup={startOwnerGroup} stopGroup={stopOwnerGroup} addOwner={addGroupOwner} keepOwner={keepGroupOwner} settleStop={settleGroupStop} />;
});
