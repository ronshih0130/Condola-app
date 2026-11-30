import { BillsRoute } from "@/components/v3/m/money/bills-route";
import { billPreviewEnabledForOrg } from "@/server/b169-bills";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { withPageFlagGate } from "@/server/page-flag-gate";

export const dynamic = "force-dynamic";

/**
 * MGT-169 R1-BILL (帳單預覽 under the money area, rent only for the J3 pilot). Exists only under brand_v3 with billing_previews on;
 * OFF, or a failed flag lookup, is a 404 before params, permission or any data read (AGENTS §7). The 「產生」 button
 * also needs monthly_rent_posting (BillsBody); the roles are P-ADM and P-ACC (BillsRoute).
 */
export default withPageFlagGate({
  flagKey: "billing_previews",
  flag: async session => (await brandV3EnabledForOrg(session.orgId)) && (await billPreviewEnabledForOrg(session.orgId)),
}, async (props: { searchParams: Promise<{ month?: string; tried?: string; conflict?: string }> }, session) => {
  const query = await props.searchParams;
  return <BillsRoute session={session} month={typeof query.month === "string" ? query.month : undefined} tried={query.tried === "1"}
    conflict={typeof query.conflict === "string" ? query.conflict : undefined} />;
});
