import { LegacyPaymentsList } from "@/components/legacy-payments-list";
import { recordedStep } from "@/components/recorded-row";
import { PaymentListRouteV4 } from "@/components/v4/payment-list-route";
import { dailyOpsPayConfirmEnabledForOrg } from "@/server/b057-daily-ops-flags";
import { quietRejectAvailable } from "@/server/b169-reject";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { pageBrandV4 } from "@/server/brand-v4";
import { requireCurrentConsent } from "@/server/consent-gate";
import { paymentPanelLinks } from "@/server/payment-panel-links";
import { getSession } from "@/server/session";

export const dynamic = "force-dynamic";

export default async function PaymentsListPage({ searchParams }: { searchParams: Promise<{ error?: string; ask?: string; step?: string; done?: string; after?: string; before?: string; reverse?: string }> }) {
  await requireCurrentConsent(undefined, "page");
  const session = await getSession();
  const params = await searchParams;
  const v3 = await brandV3EnabledForOrg(session.orgId);
  const panel = v3 && await dailyOpsPayConfirmEnabledForOrg(session.orgId);
  if (panel && await pageBrandV4(session.orgId) && await quietRejectAvailable(session.orgId)) return <PaymentListRouteV4 session={session} params={params} />;
  return LegacyPaymentsList({ session, v3, error: params.error, returnTo: "/m/payments/list", recorded: recordedStep(params), sameSaved: params.done === "same",
    ...(panel ? { panelLinks: paymentPanelLinks } : {}) });
}
