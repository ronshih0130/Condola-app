import { redirect } from "next/navigation";
import { makeT } from "@/i18n";
import { AuthBrand } from "@/components/brand";
import { brandV2Enabled } from "@/server/brand-v2";
import { pageBrandV4 } from "@/server/brand-v4";
import { ConsentGateForm } from "@/components/consent-check";
import { GateV4 } from "@/components/v4/gate";
import { actionAcceptPortalConsent } from "@/server/consent-actions";
import { consentCoversCurrent, readConsent } from "@/server/consent";
import { consentNextPath } from "@/server/consent-gate";
import { roleHomeForSession } from "@/server/role-home-v3";
import { readSession, requestPrefs } from "@/server/session";
import { shownTerms } from "@/server/shown-terms";
import { InviteShellV3 } from "@/components/v3/invite/invite-shell";
import { inviteAcceptCopy } from "@/i18n/lanes/brand-v3-invite-accept";
import { inviteConsentBrand } from "@/server/invite-identity";

export const dynamic = "force-dynamic";

export default async function PortalConsentPage({ searchParams }: { searchParams: Promise<{ next?: string; error?: string; v?: string }> }) {
  const params = await searchParams;
  const session = await readSession();
  if (!session) redirect("/login");
  const next = consentNextPath(params.next || "", await roleHomeForSession(session));
  if (session.kind !== "owner" && session.kind !== "tenant") {
    redirect(`/consent?next=${encodeURIComponent(next)}`);
  }
  if (consentCoversCurrent(await readConsent(session.userId))) redirect(next);
  const prefs = await requestPrefs();
  const t = makeT(prefs.locale);
  const shown = await shownTerms();
  if (await pageBrandV4(session.orgId)) {
    return (
      <GateV4>
        <ConsentGateForm action={actionAcceptPortalConsent} shown={shown} variant="portal" next={next} error={params.error} titleKey="i_portal_consent_title" marker={params.v === "3" ? "3" : undefined} look="v4" />
      </GateV4>
    );
  }
  // B-005 S1 (PLT-56-AC7): arriving from the 3.0 invite page (v=3), today's consent form shows inside the 3.0 card
  // when the session's organization has brand_v3 ON. Without the marker nothing extra is read; enforcement is unchanged.
  const v3 = params.v === "3" ? await inviteConsentBrand(session.orgId) : null;
  if (v3) {
    const copy = inviteAcceptCopy(prefs.locale);
    return (
      <InviteShellV3 brand={copy.brand} context={copy.context.replaceAll("{company}", v3.firm)} title={copy.title.replaceAll("{company}", v3.firm)}>
        <div className="inv-v3-other">
          <ConsentGateForm action={actionAcceptPortalConsent} shown={shown} variant="portal" next={next} error={params.error} titleKey="i_portal_consent_title" marker="3" />
        </div>
      </InviteShellV3>
    );
  }
  return (
    <div className="auth-wrap">
      <AuthBrand name={t("i_brand")} v2={brandV2Enabled()} />
      <ConsentGateForm action={actionAcceptPortalConsent} shown={shown} variant="portal" next={next} error={params.error} titleKey="i_portal_consent_title" />
    </div>
  );
}
