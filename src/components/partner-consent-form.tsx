"use client";

import React, { useCallback, useState } from "react";
import { makeT, type Locale } from "@/i18n";
import { brandV3OwnerStateCopy } from "@/i18n/lanes/brand-v3";
import { brandV4ConsentCopy } from "@/i18n/lanes/brand-v4-consent";
import { partnerConsentCopy } from "@/i18n/lanes/partner-consent";
import type { SelectedPartnerDocument } from "@/server/partner-consent-rules";
import { PendingSubmit } from "./pending-submit";
import { partnerConsentReady } from "@/lib/partner-consent-ready";
import { SHOWN_PRIVACY_FIELD, TERMS_CHANGED, type TermsRefusal } from "@/lib/shown-terms";
import type { PartnerTextRefusal } from "@/server/partner-consent";
import { TermsSentence, useShownTerms } from "./shown-terms";

type FieldsProps = {
  locale: Locale;
  documents: readonly SelectedPartnerDocument[];
  checked: boolean;
  authority: boolean;
  /** The last submit saved nothing: the text is another one now, or the form didn't name it. */
  changed?: "privacy" | "unknown";
  onChange(value: boolean): void;
  onAuthorityChange(value: boolean): void;
  /** Brand 4.0 classes and order only; the text, ticks and hidden fields are the same. */
  look?: "v4";
};

export function PartnerConsentFields({ locale, documents, checked, authority, changed, onChange, onAuthorityChange, look }: FieldsProps) {
  const copy = partnerConsentCopy(locale);
  return (
    <div className={look ? "b4-form" : "col"} data-testid="partner-consent-fields">
      <p>{copy.summary}</p>
      {look ? documents.map((doc) => (
        <dl key={doc.doc_type} className="b4-facts" data-testid={`partner-document-${doc.doc_type}`}>
          <div><dt>{copy[doc.doc_type]}</dt><dd><a className="b4-lk" href={doc.full_text_url} target="_blank" rel="noopener">{copy.read}</a></dd></div>
          <div><dt>{copy.version}</dt><dd className="num">{doc.version}</dd></div>
          <div><dt>{copy.effective}</dt><dd className="num">{doc.effective_date.replace(/^(\d{4})-0?(\d{1,2})-0?(\d{1,2})$/, "$1/$2/$3")}</dd></div>
          {doc.fallback ? <div><dt>{copy.fallback}</dt><dd>{doc.locale}</dd></div> : null}
        </dl>
      )) : documents.map((doc) => (
        <section key={doc.doc_type} data-testid={`partner-document-${doc.doc_type}`}>
          <h2>{copy[doc.doc_type]}</h2>
          <p>{copy.version}{locale === "zh-TW" ? "：" : ": "}{doc.version} · {copy.effective}{locale === "zh-TW" ? "：" : ": "}{doc.effective_date}</p>
          {doc.fallback ? <p>{copy.fallback} · {doc.locale}</p> : null}
          <a href={doc.full_text_url} target="_blank" rel="noopener">{copy.read}</a>
        </section>
      ))}
      <input type="hidden" name={SHOWN_PRIVACY_FIELD} value={documents[0]?.sha256 ?? ""} />
      {changed && !partnerConsentReady(checked, authority) ? (
        <TermsSentence className={look ? "b4-err" : "alert bad"} loaded={changed === "unknown"}>{changed === "unknown" ? copy.unnamed : copy.changed}</TermsSentence>
      ) : null}
      <label className={look ? "b4-ck" : "row"}>
        <input
          type="checkbox"
          name="partnerConsent"
          required
          checked={checked}
          onChange={(event) => onChange(event.target.checked)}
          data-testid="partner-consent-checkbox"
        />
        <span>{copy.checkbox}</span>
      </label>
      <label className={look ? "b4-ck" : "row"}>
        <input
          type="checkbox"
          name="partnerAuthority"
          required
          checked={authority}
          onChange={(event) => onAuthorityChange(event.target.checked)}
          data-testid="partner-authority-checkbox"
        />
        <span>{copy.authority}</span>
      </label>
    </div>
  );
}

export function PartnerConsentScreen({
  locale, documents: served, admin, name, action, logout, error, look, company,
}: {
  locale: Locale;
  documents: readonly SelectedPartnerDocument[];
  admin: boolean;
  name: string;
  action(form: FormData): Promise<PartnerTextRefusal | TermsRefusal | void>;
  logout(): Promise<void>;
  error?: string;
  /** Brand 4.0 (hub wave6 `s-imp-consent*`): its classes inside the page's own frame. Absent → today's markup. */
  look?: "v4";
  /** Brand 4.0: whose administrator the page waits for. Empty when it isn't known. */
  company?: string;
}) {
  const copy = partnerConsentCopy(locale);
  const [checked, setChecked] = useState(false);
  const [authority, setAuthority] = useState(false);
  const terms = useShownTerms<PartnerTextRefusal>("", useCallback(() => {
    setChecked(false);
    setAuthority(false);
  }, []));
  const documents = terms.current?.documents ?? served;
  const ready = partnerConsentReady(checked, authority);
  const available = documents.length === 1 && documents[0].doc_type === "privacy";
  const t = makeT(locale);
  const bad = look ? "b4-err" : "alert bad", body = (
      <section className={look ? "b4-form" : "card pad"} data-testid={admin ? "partner-consent" : "partner-consent-waiting"}>
        <h1 className={look ? "b4-h1" : undefined}>{admin ? copy.title : company ? brandV4ConsentCopy(locale).waiting.replace("{company}", () => company) : copy.waiting}</h1>
        {admin && !available ? <p className={bad} role="alert">{copy.unavailable}</p> : null}
        {look && admin && !available ? <a className="b4-btn" href="/partner-consent">{brandV3OwnerStateCopy(locale).retry}</a> : null}
        {admin && available ? (
          <form
            ref={terms.ref}
            action={async (form) => { await terms.send(() => action(form)); }}
            className={look ? "b4-form" : "col"}
            onSubmit={(event) => { if (!ready) event.preventDefault(); }}
          >
            <input type="hidden" name="partnerConsentPage" value="1" />
            <PartnerConsentFields changed={terms.refusal ? "privacy" : error === TERMS_CHANGED || terms.reopened ? "unknown" : undefined} locale={locale} documents={documents} checked={checked} authority={authority} onChange={setChecked} onAuthorityChange={setAuthority} look={look} />
            <label className={look ? "b4-f" : "f"} htmlFor="partner-consenter-name">{t("i_name")}</label>
            <input
              id="partner-consenter-name"
              className={look ? "b4-inp" : "inp"}
              type="text"
              name="consenterName"
              defaultValue={name}
              autoComplete="name"
              maxLength={200}
              required
              aria-invalid={error === "name"}
              aria-describedby={error === "name" ? "partner-consenter-name-error" : undefined}
            />
            {error === "name" ? (
              <p id="partner-consenter-name-error" className={bad} role="alert">{t("i_field_required")}</p>
            ) : error && error !== TERMS_CHANGED && !terms.refusal ? <p className={bad} role="alert">{copy.required}</p> : null}
            <PendingSubmit
              className={look ? "b4-btn pri wide" : "btn pri"}
              idle={copy.accept}
              pending={copy.accept}
              disabled={!ready}
              testId="partner-consent-submit"
            />
          </form>
        ) : null}
        <form action={logout} data-report-draft-logout>
          <button className={look ? "b4-lk" : "btn"} type="submit" data-testid="partner-consent-logout">{copy.logout}</button>
        </form>
      </section>
  );
  return look ? body : <main className="auth-wrap">{body}</main>;
}
