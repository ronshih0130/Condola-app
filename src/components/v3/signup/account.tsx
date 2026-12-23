"use client";
import React, { useActionState, useCallback, useRef, useState } from "react";
import { useShownTerms } from "@/components/shown-terms";
import { TERMS_CHANGED } from "@/lib/shown-terms";
import { LegalConsentCheckbox } from "@/components/consent-check";
import { signupV3Copy as c } from "@/i18n/lanes/brand-v3-signup";
import { startSignupV3, previewSignupV3 } from "@/server/signup-v3";
import { ImplicitSubmitSink, blockImplicitEnter } from "@/components/form-enter";
import { SignupShell } from "./signup-shell";
export function AccountV3({ shown, error: opened }: { shown: string; error?: string }) {
  const [agreed,setAgreed] = useState(false);
  const terms = useShownTerms(shown, useCallback(() => setAgreed(false), []));
  const [error,action,pending] = useActionState(async (previous: string, form: FormData) => await terms.send(() => startSignupV3(previous, form)) ?? "", "");
  const [email,setEmail] = useState("");
  const [code,setCode] = useState("");
  const [note,setNote] = useState("");
  const revision = useRef(0), checked = useRef("");
  return <SignupShell step={1} title={c.account}><form action={action} ref={terms.ref} onKeyDownCapture={event => {
      // Keep explicit keyboard activation of the primary submit button.
      if (event.target instanceof HTMLButtonElement && event.target.dataset.testid === "signup-primary") return;
      blockImplicitEnter(event);
    }} onSubmit={event => {
      const submitter = (event.nativeEvent as SubmitEvent).submitter;
      if (!(submitter instanceof HTMLButtonElement) || submitter.dataset.testid !== "signup-primary") {
        event.preventDefault();
      }
    }}>
    <ImplicitSubmitSink />
    {error && <p role="alert">{error === "mail_limit" ? c.mailLimit : c.saveFailed}</p>}
    <label>{c.email}<input name="email" value={email} onChange={e=>setEmail(e.target.value)} type="email" autoComplete="email" required autoFocus /></label>
    <label>{c.password}<input name="password" type="password" autoComplete="new-password" required /></label>
    <label>{c.confirmPassword}<input name="confirm" type="password" autoComplete="new-password" required /></label>
    <label>{c.code}<input name="partnerCode" value={code} onChange={e => {setCode(e.target.value);revision.current++;setNote("");}} onBlur={async () => {
      const normalized=code.trim().toUpperCase(); if (!normalized || normalized===checked.current) return;
      checked.current=normalized; const rev=revision.current;
      const state=await previewSignupV3(normalized).catch(() => "unavailable" as const);
      if (revision.current===rev) setNote(state==="empty" ? "" : state==="valid" ? c.valid : state==="invalid" ? c.invalid : c.unavailable);
    }} /></label>
    <p className="hint">{c.codeHint}</p><p aria-live="polite">{note}</p>
    <LegalConsentCheckbox shown={terms.shown} changed={terms.refusal?.change ?? (opened === TERMS_CHANGED ? "unknown" : undefined)} showError={terms.reopened && !agreed} variant="service" labelTestId="signup-consent-label" inputTestId="signup-consent" termsTestId="signup-terms" privacyTestId="signup-privacy" errorTestId="signup-consent-error" checked={agreed} onChange={setAgreed} />
    <button type="submit" data-testid="signup-primary" className="btn pri" disabled={pending || !agreed}>{error ? c.retry : c.createAccount}</button>
    <a href="/login">{c.login}</a>
  </form></SignupShell>;
}
