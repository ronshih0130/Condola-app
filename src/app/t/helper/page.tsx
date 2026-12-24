import { notFound } from "next/navigation";
import { HelperExplainPage } from "@/components/v3/tenant/helper-explain";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { hasHelperGroup, helperTenantAudience } from "@/server/helper-report";
import { helperGroupTestEnabledForOrg } from "@/server/helper-group-flag";
import { withPageFlagGate } from "@/server/page-flag-gate";

export const dynamic = "force-dynamic";

/** 「小幫手可以幫你做什麼」 (staging test): explains only. Off staging, after the test, flag OFF, or no linked group of one's own: 404. */
export default withPageFlagGate({
  flagKey: "helper_group_test",
  flag: async session => {
    if (!helperTenantAudience(session)) return false;
    const admitted = await guardEffectiveSession(session, "tickets.update");
    return helperGroupTestEnabledForOrg(admitted.orgId);
  },
}, async (_props: object, session) => {
  if (!await hasHelperGroup(session)) notFound();
  return <HelperExplainPage locale={session.locale === "en" ? "en" : "zh-TW"} />;
});
