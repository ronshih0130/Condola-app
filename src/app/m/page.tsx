import { TodayPage } from "@/components/v3/m/today/today";
import { UrgentItemsSection } from "@/components/v3/m/urgent/urgent-items";
import { todayFitsV4, TodayV4 } from "@/components/v4/today";
import { brandV3EnabledForOrg } from "@/server/brand-v3";
import { pageBrandV4 } from "@/server/brand-v4";
import { readTodayPage } from "@/server/today-page-load";
import { readTodayTurn } from "@/server/today-v3";
import { NotificationCenterEntry } from "@/components/notification-center-entry";
import { DashboardContent } from "@/components/dashboard-content";
import { requireCurrentConsent } from "@/server/consent-gate";
import { guardEffectiveSession } from "@/server/b017-custom-role-governance";
import { brandV2EnabledForOrg } from "@/server/brand-v2";
import { readSetupStep } from "@/server/onboarding-progress";
import { withLeaseTurns } from "@/lib/b3-today";
import { resolveEmptyCta } from "@/lib/empty-cta";
import { dashboard } from "@/server/queries";
import { getSession } from "@/server/session";

export const dynamic = "force-dynamic";
export default async function DashboardPage({ searchParams }: { searchParams: Promise<{ dupFirm?: string; code?: string }> }) {
  await requireCurrentConsent(undefined, "page");
  const session = await guardEffectiveSession(await getSession(), "dash.view");
  if (await brandV3EnabledForOrg(session.orgId)) {
    // B3A-TODAY-NUM interim rule: 未結餘額, 報修 and 出租 stay below the large number until their destination pages show them.
    const [{ turns, monthly, interim, failed, signings, leaseSteps, urgent }, setup, query] = await Promise.all([
      readTodayPage(session),
      session.role === "admin" || session.role === "manager" ? readTodayTurn(async () => ({ state: "ready" as const, setup: await readSetupStep(session) }), "setup") : undefined,
      searchParams,
    ]);
    const all = withLeaseTurns(turns, signings, leaseSteps), steps = setup?.state === "ready" ? setup.setup : undefined;
    const setupFailed = setup?.state === "unavailable" || signings.state === "unavailable" || leaseSteps.state === "unavailable";
    // Brand 4.0: the same answers, drawn in four groups. Setting up, and a 今天 that can't be read, stay on the 3.0 page.
    if (await pageBrandV4(session.orgId) && todayFitsV4(session, all, steps, setupFailed)) return <TodayV4 session={session} turns={all} monthly={monthly}
      monthlyFailed={failed?.monthly} unread={setupFailed} query={query} urgent={<UrgentItemsSection session={session} read={urgent} />} />;
    return <><UrgentItemsSection session={session} read={urgent} /><TodayPage session={session} turns={all} monthly={monthly} interim={interim} figuresFailed={failed} setup={steps} setupFailed={setupFailed} query={query} /></>;
  }
  const [v2, query, data, setup] = await Promise.all([
    brandV2EnabledForOrg(session.orgId), searchParams, dashboard(session), readSetupStep(session),
  ]);
  const cta = resolveEmptyCta({ page: "DASH", setup, can: key => setup.permissions.includes(key) });
  return <DashboardContent session={session} data={data} setup={setup} cta={cta} query={query} v2={v2}
    notificationEntry={<NotificationCenterEntry session={session} />} />;
}
