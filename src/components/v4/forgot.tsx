import { ClearResetFlash } from "@/components/clear-reset-flash";
import { PendingSubmit } from "@/components/pending-submit";
import { makeT, type Locale } from "@/i18n";
import { brandV4LoginCopy } from "@/i18n/lanes/brand-v4-login";
import { GateV4 } from "./gate";
import { PasswordFieldsV4 } from "./password";

type Action = (formData: FormData) => void | Promise<void>;

/** Drawings forgot, forgot-sent: the answer never says whether the Email has an account. */
export function ForgotV4({ locale, flash, showLine, action }: { locale: Locale; showLine: boolean; flash: { sent: boolean; withheld?: boolean; limited?: boolean; clearCookie?: boolean }; action: Action }) {
  const t = makeT(locale), c = brandV4LoginCopy(locale), stopped = flash.withheld || flash.limited;
  // PLT-81-AC11: for everybody, whatever was entered, while the sign-in page offers LINE.
  const line = showLine ? <p className="b4-help" data-testid="forgot-line">{t("i_forgot_line")}</p> : null;
  return <GateV4>
    {flash.sent ? <>
      <h1 className="b4-h1">{stopped ? t("i_forgot") : c.sentTitle}</h1>
      {stopped ? <p className="b4-err" role="alert" data-testid={flash.withheld ? "forgot-withheld" : "forgot-limit"}>{t(flash.withheld ? "i_test_mail_withheld" : "i_test_mail_limit")}</p>
        : <p role="status" data-testid="forgot-sent">{t("i_forgot_sent")}</p>}
      {line}
      {flash.clearCookie ? <ClearResetFlash /> : null}
      <div className="b4-row b4-gate-lks"><a className="b4-lk" href="/forgot">{t("i_reset_resend")}</a><a className="b4-lk" href="/login">{c.back}</a></div>
    </> : <form className="b4-form" action={action}>
      <h1 className="b4-h1">{t("i_forgot")}</h1>
      <p>{c.forgotSay}</p>
      <label className="b4-f">{c.email}<input className="b4-inp" name="email" type="email" autoComplete="username" data-testid="forgot-email" /></label>
      <PendingSubmit className="b4-btn pri wide" idle={t("i_send_reset")} pending={t("i_signup_sending")} />
      {line}
      <div className="b4-row b4-gate-lks"><a className="b4-lk" href="/login">{c.back}</a></div>
    </form>}
  </GateV4>;
}

/** Drawings reset, reset-dead. `fields` are the hidden values each reset address already sends. */
export function ResetV4({ locale, dead, error, fields, action }: { locale: Locale; dead: boolean; error: string; fields: Record<string, string>; action: Action }) {
  const t = makeT(locale), c = brandV4LoginCopy(locale);
  return <GateV4>
    <h1 className="b4-h1">{t("i_reset_title")}</h1>
    {dead ? <><p role="alert" data-testid="reset-expired">{t("i_reset_expired")}</p><a className="b4-btn pri wide" href="/forgot" data-testid="reset-resend">{c.again}</a></>
      : <form className="b4-form" action={action}>
        {error ? <p className="b4-err" role="alert">{error}</p> : null}
        {Object.entries(fields).map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />)}
        <PasswordFieldsV4 label={c.newPassword} help={c.passwordHelp} error={error} />
        <PendingSubmit className="b4-btn pri wide" idle={t("i_reset_save")} pending={t("i_reset_save")} testId="reset-submit" />
      </form>}
  </GateV4>;
}
