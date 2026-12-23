"use client";

import { createContext, useContext, useState } from "react";
import Link from "@/components/link";
import { PendingSubmit } from "./pending-submit";
import { useT } from "./locale";

export type ConsentFieldControl = {
  required: boolean;
  agreed: boolean;
  setAgreed: (value: boolean) => void;
  showError: boolean;
};

export const ConsentFieldContext = createContext<ConsentFieldControl | null>(null);

export function LegalConsentCheckbox({
  variant,
  checked,
  onChange,
  showError,
  labelTestId,
  inputTestId,
  termsTestId,
  privacyTestId,
  errorTestId,
  errorKey,
  look,
}: {
  variant: "service" | "portal";
  checked?: boolean;
  onChange?: (checked: boolean) => void;
  showError?: boolean;
  labelTestId: string;
  inputTestId: string;
  termsTestId: string;
  privacyTestId: string;
  errorTestId: string;
  errorKey?: string;
  /** Brand 4.0 classes only; the tick, links and rules are the same. */
  look?: "v4";
}) {
  const t = useT();
  const control = useContext(ConsentFieldContext);
  const agreed = checked ?? control?.agreed ?? false;
  const setAgreed = onChange ?? control?.setAgreed;
  const error = showError ?? control?.showError ?? false;
  const lead = variant === "portal" ? "i_portal_consent_lead" : "i_signup_consent_lead";
  const terms = variant === "portal" ? "i_portal_consent_terms" : "i_signup_consent_terms";
  const and = variant === "portal" ? "i_portal_consent_and" : "i_signup_consent_and";
  const privacy = variant === "portal" ? "i_portal_consent_privacy" : "i_signup_consent_privacy";
  const message = errorKey || (variant === "portal" ? "i_portal_consent_error" : "i_signup_consent_error");
  return (
    <>
      <label className={look ? "b4-ck" : "radio"} data-testid={labelTestId}>
        <input
          type="checkbox"
          name="consent"
          value="on"
          checked={agreed}
          required
          data-testid={inputTestId}
          onChange={(event) => setAgreed?.(event.target.checked)}
        />
        <span>
          {t(lead)}
          <Link href="/terms" target="_blank" rel="noopener noreferrer" data-testid={termsTestId}>
            {t(terms)}
          </Link>
          {t(and)}
          <Link href="/privacy" target="_blank" rel="noopener noreferrer" data-testid={privacyTestId}>
            {t(privacy)}
          </Link>
        </span>
      </label>
      {error ? (
        <p className={look ? "b4-err" : "hint"} data-testid={errorTestId}>
          {t(message)}
        </p>
      ) : null}
    </>
  );
}

export function ConsentGateForm({
  action,
  variant,
  next,
  error,
  titleKey,
  marker,
  look,
}: {
  action: (formData: FormData) => void | Promise<void>;
  variant: "service" | "portal";
  next: string;
  error?: string;
  titleKey: string;
  /** B-005 S1: the 3.0 invite marker, posted back so a consent error keeps the 3.0 card. Absent → no field. */
  marker?: "3";
  /** Brand 4.0: its classes, and the error always sits under the tick. Absent → today's markup. */
  look?: "v4";
}) {
  const t = useT();
  const [agreed, setAgreed] = useState(false);
  const [consentError, setConsentError] = useState(error === "consent");
  const errorKey = variant === "portal" ? "i_portal_consent_error" : "i_reconsent_error";
  return (
    <form
      className={look ? "b4-form" : "card pad"}
      action={action}
      data-testid="consent-gate"
      onSubmit={(event) => {
        if (agreed) return;
        event.preventDefault();
        setConsentError(true);
      }}
    >
      <h1 className={look ? "b4-h1" : undefined}>{t(titleKey)}</h1>
      {error === "consent" && !look ? (
        <div className="alert bad" data-testid="consent-error">
          {t(errorKey)}
        </div>
      ) : null}
      <input type="hidden" name="next" value={next} />
      {marker ? <input type="hidden" name="v" value={marker} /> : null}
      <LegalConsentCheckbox
        variant={variant}
        checked={agreed}
        onChange={(value) => {
          setAgreed(value);
          if (value) setConsentError(false);
        }}
        showError={consentError && (Boolean(look) || error !== "consent")}
        labelTestId="consent-label"
        inputTestId="consent-check"
        termsTestId="consent-terms"
        privacyTestId="consent-privacy"
        errorTestId="consent-error"
        errorKey={errorKey}
        look={look}
      />
      <PendingSubmit className={look ? "b4-btn pri wide" : "btn pri block"} idle={t("i_continue")} pending={t("i_portal_working")} testId="consent-submit" disabled={!agreed} />
    </form>
  );
}
