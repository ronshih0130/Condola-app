import { cookieName } from "@/lib/cookie-names";
import { cookies } from "next/headers";
import { makeT } from "@/i18n";
import { AuthBrand } from "@/components/brand";
import { brandV2Enabled } from "@/server/brand-v2";
import { ClearResetFlash } from "@/components/clear-reset-flash";
import { actionForgot } from "@/server/auth-actions";
import { RESET_FLASH_COOKIE, resetFlashDisplay } from "@/server/reset-flash";
import { pageBrandV4 } from "@/server/brand-v4";
import { loginLineUrl } from "@/server/line/login-url";
import { ForgotV4 } from "@/components/v4/forgot";
import { readSession, requestPrefs } from "@/server/session";

export const dynamic = "force-dynamic";

export default async function ForgotPage() {
  const prefs = await requestPrefs();
  const t = makeT(prefs.locale);
  const jar = await cookies();
  const flash = resetFlashDisplay(jar.get(cookieName(RESET_FLASH_COOKIE))?.value);
  // PLT-81-AC11: for everybody, whatever was entered, while the sign-in page offers LINE.
  const showLine = await loginLineUrl() !== null;
  if (await pageBrandV4((await readSession())?.orgId)) return <ForgotV4 locale={prefs.locale} flash={flash} showLine={showLine} action={actionForgot} />;
  return (
    <div className="auth-wrap">
      <AuthBrand name={t("i_brand")} v2={brandV2Enabled()} />
      <form className="card pad" action={actionForgot}>
        <h1>{t("i_forgot")}</h1>
        {flash.sent ? (
          <>
            {flash.withheld ? (
              <div className="alert bad" data-testid="forgot-withheld">{t("i_test_mail_withheld")}</div>
            ) : flash.limited ? (
              <div className="alert bad" data-testid="forgot-limit">{t("i_test_mail_limit")}</div>
            ) : (
              <div className="alert info" data-testid="forgot-sent">
                {t("i_forgot_sent")}
              </div>
            )}
            {flash.clearCookie ? <ClearResetFlash /> : null}
          </>
        ) : (
          <>
            <p className="small">{t("i_forgot_sub")}</p>
            <div className="fg">
              <label className="f">{t("i_email_label")}</label>
              <input className="inp" name="email" type="email" placeholder="you@example.com" data-testid="forgot-email" />
            </div>
            <button className="btn pri block" type="submit">
              {t("i_send_reset")}
            </button>
          </>
        )}
        {showLine ? <p className="small" data-testid="forgot-line">{t("i_forgot_line")}</p> : null}
        <p className="small">
          <a href="/login">{t("i_sign_in")}</a>
        </p>
      </form>
    </div>
  );
}
