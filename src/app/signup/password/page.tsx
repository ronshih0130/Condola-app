import type { Metadata } from "next";
import { makeT } from "@/i18n";
import { AuthBrand } from "@/components/brand";
import { SignupPasswordForm } from "@/components/signup-password";
import { SignupShell } from "@/components/v3/signup/signup-shell";
import { describeReset } from "@/server/auth";
import { brandV2Enabled } from "@/server/brand-v2";
import { requestPrefs } from "@/server/session";
import { shownTerms } from "@/server/shown-terms";
import { brandV3SignupEnabled } from "@/server/signup-admission";
import { signupTicketOf } from "@/server/signup-browser";
import { cookies } from "next/headers";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const prefs = await requestPrefs();
  return { title: { absolute: makeT(prefs.locale)("i_login_title") } };
}

/** MGT-159: the address is confirmed from another browser than the sign-up, so this one sets the password. */
export default async function SignupPasswordPage({ searchParams }: { searchParams: Promise<{ error?: string; expired?: string }> }) {
  const params = await searchParams;
  const t = makeT((await requestPrefs()).locale);
  const ticket = signupTicketOf(await cookies());
  const ready = params.expired !== "1" && ticket !== "" && await describeReset(ticket) === "ready";
  const v3 = await brandV3SignupEnabled();
  const body = ready ? (
    <SignupPasswordForm shown={await shownTerms()} error={params.error} v3={v3} />
  ) : (
    <>
      <div className="alert bad" data-testid="signup-password-expired">{t("i_reset_expired")}</div>
      <a className="btn pri block" href="/forgot">{t("i_reset_resend")}</a>
    </>
  );
  if (v3) return <SignupShell step={2} title={t("i_reset_title")}>{ready ? body : <div className="col" style={{ marginTop: 16 }}>{body}</div>}</SignupShell>;
  return (
    <div className="auth-wrap">
      <AuthBrand name={t("i_brand")} v2={brandV2Enabled()} />
      <div className="card pad">
        <h1>{t("i_reset_title")}</h1>
        {body}
      </div>
    </div>
  );
}
