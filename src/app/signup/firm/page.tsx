import { brandV3SignupEnabled, signupCohort, readOwnSignupAdmission } from "@/server/signup-admission";
import { firmContinuation } from "@/server/signup-v3-policy";
import { FirmV3 } from "@/components/v3/signup/firm";
import { SignupUnavailable } from "@/components/v3/signup/signup-shell";
import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { makeT } from "@/i18n";
import { AuthBrand } from "@/components/brand";
import { brandV2Enabled } from "@/server/brand-v2";
import { ConsentGateForm } from "@/components/consent-check";
import { FirmSteps } from "@/components/firm-steps";
import { actionAcceptReconsent } from "@/server/consent-actions";
import { consentCoversCurrent, readConsent } from "@/server/consent";
import { readSignupIdentity } from "@/server/signup";
import { cookies } from "next/headers";
import { resolveIdentity } from "@/server/identity";
import { readEnvChoice } from "@/server/org-scope";
import { PORTAL_ROLE_COOKIE } from "@/server/portal-role";
import { withClient } from "@/server/db";
import { requestPrefs } from "@/server/session";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const prefs = await requestPrefs();
  return { title: { absolute: makeT(prefs.locale)("i_login_title") } };
}

export default async function FirmPage({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  const params = await searchParams;
  const identity = await readSignupIdentity();
  if (!identity) redirect("/signup");
  if (!identity.confirmed) redirect(`/signup/verify?email=${encodeURIComponent(identity.email)}`);
  const prefs = await requestPrefs();
  const choice = await readEnvChoice();
  const jar = await cookies();
  const resolved = await withClient(client => resolveIdentity(client, identity.user_id, {
    preferredOrg: choice?.preferred ?? null, envCookie: choice?.environment ?? null,
    path: "/signup/firm", portalCookie: jar.get(PORTAL_ROLE_COOKIE)?.value ?? null, leaseId: prefs.leaseId,
  }));
  if (resolved) redirect(resolved.kind === "staff" ? "/m" : resolved.kind === "owner" ? "/o" : "/t");
  const cohort = await signupCohort(identity.user_id);
  if (identity.org_id) {
    if (cohort && (await readOwnSignupAdmission(identity.user_id))?.status === "pending") redirect("/signup/waiting");
    redirect("/m");
  }
  const continuation = firmContinuation(Boolean(cohort), await brandV3SignupEnabled());
  if (continuation === "start") redirect("/signup");
  if (continuation === "unavailable") return <SignupUnavailable />;
  const t = makeT(prefs.locale);
  if (!consentCoversCurrent(await readConsent(identity.user_id))) {
    return (
      <div className="auth-wrap">
        <AuthBrand name={t("i_brand")} v2={brandV2Enabled()} />
        <ConsentGateForm action={actionAcceptReconsent} variant="service" next="/signup/firm" error={params.error} titleKey="i_reconsent_title" />
      </div>
    );
  }
  if (continuation === "v3") return <FirmV3 partnerDocuments={await (await import("@/server/partner-consent")).signupPartnerDocuments(prefs.locale)} />;
  return (
    <div className="auth-wrap">
      <AuthBrand name={t("i_brand")} v2={brandV2Enabled()} />
      <div className="card pad">
        <FirmSteps partnerCode={identity.partner_code || ""} error={params.error} partnerDocuments={await (await import("@/server/partner-consent")).signupPartnerDocuments(prefs.locale)} />
      </div>
    </div>
  );
}
