"use client";

import React, { useState, useTransition } from "react";
import type { Locale } from "../../../i18n";
import { joinEmailCopy } from "../../../i18n/lanes/join-email-code";
import { isJoinAnswer, type JoinAnswer } from "../../../lib/join-code";
import { SHOWN_TERMS_FIELD } from "../../../lib/shown-terms";
import { JoinCodeCard, joinErrorText, lineAccountText, useSecondsLeft, type JoinCodeLook } from "../../join-code-card";
import { LegalConsentCheckbox } from "../../consent-check";
import { useT } from "../../locale";
import type { useShownTerms } from "../../shown-terms";

type Css = { stack: string; pri: string; txt: string; alert: string; field: string; inp: string; link: string; help?: string; note: string; title: string; error: string };

/**
 * PLT-81: joining with a new account. One form element for all steps, so what was typed stays: the form, the card for the
 * code, and what comes after the right code when the address has an account already.
 */
export function JoinByEmail({ terms, css, look, locale, company, token, lineReturn, email, collectEmail, held, error, termsChanged, agreed, onAgreed, head, title, facts,
  action, onSignIn, existing, signIn, lineButton, offersLine, staffStop }: {
  terms: ReturnType<typeof useShownTerms>; css: Css; look: "v4" | undefined; locale: Locale; company: string; token: string; lineReturn?: string;
  email: string; collectEmail: boolean;
  /** The card of a code that this browser has asked for, when the page is loaded again. */
  held: JoinAnswer | null;
  error: string; termsChanged: boolean; agreed: boolean; onAgreed: (on: boolean) => void;
  head: React.ReactNode; title: "h1" | "h2"; facts: React.ReactNode;
  action: (formData: FormData) => Promise<unknown>; onSignIn: () => void; existing: string; signIn: string;
  lineButton: React.ReactNode;
  /** PLT-76-AC13: what a colleague's account reads. */ staffStop: string;
  /** The card shows the LINE button, and it is for a tenant. The sentences that send somebody to LINE follow it; an owner's
   * way with LINE comes later (PLT-74). */
  offersLine: boolean;
}) {
  const t = useT(), copy = joinEmailCopy(locale);
  const [answer, setAnswer] = useState<JoinAnswer | null>(held);
  const [address, setAddress] = useState(held?.email ?? email);
  const [password, setPassword] = useState(""), [confirm, setConfirm] = useState(""), [code, setCode] = useState("");
  // A password is kept nowhere. After the page was loaded again, the card asks for it.
  const [askPassword, setAskPassword] = useState(!!held);
  const [wrongEmail, setWrongEmail] = useState(false);
  const [busy, start] = useTransition();
  const left = useSecondsLeft(answer);
  const step = answer?.step ?? "form", working = t("i_portal_working"), Title = title;

  function send(what: "send" | "resend" | "join" | "signin") {
    if (busy) return;
    const fields = new FormData();
    const values: Record<string, string> = { token, mode: what === "signin" ? "signin" : "create", step: what, email: address, password, confirm, code,
      [SHOWN_TERMS_FIELD]: terms.shown, ...(lineReturn ? { lineReturn } : {}), ...(agreed ? { consent: "on" } : {}) };
    for (const [name, value] of Object.entries(values)) fields.set(name, value);
    start(async () => {
      const result = await terms.send(() => action(fields));
      if (what === "signin") return;
      // Refused because of a new text: back to the form, with everything but the tick and the passwords, as in every form.
      const next = isJoinAnswer(result) ? result : null;
      if (!next) { setPassword(""); setConfirm(""); }
      if (next?.step === "code") {
        if (what === "send") setAskPassword(false);
        else if (next.error === "mismatch" || next.error === "weak") setAskPassword(true);
        if (what !== "join") setCode("");
      }
      // The password was for a new account. It never replaces the old one.
      if (next && next.step !== "form" && next.step !== "code") { setPassword(""); setConfirm(""); }
      setAnswer(next);
    });
  }
  const problem = joinErrorText(answer?.error, copy, t, offersLine);
  const passwords = <>
    <label className={css.field}>
      <span>{t("i_password")}</span>
      <input className={css.inp} name="password" type="password" required autoComplete="new-password" value={password} onChange={(event) => setPassword(event.target.value)} data-testid="invite-v3-password" />
      <small className={css.help}>{copy.passwordHelp}</small>
    </label>
    <label className={css.field}>
      <span>{t("i_password_confirm")}</span>
      <input className={css.inp} name="confirm" type="password" required autoComplete="new-password" value={confirm} onChange={(event) => setConfirm(event.target.value)} data-testid="invite-v3-confirm" />
    </label>
  </>;
  const changeEmail = () => { setAnswer(null); setCode(""); };
  const notMine = <button className={css.txt} type="button" onClick={() => setWrongEmail(true)} data-testid="join-not-mine">{copy.notMine}</button>;

  let body: React.ReactNode;
  if (wrongEmail) body = <>
    {head}
    <p style={{ margin: 0 }} data-testid="join-wrong-email">{copy.wrongEmail.replaceAll("{company}", company)}</p>
    <button className={css.txt} type="button" autoFocus onClick={() => setWrongEmail(false)} data-testid="join-back">{copy.back}</button>
  </>;
  else if (step === "code") {
    const cardLook: JoinCodeLook = { title: css.title, Title, pri: css.pri, txt: css.txt, field: css.field, inp: css.inp, error: css.error, note: css.note };
    const limit = answer!.blocked ?? null;
    body = <JoinCodeCard look={cardLook} copy={copy} answer={answer!} identity={facts} code={code} onCode={setCode} passwords={askPassword ? passwords : null}
      error={answer!.error === "hour" || answer!.error === "day" ? "" : problem} limit={limit ? joinErrorText(limit, copy, t, offersLine) : ""}
      busy={busy} working={working} focus={answer !== held} onResend={() => send("resend")}
      out={collectEmail ? { label: copy.change, onClick: changeEmail } : { label: copy.notMine, onClick: () => setWrongEmail(true) }} />;
  } else if (step === "exists") body = <>
    <Title className={css.title} data-testid="join-exists">{copy.hasAccount}</Title>
    <p style={{ margin: 0 }}>{copy.existsHelp}</p>
    {facts}
    {error ? <div className={css.alert} role="alert" data-testid="invite-v3-error">{error}</div> : null}
    <label className={css.field}>
      <span>{t("i_portal_login_email")}</span>
      <input className={css.inp} name="email" type="email" value={address} readOnly autoComplete="username" data-testid="invite-v3-email-input" />
    </label>
    <label className={css.field}>
      <span>{t("i_password")}</span>
      <input className={css.inp} name="password" type="password" required autoFocus autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} data-testid="invite-v3-password" />
    </label>
    <button className={css.pri} type="submit" disabled={busy} aria-busy={busy || undefined} data-testid="invite-v3-submit">{busy ? working : signIn}</button>
    <a className={css.link} href="/forgot" data-testid="invite-v3-forgot">{t("i_forgot")}</a>
  </>;
  else if (step === "line") body = <>
    <Title className={css.title} data-testid="join-line-account">{copy.hasAccount}</Title>
    <p style={{ margin: 0 }} role="status" data-testid="join-line-text">{lineAccountText(copy, company, offersLine)}</p>
    {facts}
    {lineButton}
  </>;
  else if (step === "company" || step === "staff_account") body = <>
    {head}
    <p style={{ margin: 0 }} role="status" data-testid="join-cannot">{step === "company" ? copy.cannotJoin.replaceAll("{company}", () => company) : staffStop}</p>
    {collectEmail ? <button className={css.txt} type="button" onClick={changeEmail} data-testid="join-change-email">{step === "company" ? copy.change : copy.useOther}</button> : null}
  </>;
  else {
    const shownError = problem || (answer ? "" : error);
    body = <>
      {head}
      {shownError && !terms.refusal ? <div className={css.alert} role="alert" data-testid="invite-v3-error">{shownError}</div> : null}
      <label className={css.field}>
        <span>{t("i_portal_login_email")}</span>
        <input className={css.inp} name="email" type="email" value={address} readOnly={!collectEmail} required onChange={(event) => setAddress(event.target.value)}
          autoComplete={collectEmail ? "email" : "off"} data-testid="invite-v3-email-input" />
        <small className={css.help}>{copy.will}</small>
      </label>
      {collectEmail ? null : <div>{notMine}</div>}
      {passwords}
      <LegalConsentCheckbox shown={terms.shown} changed={terms.refusal?.change ?? (termsChanged || terms.reopened ? "unknown" : undefined)}
        variant="portal" checked={agreed} onChange={onAgreed} showError={false} look={look}
        labelTestId="invite-v3-consent-label" inputTestId="invite-v3-consent" termsTestId="invite-v3-terms"
        privacyTestId="invite-v3-privacy" errorTestId="invite-v3-consent-error" />
      <button className={css.pri} type="submit" disabled={busy || !agreed || left > 0} aria-busy={busy || undefined} data-testid="invite-v3-submit">
        {busy ? working : left > 0 ? copy.waiting.replace("{n}", String(left)) : copy.send}</button>
      <button className={css.txt} type="button" onClick={onSignIn} data-testid="invite-v3-existing">{existing}</button>
    </>;
  }
  return <form ref={terms.ref} className={css.stack} data-testid="invite-v3-form-create"
    onSubmit={(event) => { event.preventDefault(); send(step === "code" ? "join" : step === "exists" ? "signin" : "send"); }}>
    <input type="hidden" name="token" value={token} />
    {lineReturn ? <input type="hidden" name="lineReturn" value={lineReturn} /> : null}
    {body}
  </form>;
}
