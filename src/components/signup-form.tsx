"use client";

import { useCallback, useState } from "react";
import { TERMS_CHANGED } from "@/lib/shown-terms";
import { LegalConsentCheckbox } from "./consent-check";
import { PendingSubmit } from "./pending-submit";
import { useT } from "./locale";
import { useShownTerms } from "./shown-terms";
import { actionPreviewCode, actionStartSignup } from "@/server/signup-actions";

export function SignupForm({ shown, error, unitQr }: { shown: string; error?: string; unitQr?: string }) {
  const t = useT();
  const [code, setCode] = useState("");
  const [note, setNote] = useState("");
  const [bad, setBad] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [consentError, setConsentError] = useState(error === "consent");
  const untick = useCallback(() => {
    setAgreed(false);
    setConsentError(false);
  }, []);
  const terms = useShownTerms(shown, untick);
  return (
    <form
      ref={terms.ref}
      action={async (form) => { await terms.send(() => actionStartSignup(form)); }}
      className="col"
      onSubmit={(event) => {
        if (agreed) return;
        event.preventDefault();
        setConsentError(true);
      }}
    >
      {unitQr ? <input type="hidden" name="unitQrContinuation" value={unitQr} /> : null}
      {error === "duplicate" ? (
        <div className="alert bad" data-testid="signup-duplicate">
          <p>{t("i_signup_dup")}</p>
          <p>
            <a href="/login">{t("i_sign_in")}</a>
            {" · "}
            <a href="/forgot">{t("i_forgot")}</a>
          </p>
        </div>
      ) : error === "weak" ? (
        <div className="alert bad">{t("i_pw_weak")}</div>
      ) : error === "mismatch" ? (
        <div className="alert bad">{t("i_pw_mismatch")}</div>
      ) : error === "email" ? (
        <div className="alert bad">{t("i_email")}</div>
      ) : error === "consent" ? (
        <div className="alert bad" data-testid="signup-consent-error">{t("i_signup_consent_error")}</div>
      ) : error && error !== TERMS_CHANGED ? (
        <div className="alert bad">{t("i_required")}</div>
      ) : null}
      <div className="fg">
        <label className="f">{t("i_email_label")}</label>
        <input className="inp" name="email" type="email" autoComplete="email" required data-testid="signup-email" />
      </div>
      <div className="fg">
        <label className="f">{t("i_password")}</label>
        <input className="inp" name="password" type="password" autoComplete="new-password" required data-testid="signup-password" />
      </div>
      <div className="fg">
        <label className="f">{t("i_password_confirm")}</label>
        <input className="inp" name="confirm" type="password" autoComplete="new-password" required data-testid="signup-confirm" />
      </div>
      <div className="fg">
        <label className="f">{t("i_signup_code")}</label>
        <input
          className="inp"
          name="partnerCode"
          value={code}
          autoComplete="off"
          data-testid="signup-code"
          onChange={(event) => {
            setCode(event.target.value);
            setNote("");
            setBad(false);
          }}
        />
        <div className="hint">{t("i_signup_code_hint")}</div>
        <button
          className="btn sm"
          type="button"
          data-testid="signup-code-check"
          onClick={async () => {
            const preview = await actionPreviewCode(code);
            if (preview.state === "valid") {
              const years = preview.lockMonths % 12 === 0 ? preview.lockMonths / 12 : null;
              setBad(false);
              setNote(
                years == null
                  ? t("i_code_months", { n: preview.lockMonths, name: preview.partnerName, price: preview.standardPrice })
                  : t("i_signup_code_ok", { name: preview.partnerName, price: preview.standardPrice, years }),
              );
              return;
            }
            if (preview.state === "empty") {
              setBad(false);
              setNote("");
              return;
            }
            setBad(true);
            setNote(t("i_signup_code_bad"));
          }}
        >
          {t("i_signup_code_apply")}
        </button>
        {note ? (
          <p className={bad ? "small" : "small"} data-testid="signup-code-note" data-valid={bad ? "false" : "true"}>
            {note}
          </p>
        ) : null}
      </div>
      <LegalConsentCheckbox
        shown={terms.shown}
        changed={terms.refusal?.change ?? (error === TERMS_CHANGED ? "unknown" : undefined)}
        variant="service"
        checked={agreed}
        onChange={(value) => {
          setAgreed(value);
          if (value) setConsentError(false);
        }}
        showError={consentError && error !== "consent" || terms.reopened && !agreed}
        labelTestId="signup-consent-label"
        inputTestId="signup-consent"
        termsTestId="signup-terms"
        privacyTestId="signup-privacy"
        errorTestId="signup-consent-error"
      />
      <PendingSubmit className="btn pri block" idle={t("i_signup_submit")} pending={t("i_signup_submitting")} testId="signup-submit" disabled={!agreed} />
      <p className="small">
        <a href="/forgot">{t("i_forgot")}</a>
        {" · "}
        <a href="/login">{t("i_signup_have")}</a>
      </p>
    </form>
  );
}
