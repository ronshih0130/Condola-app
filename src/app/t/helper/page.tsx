import { notFound } from "next/navigation";
import { HelperConsentPage } from "@/components/v3/tenant/helper-consent";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { helperTenantAudience, readHelperConsent } from "@/server/helper-report";
import { helperGroupTestEnabledForOrg } from "@/server/helper-urgent";
import { withPageFlagGate } from "@/server/page-flag-gate";

export const dynamic = "force-dynamic";

/** PLT-69 「AI 如何協助你」 (staging test). Off staging, after the test, flag OFF, or no linked group of one's own: 404. */
export default withPageFlagGate({
  flagKey: "helper_group_test",
  flag: async session => {
    if (!helperTenantAudience(session)) return false;
    const admitted = await guardEffectiveSession(session, "tickets.update");
    return helperGroupTestEnabledForOrg(admitted.orgId);
  },
}, async (_props: object, session) => {
  const consent = await readHelperConsent(session);
  if (!consent) notFound();
  return <HelperConsentPage consent={consent} locale={session.locale} />;
});
