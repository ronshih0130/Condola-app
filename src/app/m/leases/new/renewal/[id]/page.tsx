import { RenewalWizardPage } from "@/components/v3/m/renewal/wizard";
import { renewalLane } from "@/server/b071-renewal-lane";
import { withPageFlagGate } from "@/server/page-flag-gate";

export const dynamic = "force-dynamic";

/** MGT-130-AC6 renewal adapter into the existing 新增租約 wizard. lease_renewal + brand_v3 lane only; OFF is a 404. */
export default withPageFlagGate({
  flagKey: "lease_renewal",
  flag: async session => (await renewalLane(session.orgId)) === "v3",
}, async ({ params }: { params: Promise<{ id: string }> }, session) => RenewalWizardPage({ session, params }));
