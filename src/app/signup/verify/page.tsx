import { VerifyV3 } from "@/components/v3/signup/verify";
import type { Metadata } from "next";
import React from "react";
import { makeT } from "@/i18n";
import { signupResendAcknowledgementText } from "@/i18n/signup-resend";
import { AuthBrand } from "@/components/brand";
import { brandV2Enabled } from "@/server/brand-v2";
import { PendingSubmit } from "@/components/pending-submit";
import { actionChangeSignupEmail, actionResendSignup } from "@/server/signup-actions";
import { testMailWithheld } from "@/server/mail";
import { requestPrefs } from "@/server/session";

export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  const prefs = await requestPrefs();
  return { title: { absolute: makeT(prefs.locale)("i_login_title") } };
}

export default async function VerifyPage({
  searchParams,
}: {
  searchParams: Promise<{ lane?: string; changed?: string; email?: string; dev?: string; resent?: string; error?: string; mail?: string; ack?: string }>;
}) {
  const params = await searchParams;
  const withheld = testMailWithheld(params.email || "", "signup_verification");
  if (params.lane === "v3") return <VerifyV3 withheld={withheld} email={params.email || ""} changed={params.changed === "1"} error={Boolean(params.error)} />;
  const prefs = await requestPrefs();
  const t = makeT(prefs.locale);
  const email = params.email || "";
  return (
    <div className="auth-wrap">
      <AuthBrand name={t("i_brand")} v2={brandV2Enabled()} />
      <div className="card pad">
        <ol className="steps" data-testid="signup-steps">
          <li className="on">1</li>
          <li className="on">2</li>
          <li>3</li>
          <li>4</li>
        </ol>
        <p className="small muted" data-testid="signup-step-label">{t("i_signup_step", { n: 2 })}</p>
        <h1>{t("i_signup_verify_title")}</h1>
        <p data-testid="verify-body">{withheld ? t("i_test_mail_withheld") : params.ack === "1" ? signupResendAcknowledgementText(prefs.locale) : t("i_signup_verify_body", { email })}</p>
        {!withheld && params.ack !== "1" && params.mail === "failed" ? (
          <div className="alert bad" data-testid="signup-mail-failed">{t("i_signup_mail_failed")}</div>
        ) : null}
        {params.ack !== "1" && params.mail === "wait" ? (
          <div className="alert warn" data-testid="signup-mail-wait">{t("i_signup_mail_wait")}</div>
        ) : null}
        {!withheld && params.ack !== "1" && params.resent === "1" && !params.mail ? <div className="alert ok">{t("i_signup_resent")}</div> : null}
        {params.error === "recipient" || params.error === "mail_limit" ? (
          <div className="alert bad" data-testid="signup-mail-refused">{t(params.error === "recipient" ? "i_test_mail_withheld" : "i_test_mail_limit")}</div>
        ) : null}
        {params.error === "duplicate" ? (
          <div className="alert bad" data-testid="signup-duplicate">
            <p>{t("i_signup_dup")}</p>
            <p>
              <a href="/login">{t("i_sign_in")}</a>
              {" · "}
              <a href="/forgot">{t("i_forgot")}</a>
            </p>
          </div>
        ) : null}
        {params.dev ? (
          <p>
            <a href={`/signup/confirm?token=${encodeURIComponent(params.dev)}`} data-testid="verify-dev-link">
              {t("i_signup_dev_link")}
            </a>
          </p>
        ) : null}
        <form action={actionResendSignup}>
          <input type="hidden" name="email" value={email} />
          <PendingSubmit className="btn" idle={t("i_signup_resend")} pending={t("i_signup_sending")} testId="signup-resend" />
        </form>
        <form action={actionChangeSignupEmail} className="col" style={{ marginTop: 16 }}>
          <h2 className="h3">{t("i_signup_change_email")}</h2>
          <input type="hidden" name="email" value={email} />
          <div className="fg">
            <label className="f">{t("i_email_label")}</label>
            <input className="inp" name="nextEmail" type="email" required data-testid="change-email" />
          </div>
          <div className="fg">
            <label className="f">{t("i_password")}</label>
            <input className="inp" name="password" type="password" required data-testid="change-password" />
          </div>
          <button className="btn" type="submit">
            {t("i_signup_change_email")}
          </button>
        </form>
        <p className="small">
          <a href="/login">{t("i_sign_in")}</a>
        </p>
      </div>
    </div>
  );
}
