import { makeT, type Locale } from "@/i18n";
import { brandV4LoginCopy } from "@/i18n/lanes/brand-v4-login";
import { passwordOtherDevicesCopy } from "@/i18n/lanes/password-other-devices";
import { lineTenantCopy } from "@/i18n/line-tenant";
import { AuthHashForward } from "@/components/auth-hash";
import { PendingSubmit } from "@/components/pending-submit";
import { GateV4 } from "./gate";
import { EmailFieldV4, LoginEntryV4 } from "./login-entry";

type Action = (formData: FormData) => void | Promise<void>;

/** Brand 4.0 /login, first step only (kit.html 「登入與同意條款的外框」). Same fields, actions and messages as 3.0. */
export function LoginV4({ locale, line, demoLine, next, footer, params, errorKey, signIn, lineLogin, resend }: {
  locale: Locale;
  line: string | null;
  /** Demo mode only: today's demo button, shown while there is no live LINE link. */
  demoLine: boolean;
  next: string;
  footer: { text: string; demo: boolean };
  params: { error?: string; reset?: string; demoReset?: string; email?: string };
  errorKey: string;
  signIn: Action; lineLogin: Action; resend: Action;
}) {
  const t = makeT(locale), lineCopy = lineTenantCopy(locale), c = brandV4LoginCopy(locale);
  const fromLine = params.error === "line-invite" || params.error === "line-incomplete";
  const message = params.error === "wait" ? t("i_portal_invite_locked")
    : params.error === "line-invite" ? lineCopy.openInvite
      : params.error === "line-incomplete" ? lineCopy.incomplete : errorKey ? t(errorKey) : "";
  const error = message ? <p className="b4-err" role="alert" data-testid="login-error">{message}</p> : null;
  return (
    <GateV4>
      <AuthHashForward />
      {params.error === "unconfirmed" ? (
        <form className="b4-note warn b4-form" action={resend} data-testid="login-unconfirmed">
          <p>{t("i_login_unconfirmed")}</p>
          <input type="hidden" name="email" value={params.email || ""} />
          <PendingSubmit className="b4-btn" idle={t("i_signup_resend")} pending={t("i_signup_sending")} testId="login-resend" />
        </form>
      ) : null}
      <h1 className="b4-h1">{t("i_sign_in")}</h1>
      {params.demoReset === "1" ? <p className="b4-note" data-testid="reset-toast">{t("s_fe71059")}</p> : null}
      {fromLine ? error : null}
      <LoginEntryV4 line={line} startOpen={Boolean(params.error && !fromLine) || params.reset === "1" || params.reset === "devices"}
        copy={{ line: lineCopy.login, email: c.useEmail, or: c.or }}>
        <form className="b4-form" action={signIn}>
          {params.reset === "1" ? <p className="b4-note" role="status">{t("i_password_updated")}</p> : null}
          {params.reset === "devices" ? <p className="b4-note warn" role="status">{passwordOtherDevicesCopy(locale).login}</p> : null}
          {fromLine ? null : error}
          <input type="hidden" name="next" value={next} />
          <label className="b4-f">{c.email}<EmailFieldV4 keep={Boolean(params.error)} /></label>
          <label className="b4-f">{t("i_password")}
            <input className="b4-inp" name="password" type="password" data-testid="login-password" autoComplete="current-password" />
          </label>
          <label className="b4-ra"><input type="checkbox" name="remember" /> {t("i_remember")}</label>
          <button className="b4-btn pri wide" type="submit" data-testid="login-submit">{t("i_sign_in")}</button>
          {demoLine && !line ? (
            <div className="b4-acts" data-demo-line="true">
              <button className="b4-btn wide" type="submit" formAction={lineLogin} formNoValidate data-testid="line-login">LINE Login</button>
              <p className="b4-m b4-t" data-testid="line-demo-note">{t("i_line_demo")}</p>
            </div>
          ) : null}
        </form>
      </LoginEntryV4>
      <div>
        <a className="b4-lk" href="/forgot">{t("i_forgot")}</a>
        <p className="b4-m b4-t" data-testid="login-invite">{c.noAccount} <a className="b4-lk" href="/signup" data-testid="login-signup">{t("i_login_signup")}</a></p>
      </div>
      <p className="b4-m b4-t" data-testid="login-footer" {...(footer.demo ? { "data-demo-line": "true" } : {})}>{footer.text}</p>
    </GateV4>
  );
}
