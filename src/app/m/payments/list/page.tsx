import { LegacyPaymentsList } from "@/components/legacy-payments-list";
import { dailyOpsPayConfirmEnabledForOrg } from "@/server/b057-daily-ops-flags";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { requireCurrentConsent } from "@/server/consent-gate";
import { paymentPanelLinks } from "@/server/payment-panel-links";
import { getSession } from "@/server/session";

export const dynamic = "force-dynamic";

export default async function PaymentsListPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  const params = await searchParams;
  const v3 = await brandV3EnabledForOrg(session.orgId);
  return LegacyPaymentsList({ session, v3, error: params.error, returnTo: "/m/payments/list",
    ...(v3 && await dailyOpsPayConfirmEnabledForOrg(session.orgId) ? { panelLinks: paymentPanelLinks } : {}) });
}
