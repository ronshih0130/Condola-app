"use client";

import React, { startTransition, useActionState, useCallback, useState, type FormEvent } from "react";
import { signupV3Copy as c } from "@/i18n/lanes/brand-v3-signup";
import { TERMS_CHANGED } from "@/lib/shown-terms";
import { actionSetSignupPassword } from "@/server/signup-actions";
import { LegalConsentCheckbox } from "@/components/consent-check";
import { useT } from "@/components/locale";
import { PasswordFields } from "@/components/password-field";
import { useShownTerms } from "@/components/shown-terms";

export type SignupPasswordLink = { token?: string; tokenHash?: string; type?: "signup" | "email" };

/** MGT-159: the confirmation comes from another browser than the sign-up. `link`: the mail's link, used only when the form is in order. */
export function SignupPasswordForm({ shown, link = {}, error: opened, v3 }: { shown: string; link?: SignupPasswordLink; error?: string; v3: boolean }) {
  const t = useT();
  const [agreed, setAgreed] = useState(false);
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const terms = useShownTerms(shown, useCallback(() => setAgreed(false), []));
  const [error, action, pending] = useActionState(
    async (previous: string, form: FormData) => await terms.send(() => actionSetSignupPassword(previous, form)) ?? "",
    opened && opened !== TERMS_CHANGED ? opened : "",
  );
  // Not as the form's own action: React would reset the form after an answer, and the tick with it.
  const send = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    const form = new FormData(event.currentTarget);
    startTransition(() => action(form));
  };
  const weak = error === "weak" ? (v3 ? c.passwordWeak : t("i_pw_weak")) : error === "common" ? (v3 ? c.passwordCommon : t("i_pw_common")) : "";
  const mismatch = error === "mismatch" ? (v3 ? c.passwordMismatch : t("i_pw_mismatch")) : "";
  const failed = error === "save" ? (v3 ? c.saveFailed : t("i_generic")) : "";
  return (
    <form ref={terms.ref} onSubmit={send} className="col" data-testid="signup-password-form">
      {link.tokenHash ? <><input type="hidden" name="token_hash" value={link.tokenHash} /><input type="hidden" name="type" value={link.type ?? "signup"} /></>
        : link.token ? <input type="hidden" name="token" value={link.token} /> : null}
      <p data-testid="signup-password-intro">{v3 ? c.newPasswordIntro : t("i_signup_password_intro")}</p>
      {failed ? <p className={v3 ? undefined : "alert bad"} role="alert">{failed}</p> : null}
      {v3 ? (
        <>
          <div className="signup-v3-field">
            <label>{c.newPassword}<input name="password" type="password" autoComplete="new-password" required value={password} onChange={(event) => setPassword(event.target.value)}
              aria-invalid={weak ? true : undefined} aria-describedby="signup-password-note" data-testid="new-password" /></label>
            <p id="signup-password-note" className={weak ? undefined : "hint"} role={weak ? "alert" : undefined}>{weak || c.passwordHelp}</p>
          </div>
          <div className="signup-v3-field">
            <label>{c.confirmPassword}<input name="confirm" type="password" autoComplete="new-password" required value={confirm} onChange={(event) => setConfirm(event.target.value)}
              aria-invalid={mismatch ? true : undefined} aria-describedby={mismatch ? "signup-confirm-note" : undefined} data-testid="password-confirm" /></label>
            {mismatch ? <p id="signup-confirm-note" role="alert">{mismatch}</p> : null}
          </div>
        </>
      ) : (
        <>
          {weak || mismatch ? <div className="alert bad" role="alert">{weak || mismatch}</div> : null}
          <PasswordFields />
        </>
      )}
      <LegalConsentCheckbox shown={terms.shown} changed={terms.refusal?.change ?? (opened === TERMS_CHANGED || terms.reopened ? "unknown" : undefined)}
        variant="service" checked={agreed} onChange={setAgreed} showError={error === "consent" && !agreed}
        labelTestId="signup-consent-label" inputTestId="signup-consent" termsTestId="signup-terms" privacyTestId="signup-privacy" errorTestId="signup-consent-error" />
      <button type="submit" className="btn pri" data-testid="signup-password-submit" disabled={pending || !agreed}>{v3 ? c.passwordSave : t("i_signup_password_save")}</button>
    </form>
  );
}
