import type { Metadata } from "next";
import { makeT } from "@/i18n";
import { AuthBrand } from "@/components/brand";
import { PasswordFields } from "@/components/password-field";
import { PendingSubmit } from "@/components/pending-submit";
import { SignupShell } from "@/components/v3/signup/signup-shell";
import { describeReset } from "@/server/auth";
import { brandV2Enabled } from "@/server/brand-v2";
import { requestPrefs } from "@/server/session";
import { actionSetSignupPassword } from "@/server/signup-actions";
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
  const error = params.error === "weak" ? t("i_pw_weak") : params.error === "mismatch" ? t("i_pw_mismatch") : "";
  const body = ready ? (
    <form action={actionSetSignupPassword} className="col">
      {error ? <div className="alert bad" role="alert">{error}</div> : null}
      <PasswordFields />
      <PendingSubmit className="btn pri" idle={t("i_reset_save")} pending={t("i_signup_confirming")} testId="signup-password-submit" />
    </form>
  ) : (
    <>
      <div className="alert bad" data-testid="signup-password-expired">{t("i_reset_expired")}</div>
      <a className="btn pri block" href="/forgot">{t("i_reset_resend")}</a>
    </>
  );
  if (await brandV3SignupEnabled()) return <SignupShell step={2} title={t("i_reset_title")}><div className="col" style={{ marginTop: 16 }}>{body}</div></SignupShell>;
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
