import { redirect } from "next/navigation";
import { PartnerConsentScreen } from "@/components/partner-consent-form";
import { GateV4 } from "@/components/v4/gate";
import { actionSignOut } from "@/server/auth-actions";
import { actionAcceptReconsent } from "@/server/consent-actions";
import { pageBrandV4 } from "@/server/brand-v4";
import { loadShellV3 } from "@/server/company-switches";
import { consentCoversCurrent } from "@/server/consent";
import { readPartnerState } from "@/server/partner-consent";
import { roleHome } from "@/server/perms";
import { getSession } from "@/server/session";

export const dynamic = "force-dynamic";

export default async function PartnerConsentPage({
  searchParams,
}: { searchParams: Promise<{ error?: string }> }) {
  const session = await getSession();
  if (session.kind !== "staff") redirect(roleHome(session.kind, session.role));
  if (!consentCoversCurrent(session.consent ?? null)) redirect("/consent?next=%2Fpartner-consent");
  const state = session.partnerConsent ?? await readPartnerState(session);
  if (!state.active || !state.required) redirect("/m");
  const params = await searchParams;
  const v4 = await pageBrandV4(session.orgId);
  const screen = (
    <PartnerConsentScreen
      locale={session.locale}
      documents={state.admin ? state.documents : []}
      admin={state.admin}
      name={session.name}
      action={actionAcceptReconsent}
      logout={actionSignOut}
      error={params.error}
      look={v4 ? "v4" : undefined}
      company={v4 && !state.admin ? (await loadShellV3(session)).firm.name : undefined}
    />
  );
  return v4 ? <GateV4>{screen}</GateV4> : screen;
}
