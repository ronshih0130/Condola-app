"use client";

import { useCallback, useRef, useState } from "react";
import { TERMS_CHANGED } from "@/lib/shown-terms";
import type { PartnerTextRefusal } from "@/server/partner-consent";
import { useShownTerms } from "./shown-terms";
import { ImplicitSubmitSink, blockImplicitEnter } from "./form-enter";
import { offeredCountries } from "@/countries";
import { PendingSubmit } from "./pending-submit";
import { PhoneField } from "./phone-field";
import { useLocale, useT } from "./locale";
import { PartnerConsentFields } from "./partner-consent-form";
import { partnerConsentCopy } from "@/i18n/lanes/partner-consent";
import { partnerConsentReady } from "@/lib/partner-consent-ready";
import type { SelectedPartnerDocument } from "@/server/partner-consent-rules";
import { actionCreateFirm } from "@/server/signup-actions";

export function FirmSteps({ partnerCode, error, partnerDocuments: served }: { partnerCode: string; error?: string; partnerDocuments?: SelectedPartnerDocument[] | null }) {
  const t = useT();
  const locale = useLocale();
  const [partnerChecked, setPartnerChecked] = useState(false);
  const [partnerAuthority, setPartnerAuthority] = useState(false);
  const partnerCopy = partnerConsentCopy(locale);
  const terms = useShownTerms<PartnerTextRefusal>("", useCallback(() => {
    setPartnerChecked(false);
    setPartnerAuthority(false);
  }, []));
  const partnerDocuments = terms.current?.documents ?? served;
  const [step, setStep] = useState<3 | 4>(3);
  const [kind, setKind] = useState<"firm" | "self" | "">("");
  const [nameError, setNameError] = useState(false);
  const [contactError, setContactError] = useState(false);
  const [submitArmed, setSubmitReady] = useState(false);
  const submitReady = submitArmed && partnerDocuments !== null
    && !(Boolean(partnerDocuments?.length) && !partnerConsentReady(partnerChecked, partnerAuthority));
  const armSubmit = useRef<number | null>(null);

  function goDetails() {
    setSubmitReady(false);
    if (armSubmit.current) window.clearTimeout(armSubmit.current);
    armSubmit.current = window.setTimeout(() => setSubmitReady(true), 600);
    setStep(4);
  }

  return (
    <form
      ref={terms.ref}
      noValidate
      action={async (form) => { await terms.send(() => actionCreateFirm(form)); }}
      className="col"
      data-testid="firm-form"
      onKeyDownCapture={blockImplicitEnter}
      onSubmit={(event) => {
        const submitter = (event.nativeEvent as SubmitEvent).submitter;
        if (step !== 4 || !submitReady || !(submitter instanceof HTMLButtonElement) || submitter.dataset.testid !== "firm-submit") {
          event.preventDefault();
          return;
        }
        const data = new FormData(event.currentTarget);
        if (partnerDocuments === null || (partnerDocuments?.length
            && (data.get("partnerConsent") !== "on" || data.get("partnerAuthority") !== "on"))) {
          event.preventDefault();
          return;
        }
        const name = String(data.get("name") ?? "").trim();
        const contact = String(data.get("contactName") ?? "").trim();
        const needName = kind === "firm" && name === "";
        const needContact = contact === "" || contact.length > 200;
        setNameError(needName);
        setContactError(needContact);
        if (needName || needContact) event.preventDefault();
      }}
    >
      <ImplicitSubmitSink />
      <ol className="steps" data-testid="signup-steps">
        <li className="on">1</li>
        <li className="on">2</li>
        <li className={step >= 3 ? "on" : ""}>3</li>
        <li className={step >= 4 ? "on" : ""}>4</li>
      </ol>
      <p className="small muted" data-testid="signup-step-label">{t("i_signup_step", { n: step })}</p>
      <h1>{step === 3 ? t("i_signup_kind_title") : t("i_signup_firm_details")}</h1>
      {partnerDocuments === null ? <div className="alert bad" role="alert">{partnerCopy.unavailable}</div> : null}
      {error && error !== TERMS_CHANGED && !terms.refusal ? <div className="alert bad">{error === "contactName" ? t("i_step_incomplete", { field: t("i_signup_contact") }) : error === "consent" && partnerDocuments?.length ? partnerCopy.required : t("i_required")}</div> : null}
      <input type="hidden" name="kind" value={kind} />
      {step === 3 ? (
        <fieldset key="signup-kind" className="col" data-testid="signup-kind">
          <label className="radio">
            <input type="radio" name="kind-pick" checked={kind === "firm"} onChange={() => setKind("firm")} data-testid="kind-firm" />
            <span>{t("i_signup_kind_firm")}</span>
          </label>
          <label className="radio">
            <input type="radio" name="kind-pick" checked={kind === "self"} onChange={() => setKind("self")} data-testid="kind-self" />
            <span>
              {t("i_signup_kind_self")} <span className="small muted">({t("i_signup_kind_self_note")})</span>
            </span>
          </label>
          <button key="kind-next" className="btn pri" type="button" disabled={!kind} data-testid="kind-next" onClick={goDetails}>
            {t("i_continue")}
          </button>
        </fieldset>
      ) : (
        <div key="signup-details" ref={terms.later} className="col" data-testid="signup-details">
          <div className="fg">
            <label className="f">{t("i_signup_name_firm")}</label>
            <input
              className="inp"
              name="name"
              data-testid="firm-name"
              onChange={() => setNameError(false)}
            />
            <p className="hint" data-testid="firm-name-hint">{t("i_signup_name_hint")}</p>
            {nameError ? <p className="hint" data-testid="firm-name-error">{t("i_step_incomplete", { field: t("i_signup_name_firm") })}</p> : null}
          </div>
          <div className="fg">
            <label className="f">{t("i_country")}</label>
            <select className="inp" name="country" data-testid="firm-country" defaultValue="TW">
              {offeredCountries().map((country) => (
                <option key={country.code} value={country.code}>
                  {t(country.nameKey)}
                </option>
              ))}
            </select>
            <p className="hint">{t("i_country_hint")}</p>
          </div>
          <div className="fg">
            <label className="f">{t("i_signup_contact")}</label>
            <input className="inp" name="contactName" maxLength={200} data-testid="firm-contact" onChange={() => setContactError(false)} />
            {contactError ? <p className="hint" data-testid="firm-contact-error">{t("i_step_incomplete", { field: t("i_signup_contact") })}</p> : null}
          </div>
          <div className="fg">
            <label className="f">{t("i_signup_phone")}</label>
            <PhoneField name="phone" testId="firm-phone" callingCode="+886" />
          </div>
          <div className="fg">
            <label className="f">{t("i_signup_code")}</label>
            <input className="inp" name="partnerCode" defaultValue={partnerCode} data-testid="firm-code" />
          </div>
          <p className="small" data-testid="signup-admin-note">{t("i_signup_admin_note")}</p>
          {partnerDocuments?.length ? (
            <PartnerConsentFields changed={terms.refusal ? "privacy" : error === TERMS_CHANGED ? "unknown" : undefined} again={terms.reopened} locale={locale} documents={partnerDocuments} checked={partnerChecked} authority={partnerAuthority} onChange={setPartnerChecked} onAuthorityChange={setPartnerAuthority} />
          ) : null}
          <PendingSubmit className="btn pri" idle={t("i_signup_create")} pending={t("i_portal_working")} testId="firm-submit" disabled={!submitReady} />
        </div>
      )}
    </form>
  );
}
