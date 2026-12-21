import { notFound, redirect } from "next/navigation";
import { DepositView } from "@/components/v3/deposit/deposit";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { readReceipts, receiptsEnabled } from "@/server/b011-receipts";
import { withPageFlagGate } from "@/server/page-flag-gate";
import { isUuid } from "@/server/repair-rules";
import { mgt180OldRoute } from "@/server/mgt180-old-routes";

export const dynamic = "force-dynamic";

/** MGT-110-AC7/8: flag-before-input, staff receipt gateway. */
export default withPageFlagGate({
  flagKey: "deposit_settlement",
  flag: async session => {
    try { return await brandV3EnabledForOrg(session.orgId) && await receiptsEnabled(session); }
    catch { return false; }
  },
}, async ({ params }: { params: Promise<{ id: string }> }, session) => {
  const result = await readReceipts(session, async () => (await params).id);
  if (result.status === "forbidden") redirect("/m/noperm?need=pay.record");
  if (["disabled", "not_found", "invalid"].includes(result.status)) notFound();
  const { id } = await params;
  if (!isUuid(id)) notFound();
  // MGT-180-AC2: under the 3.0 lease page this page is its 押金 tab.
  await mgt180OldRoute(session, id, "deposit");
  // eslint-disable-next-line @next/next/no-css-tags
  return <><link rel="stylesheet" href="/brand/v3/topup.css" />
    {/* eslint-disable-next-line @next/next/no-css-tags */}
    <link rel="stylesheet" href="/brand/v3/deposit.css" />
    <DepositView initial={result} leaseId={id} /></>;
});
