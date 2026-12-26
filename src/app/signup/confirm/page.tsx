import { brandV3SignupEnabled } from "@/server/signup-admission";
import { ConfirmV3 } from "@/components/v3/signup/confirm";
import type { Metadata } from "next";
import { makeT } from "@/i18n";
import { AuthBrand } from "@/components/brand";
import { brandV2Enabled } from "@/server/brand-v2";
import { ConfirmHash } from "@/components/confirm-token";
import { PendingSubmit } from "@/components/pending-submit";
import { actionConfirmSupabaseHash, actionConfirmToken, actionResendSignup } from "@/server/signup-actions";
import { signupProofOf } from "@/server/signup-browser";
import { signupVerifyType } from "@/server/signup-gotrue";
import { signupLinkAsksPassword } from "@/server/signup-proof";
import { shownTerms } from "@/server/shown-terms";
import { SignupPasswordForm } from "@/components/signup-password";
import { SignupShell } from "@/components/v3/signup/signup-shell";
import { signupV3Copy } from "@/i18n/lanes/brand-v3-signup";
import { cookies } from "next/headers";
import { requestPrefs } from "@/server/session";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const prefs = await requestPrefs();
  return { title: { absolute: makeT(prefs.locale)("i_login_title") } };
}

export default async function ConfirmPage({
  searchParams,
}: {
  searchParams: Promise<{ lane?: string; token?: string; expired?: string; token_hash?: string; type?: string; error?: string }>;
}) {
  const params = await searchParams;
  const link = params.expired === "1" ? {} : { token: params.token, tokenHash: params.token_hash, type: signupVerifyType(params.type) || "signup" as const };
  const password = await signupLinkAsksPassword(link, signupProofOf(await cookies())) ? await shownTerms() : null;
  const v3 = params.lane === "v3" || await brandV3SignupEnabled();
  if (v3 && password) return <SignupShell step={2} title={signupV3Copy.newPasswordTitle}><SignupPasswordForm shown={password} link={link} error={params.error} v3 /></SignupShell>;
  if (v3) return <ConfirmV3 token={params.token} tokenHash={params.token_hash} type={signupVerifyType(params.type) || "signup"} expired={params.expired === "1"} />;
  const prefs = await requestPrefs();
  const t = makeT(prefs.locale);
  const token = params.token || "";
  const tokenHash = params.token_hash || "";
  const verifyType = signupVerifyType(params.type);
  const expired = params.expired === "1";
  return (
    <div className="auth-wrap">
      <AuthBrand name={t("i_brand")} v2={brandV2Enabled()} />
      <div className="card pad">
        {password ? (
          <>
            <h1>{t("i_reset_title")}</h1>
            <SignupPasswordForm shown={password} link={link} error={params.error} v3={false} />
          </>
        ) : tokenHash && verifyType && !expired ? (
          <>
            <h1>{t("i_signup_confirm_email")}</h1>
            <p data-testid="confirm-hint">{t("i_signup_confirm_hint")}</p>
            <form action={actionConfirmSupabaseHash} className="col">
              <input type="hidden" name="token_hash" value={tokenHash} />
              <input type="hidden" name="type" value={verifyType} />
              <PendingSubmit
                className="btn pri"
                idle={t("i_signup_confirm_email")}
                pending={t("i_signup_confirming")}
                testId="signup-confirm-submit"
              />
            </form>
            <ConfirmHash />
          </>
        ) : token && !expired ? (
          <>
            <h1>{t("i_signup_confirm_email")}</h1>
            <p data-testid="confirm-hint">{t("i_signup_confirm_hint")}</p>
            <form action={actionConfirmToken} className="col">
              <input type="hidden" name="token" value={token} />
              <PendingSubmit
                className="btn pri"
                idle={t("i_signup_confirm_email")}
                pending={t("i_signup_confirming")}
                testId="signup-confirm-submit"
              />
            </form>
            <ConfirmHash />
          </>
        ) : (
          <>
            <ConfirmHash />
            {expired ? null : <p data-testid="confirm-pending">{t("i_signup_confirming")}</p>}
            <h1>{t("i_signup_expired")}</h1>
            <div className="alert warn" data-testid="signup-expired">
              {t("i_signup_expired")}
            </div>
            <form action={actionResendSignup} className="col" style={{ marginTop: 16 }}>
              <p data-testid="signup-expired-next">{t("i_signup_expired_next")}</p>
              <div className="fg">
                <label className="f">{t("i_email_label")}</label>
                <input className="inp" name="email" type="email" required data-testid="expired-email" />
              </div>
              <PendingSubmit className="btn pri" idle={t("i_signup_resend")} pending={t("i_signup_sending")} testId="signup-resend" />
              <p className="small"><a href="/login">{t("i_sign_in")}</a></p>
            </form>
          </>
        )}
      </div>
    </div>
  );
}
